// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — Production Cloudflare Worker Edge Gateway (app.boj-server.net)
//
// Layers enforced on every request:
//   1. Hardened HTTP security headers + Consent-Aware Web Link/AIBDP headers
//   2. Vendored consent-aware-web (AIBDP v0.2 manifest + HTTP 430 Consent Required)
//   3. Untrusted identity header stripping (X-Trust-Level / X-Node-Identity / mTLS headers)
//   4. Constant-time Bearer token / Cloudflare Access trust derivation
//   5. Per-client sliding-window edge rate limiting
//   6. Vendored http-capability-gateway (DSL v1) verb governance + stealth 404 masking
//   7. Streamable HTTP MCP transport (POST/GET/DELETE /mcp, ADR-0013)
//   8. Circuit-broken upstream proxy to BOJ_ORIGIN_URL (e.g. boj Cloudflare Tunnel)
//   9. Static site assets fallback via env.ASSETS

import {
  compileHcgPolicy,
  evaluateHcgRequest,
  stripUntrustedHeaders,
  SlidingWindowRateLimiter,
  OriginCircuitBreaker,
} from "../vendor/http-capability-gateway/js/hcg-evaluator.js";
import {
  evaluateAibdpConsent,
  AIBDP_WELL_KNOWN_PATH,
} from "../vendor/consent-aware-web/js/aibdp-middleware.js";
import { HCG_POLICY, AIBDP_MANIFEST, EDGE_CATALOG } from "./generated-policy.js";

const COMPILED_HCG = compileHcgPolicy(HCG_POLICY);
const MCP_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = Object.freeze({ name: "boj-server-edge", version: "0.4.0" });
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const LOCAL_ONLY_CARTRIDGES = Object.freeze([
  "browser-mcp",
  "container-mcp",
  "ffmpeg-mcp",
  "local-coord-mcp",
  "local-files-mcp",
]);

const API_ROUTE_PREFIXES = Object.freeze([
  "/health",
  "/healthz",
  "/status",
  "/menu",
  "/matrix",
  "/cartridges",
  "/cartridge/",
  "/mcp",
  "/graphql",
  "/grpc/",
  "/sse",
  "/order",
  "/order-ticket",
  "/umoja/",
  "/coprocessor/",
  "/sla/",
  "/community/",
  "/sdp/",
  "/.well-known/boj-node-pubkey",
  "/.well-known/aibdp.json",
]);

const BASE_SECURITY_HEADERS = Object.freeze({
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Link": `<${AIBDP_WELL_KNOWN_PATH}>; rel="ai-policy"`,
  "X-AIBDP-Version": AIBDP_MANIFEST.aibdp_version || "0.2",
});

// Isolate-scoped rate limiter and origin circuit breaker
const defaultRateLimiter = new SlidingWindowRateLimiter({ maxRequests: 120, windowMs: 60_000 });
const originBreaker = new OriginCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 30_000 });

function logJson(level, msg, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}

function sameToken(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return diff === 0;
}

function parseCsvSet(raw) {
  if (!raw || typeof raw !== "string") return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function headersToObject(headers) {
  const obj = {};
  for (const [k, v] of headers.entries()) obj[k.toLowerCase()] = v;
  return obj;
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Derive verified trust level after stripping any spoofed client headers.
 *   - internal      : valid token in env.BOJ_INTERNAL_TOKENS
 *   - authenticated : valid token in env.BOJ_API_TOKENS or verified Cloudflare Access identity
 *   - public        : default fail-closed
 */
export function deriveTrustLevel(rawHeaders, env = {}) {
  const clean = stripUntrustedHeaders(rawHeaders, { trustedProxy: false });
  const auth = clean["authorization"] || "";
  const m = auth.match(/^Bearer\s+(.+)$/i);
  const presented = m ? m[1].trim() : "";

  const internalTokens = parseCsvSet(env.BOJ_INTERNAL_TOKENS);
  for (const t of internalTokens) {
    if (sameToken(presented, t)) return { trustLevel: "internal", principal: "bearer:internal" };
  }

  const apiTokens = parseCsvSet(env.BOJ_API_TOKENS);
  for (const t of apiTokens) {
    if (sameToken(presented, t)) return { trustLevel: "authenticated", principal: "bearer:api" };
  }

  // Cloudflare Access identity header (only set by Cloudflare Zero Trust edge)
  if (env.CF_ACCESS_ENABLED === "1" && clean["cf-access-authenticated-user-email"] && clean["cf-access-jwt-assertion"]) {
    return {
      trustLevel: "authenticated",
      principal: `cf-access:${clean["cf-access-authenticated-user-email"]}`,
    };
  }

  return { trustLevel: "public", principal: "anonymous" };
}

function isOriginAllowed(origin, requestUrl, env = {}) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (u.origin === requestUrl.origin) return true;
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    if (host === "boj-server.net" || host.endsWith(".boj-server.net")) return true;
    const extra = parseCsvSet(env.BOJ_ALLOWED_ORIGINS);
    return extra.has(origin);
  } catch {
    return false;
  }
}

function isApiPath(pathname) {
  return API_ROUTE_PREFIXES.some((p) => pathname === p || (p.endsWith("/") && pathname.startsWith(p)));
}

function buildMenuPayload() {
  const grouped = { teranga: [], shield: [], ayo: [] };
  for (const c of EDGE_CATALOG) {
    const key = String(c.tier || "teranga").toLowerCase();
    if (grouped[key]) grouped[key].push(c);
    else grouped.teranga.push(c);
  }
  return {
    tier_teranga: grouped.teranga,
    tier_shield: grouped.shield,
    tier_ayo: grouped.ayo,
    summary: {
      total: EDGE_CATALOG.length,
      ready: EDGE_CATALOG.filter((c) => c.available).length,
      mounted: EDGE_CATALOG.length,
    },
  };
}

function buildMatrixPayload() {
  const domains = {};
  for (const c of EDGE_CATALOG) {
    const d = c.domain || "uncategorized";
    if (!domains[d]) domains[d] = [];
    domains[d].push({
      name: c.name,
      protocols: c.protocols,
      available: c.available,
      tier: c.tier,
    });
  }
  return { domains, total: EDGE_CATALOG.length };
}

async function proxyToOrigin(request, env, { trustLevel, principal, breaker = originBreaker }) {
  if (!env.BOJ_ORIGIN_URL) {
    return jsonResponse(
      {
        error: "origin-unconfigured",
        detail: "This BoJ edge worker has no BOJ_ORIGIN_URL configured for dynamic cartridge execution.",
      },
      503,
    );
  }

  if (!breaker.canPass()) {
    return jsonResponse(
      { error: "origin-circuit-open", detail: "Upstream BoJ origin circuit breaker is open; retry shortly." },
      503,
      { "Retry-After": "30" },
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, env.BOJ_ORIGIN_URL);
  const fwdHeaders = new Headers();
  for (const [k, v] of request.headers.entries()) {
    const lk = k.toLowerCase();
    if (
      lk === "host" ||
      lk === "x-trust-level" ||
      lk === "x-node-identity" ||
      lk === "x-forwarded-client-cert" ||
      lk === "x-ssl-client-verify" ||
      lk === "x-ssl-client-dn"
    ) {
      continue;
    }
    fwdHeaders.set(k, v);
  }
  // Authoritatively assert verified gateway trust to the private origin
  fwdHeaders.set("X-Trust-Level", trustLevel);
  fwdHeaders.set("X-Node-Identity", principal);
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    fwdHeaders.set("CF-Access-Client-Id", env.CF_ACCESS_CLIENT_ID);
    fwdHeaders.set("CF-Access-Client-Secret", env.CF_ACCESS_CLIENT_SECRET);
  }

  try {
    const upstream = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: fwdHeaders,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });
    if (upstream.status >= 500) breaker.recordFailure();
    else breaker.recordSuccess();
    return withSecurityHeaders(upstream);
  } catch (err) {
    breaker.recordFailure();
    logJson("error", "origin proxy failed", { path: incomingUrl.pathname, error: String(err?.message || err) });
    return jsonResponse({ error: "origin-unreachable", detail: "Upstream BoJ origin could not be reached." }, 502);
  }
}

async function handleMcpEndpoint(request, env, { trustLevel, principal, breaker }) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (!isOriginAllowed(origin, url, env)) {
    return jsonResponse({ error: "origin not allowed" }, 403);
  }

  const publicReadOnly = env.BOJ_MCP_PUBLIC_READONLY === "1";

  if (request.method === "DELETE") {
    if (trustLevel === "public") return jsonResponse({ error: "authentication required" }, 401);
    return new Response(null, { status: 204, headers: BASE_SECURITY_HEADERS });
  }

  if (request.method === "GET") {
    if (trustLevel === "public") return jsonResponse({ error: "authentication required" }, 401);
    const sessionId = request.headers.get("mcp-session-id");
    if (!sessionId) return jsonResponse({ error: "missing Mcp-Session-Id" }, 400);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`event: ready\ndata: ${JSON.stringify({ sessionId, edge: true })}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Mcp-Session-Id": sessionId,
      },
    });
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "method not allowed" }, 405, { Allow: "POST, GET, DELETE" });
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ jsonrpc: "2.0", error: { code: -32600, message: "Message too large" } }, 413);
  }

  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonResponse({ jsonrpc: "2.0", error: { code: -32600, message: "Message too large" } }, 413);
  }

  let msg;
  try {
    msg = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
  }

  const readOnlyMethods = new Set([
    "initialize",
    "ping",
    "notifications/initialized",
    "tools/list",
    "resources/list",
    "resources/read",
    "prompts/list",
    "prompts/get",
  ]);

  if (trustLevel === "public" && !(publicReadOnly && readOnlyMethods.has(msg.method))) {
    return jsonResponse({ error: "authentication required" }, 401);
  }

  const sessionId =
    msg.method === "initialize"
      ? crypto.randomUUID()
      : request.headers.get("mcp-session-id") || undefined;
  const sessionHeaders = sessionId ? { "Mcp-Session-Id": sessionId } : {};

  if (msg.method === "notifications/initialized") {
    return new Response("", { status: 202, headers: { ...BASE_SECURITY_HEADERS, ...sessionHeaders } });
  }

  if (msg.method === "ping") {
    return jsonResponse({ jsonrpc: "2.0", id: msg.id ?? null, result: {} }, 200, sessionHeaders);
  }

  if (msg.method === "initialize") {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
        },
      },
      200,
      sessionHeaders,
    );
  }

  if (msg.method === "tools/list") {
    const tools = [
      {
        name: "boj_catalog_list",
        description: "List BoJ cartridges available in the canonical catalogue.",
        inputSchema: { type: "object", properties: { domain: { type: "string" }, available_only: { type: "boolean" } } },
      },
      {
        name: "boj_catalog_get",
        description: "Retrieve metadata for a named BoJ cartridge.",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      },
      {
        name: "boj_health",
        description: "Inspect BoJ edge gateway health, HCG enforcement status, and AIBDP version.",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    return jsonResponse({ jsonrpc: "2.0", id: msg.id ?? null, result: { tools } }, 200, sessionHeaders);
  }

  if (msg.method === "resources/list") {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          resources: [
            { uri: "boj://capabilities/deployment", name: "Deployment topology", mimeType: "application/json" },
            { uri: "boj://catalog/summary", name: "Cartridge catalogue summary", mimeType: "application/json" },
            { uri: "boj://policy/aibdp", name: "Consent-Aware Web AIBDP manifest", mimeType: "application/json" },
            { uri: "boj://policy/hcg", name: "HCG Verb Governance summary", mimeType: "application/json" },
          ],
        },
      },
      200,
      sessionHeaders,
    );
  }

  if (msg.method === "resources/read") {
    const uri = msg.params?.uri;
    const map = {
      "boj://capabilities/deployment": {
        runtime: "cloudflare-workers",
        origin_configured: Boolean(env.BOJ_ORIGIN_URL),
        local_only_cartridges: LOCAL_ONLY_CARTRIDGES,
      },
      "boj://catalog/summary": buildMenuPayload().summary,
      "boj://policy/aibdp": AIBDP_MANIFEST,
      "boj://policy/hcg": {
        dsl_version: HCG_POLICY.dsl_version,
        global_verbs: HCG_POLICY.governance.global_verbs,
        route_count: HCG_POLICY.governance.routes.length,
        stealth: HCG_POLICY.stealth,
      },
    };
    if (!uri || !Object.prototype.hasOwnProperty.call(map, uri)) {
      return jsonResponse({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32002, message: "Unknown resource URI" } }, 200, sessionHeaders);
    }
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(map[uri], null, 2) }] },
      },
      200,
      sessionHeaders,
    );
  }

  if (msg.method === "prompts/list") {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        result: {
          prompts: [
            { name: "audit-repo-boj", description: "Audit a repository against RSR, HCG, and Consent-Aware Web policies." },
            { name: "select-cartridge", description: "Choose the appropriate BoJ cartridge for a capability need." },
          ],
        },
      },
      200,
      sessionHeaders,
    );
  }

  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === "boj_health") {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "ok",
                  runtime: "cloudflare-workers",
                  hcg: "dsl-v1",
                  aibdp: AIBDP_MANIFEST.aibdp_version,
                  catalog_total: EDGE_CATALOG.length,
                  origin_configured: Boolean(env.BOJ_ORIGIN_URL),
                }),
              },
            ],
          },
        },
        200,
        sessionHeaders,
      );
    }
    if (name === "boj_catalog_list") {
      let list = EDGE_CATALOG;
      if (args.domain) list = list.filter((c) => c.domain === args.domain);
      if (args.available_only) list = list.filter((c) => c.available);
      return jsonResponse(
        { jsonrpc: "2.0", id: msg.id ?? null, result: { content: [{ type: "text", text: JSON.stringify(list) }] } },
        200,
        sessionHeaders,
      );
    }
    if (name === "boj_catalog_get") {
      const found = EDGE_CATALOG.find((c) => c.name === args.name);
      if (!found) {
        return jsonResponse(
          { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32004, message: `Unknown cartridge: ${args.name}` } },
          200,
          sessionHeaders,
        );
      }
      return jsonResponse(
        { jsonrpc: "2.0", id: msg.id ?? null, result: { content: [{ type: "text", text: JSON.stringify(found) }] } },
        200,
        sessionHeaders,
      );
    }

    // Forward all other tool invocations to the configured upstream BoJ origin
    if (env.BOJ_ORIGIN_URL) {
      return proxyToOrigin(
        new Request(request.url, { method: "POST", headers: request.headers, body: rawBody }),
        env,
        { trustLevel, principal, breaker },
      );
    }
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: msg.id ?? null,
        error: {
          code: -32002,
          message: `Tool '${name}' requires a configured BOJ_ORIGIN_URL backend (edge handles catalog & health natively).`,
        },
      },
      200,
      sessionHeaders,
    );
  }

  return jsonResponse({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: `Method not found: ${msg.method}` } }, 200, sessionHeaders);
}

/**
 * Create a Cloudflare Worker fetch handler (parameterised for unit tests).
 */
export function createWorkerHandler({ rateLimiter = defaultRateLimiter, breaker = originBreaker } = {}) {
  return {
    async fetch(request, env = {}, _ctx) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const rawHeaders = headersToObject(request.headers);

      // 1. Canonical AIBDP manifest always publicly reachable
      if (pathname === AIBDP_WELL_KNOWN_PATH && request.method === "GET") {
        return jsonResponse(AIBDP_MANIFEST, 200, { "Cache-Control": "public, max-age=300, must-revalidate" });
      }

      // 2. Public liveness probes
      if ((pathname === "/health" || pathname === "/healthz") && request.method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "boj-server",
          runtime: "cloudflare-workers",
          hcg: "dsl-v1",
          aibdp_version: AIBDP_MANIFEST.aibdp_version || "0.2",
          catalog_total: EDGE_CATALOG.length,
          origin_configured: Boolean(env.BOJ_ORIGIN_URL),
        });
      }

      // 3. Consent-Aware Web enforcement (HTTP 430 Consent Required)
      const consent = evaluateAibdpConsent(AIBDP_MANIFEST, { pathname, headers: rawHeaders });
      if (!consent.allowed) {
        logJson("info", "consent-refused-430", { path: pathname, purpose: consent.purpose });
        return new Response(JSON.stringify(consent.body), {
          status: 430,
          headers: { ...BASE_SECURITY_HEADERS, ...consent.headers },
        });
      }

      // 4. Non-API paths -> static site assets
      if (!isApiPath(pathname)) {
        if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
          const assetResp = await env.ASSETS.fetch(request);
          return withSecurityHeaders(assetResp);
        }
        return jsonResponse({ error: "not-found", path: pathname }, 404);
      }

      // 5. Edge per-IP rate limiting on API & MCP routes
      const clientIp = rawHeaders["cf-connecting-ip"] || rawHeaders["x-forwarded-for"] || "anonymous";
      const rl = rateLimiter.check(clientIp);
      if (!rl.allowed) {
        return jsonResponse(
          { error: "rate-limit-exceeded" },
          429,
          { "Retry-After": String(rl.retryAfterSec) },
        );
      }

      // 6. Strip untrusted headers and derive verified caller trust level
      const { trustLevel, principal } = deriveTrustLevel(rawHeaders, env);

      // 7. MCP Streamable HTTP transport (/mcp)
      if (pathname === "/mcp") {
        return handleMcpEndpoint(request, env, { trustLevel, principal, breaker });
      }

      // 8. Vendored http-capability-gateway (DSL v1) evaluation for all BoJ REST routes
      const decision = evaluateHcgRequest(COMPILED_HCG, {
        method: request.method,
        pathname,
        trustLevel,
      });

      if (!decision.allow) {
        logJson("warn", "hcg-denied", {
          method: request.method,
          path: pathname,
          trustLevel,
          status: decision.status,
          reason: decision.reason,
        });
        const errBody =
          decision.status === 404
            ? { error: "route-not-found" }
            : { error: decision.reason, required: decision.required };
        return jsonResponse(errBody, decision.status, decision.headers);
      }

      // 9. Edge-native catalog/status endpoints (primary when origin unconfigured, or graceful fallback if origin fails)
      const serveEdgeReadOnly = () => {
        if (pathname === "/status" && request.method === "GET") {
          return jsonResponse(
            {
              status: "ok",
              runtime: "cloudflare-workers",
              hcg_enforced: true,
              aibdp_version: AIBDP_MANIFEST.aibdp_version || "0.2",
              cartridges_total: EDGE_CATALOG.length,
              cartridges_ready: EDGE_CATALOG.filter((c) => c.available).length,
            },
            200,
            decision.headers,
          );
        }
        if (pathname === "/menu" && request.method === "GET") {
          return jsonResponse(buildMenuPayload(), 200, decision.headers);
        }
        if (pathname === "/matrix" && request.method === "GET") {
          return jsonResponse(buildMatrixPayload(), 200, decision.headers);
        }
        if (pathname === "/cartridges" && request.method === "GET") {
          const names = EDGE_CATALOG.map((c) => c.name);
          return jsonResponse({ cartridges: names, count: names.length }, 200, decision.headers);
        }
        const singleMatch = pathname.match(/^\/cartridge\/([A-Za-z0-9_.-]+)$/);
        if (singleMatch && request.method === "GET") {
          const found = EDGE_CATALOG.find((c) => c.name === singleMatch[1]);
          if (!found) return jsonResponse({ error: "unknown-cartridge", cartridge: singleMatch[1] }, 404, decision.headers);
          return jsonResponse(found, 200, decision.headers);
        }
        return null;
      };

      if (!env.BOJ_ORIGIN_URL) {
        const edgeRes = serveEdgeReadOnly();
        if (edgeRes) return edgeRes;
      }

      // 10. Dynamic execution routes -> circuit-broken upstream proxy (with edge fallback for read-only catalog views)
      const proxied = await proxyToOrigin(request, env, { trustLevel, principal, breaker });
      if (proxied.status >= 500 || proxied.status === 403 || proxied.status === 404) {
        const fallback = serveEdgeReadOnly();
        if (fallback) {
          fallback.headers.set("X-BoJ-Edge-Fallback", `origin-${proxied.status}`);
          return fallback;
        }
      }
      return proxied;
    },
  };
}

export default createWorkerHandler();
