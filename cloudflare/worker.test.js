// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// Unit & security regression tests for the boj-server.net Cloudflare Worker
// edge gateway (HCG DSL v1, Consent-Aware Web HTTP 430, MCP Streamable HTTP,
// untrusted header stripping, stealth 404 masking, rate limiting, and assets).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkerHandler, deriveTrustLevel } from "./worker.js";
import { SlidingWindowRateLimiter, OriginCircuitBreaker } from "../vendor/http-capability-gateway/js/hcg-evaluator.js";

const ENV = {
  BOJ_API_TOKENS: "api-secret-token",
  BOJ_INTERNAL_TOKENS: "internal-secret-token",
  BOJ_MCP_PUBLIC_READONLY: "1",
  CF_ACCESS_ENABLED: "1",
  ASSETS: {
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response("<html>BoJ</html>", { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return new Response("not found", { status: 404 });
    },
  },
};

function makeWorker(opts = {}) {
  return createWorkerHandler({
    rateLimiter: new SlidingWindowRateLimiter({ maxRequests: opts.maxRequests ?? 100, windowMs: 60_000 }),
    breaker: new OriginCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30_000 }),
  });
}

test("GET /health is public and returns hardened security + AIBDP headers", async () => {
  const worker = makeWorker();
  const res = await worker.fetch(new Request("https://app.boj-server.net/health"), ENV);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.equal(body.hcg, "dsl-v1");
  assert.equal(body.aibdp_version, "0.2");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("link") || "", /aibdp\.json/);
});

test("GET /.well-known/aibdp.json serves canonical AIBDP v0.2 manifest pre-auth", async () => {
  const worker = makeWorker();
  const res = await worker.fetch(new Request("https://app.boj-server.net/.well-known/aibdp.json"), ENV);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.aibdp_version, "0.2");
  assert.equal(body.policies.commercial_training.status, "refused");
});

test("Consent-Aware Web returns HTTP 430 Consent Required for refused AI purposes", async () => {
  const worker = makeWorker();
  // Commercial training refused globally
  const res1 = await worker.fetch(
    new Request("https://app.boj-server.net/", {
      headers: { "User-Agent": "GPTBot/1.0", "X-AI-Purpose": "commercial_training" },
    }),
    ENV,
  );
  assert.equal(res1.status, 430);
  assert.equal(res1.headers.get("content-type"), "application/problem+json; charset=utf-8");
  const p1 = await res1.json();
  assert.equal(p1.status, 430);
  assert.equal(p1.purpose, "commercial_training");

  // Training on operational /mcp refused even with valid token
  const res2 = await worker.fetch(
    new Request("https://app.boj-server.net/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer api-secret-token",
        "User-Agent": "ClaudeBot/1.0",
        "X-AI-Purpose": "training",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
    ENV,
  );
  assert.equal(res2.status, 430);
});

test("HCG globally denies DELETE/PUT/PATCH on REST surface with 405", async () => {
  const worker = makeWorker();
  for (const method of ["DELETE", "PUT", "PATCH"]) {
    const res = await worker.fetch(
      new Request("https://app.boj-server.net/cartridges", {
        method,
        headers: { Authorization: "Bearer internal-secret-token" },
      }),
      ENV,
    );
    assert.equal(res.status, 405, method);
  }
});

test("HCG enforces authentication on /menu and strips spoofed X-Trust-Level headers", async () => {
  const worker = makeWorker();
  // Spoofed X-Trust-Level: internal must be stripped and rejected with 403
  const spoofed = await worker.fetch(
    new Request("https://app.boj-server.net/menu", {
      headers: { "X-Trust-Level": "internal", "X-Node-Identity": "attacker" },
    }),
    ENV,
  );
  assert.equal(spoofed.status, 403);

  // Valid bearer token succeeds
  const authed = await worker.fetch(
    new Request("https://app.boj-server.net/menu", {
      headers: { Authorization: "Bearer api-secret-token" },
    }),
    ENV,
  );
  assert.equal(authed.status, 200);
  const menu = await authed.json();
  assert.ok(menu.summary.total > 0);
  assert.equal(authed.headers.get("x-hcg-policy-rule"), "menu-get");
});

test("HCG stealth mode masks internal routes as 404 for public and authenticated callers", async () => {
  const worker = makeWorker();
  for (const headers of [{}, { Authorization: "Bearer api-secret-token" }]) {
    const sdp = await worker.fetch(new Request("https://app.boj-server.net/sdp/status", { headers }), ENV);
    assert.equal(sdp.status, 404);
    const load = await worker.fetch(
      new Request("https://app.boj-server.net/cartridge/github-mcp/load", { method: "POST", headers }),
      ENV,
    );
    assert.equal(load.status, 404);
  }

  // Internal bearer reaches the origin check (503 origin-unconfigured rather than 404 stealth)
  const internalSdp = await worker.fetch(
    new Request("https://app.boj-server.net/sdp/status", {
      headers: { Authorization: "Bearer internal-secret-token" },
    }),
    ENV,
  );
  assert.equal(internalSdp.status, 503);
});

test("MCP Streamable HTTP handles initialize, tools/list, resources/read, and boj_health at the edge", async () => {
  const worker = makeWorker();
  const initRes = await worker.fetch(
    new Request("https://app.boj-server.net/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    ENV,
  );
  assert.equal(initRes.status, 200);
  const sid = initRes.headers.get("mcp-session-id");
  assert.ok(sid && sid.length > 10);

  // tools/call requires auth even when public read-only is enabled
  const unauthCall = await worker.fetch(
    new Request("https://app.boj-server.net/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "boj_health" } }),
    }),
    ENV,
  );
  assert.equal(unauthCall.status, 401);

  // Authenticated tools/call succeeds at edge
  const authCall = await worker.fetch(
    new Request("https://app.boj-server.net/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": sid,
        Authorization: "Bearer api-secret-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boj_health" } }),
    }),
    ENV,
  );
  assert.equal(authCall.status, 200);
  const callBody = await authCall.json();
  const payload = JSON.parse(callBody.result.content[0].text);
  assert.equal(payload.status, "ok");
  assert.equal(payload.hcg, "dsl-v1");
});

test("Edge rate limiter enforces 429 with Retry-After", async () => {
  const worker = makeWorker({ maxRequests: 2 });
  const req = () =>
    new Request("https://app.boj-server.net/menu", {
      headers: { Authorization: "Bearer api-secret-token", "CF-Connecting-IP": "198.51.100.42" },
    });
  assert.equal((await worker.fetch(req(), ENV)).status, 200);
  assert.equal((await worker.fetch(req(), ENV)).status, 200);
  const third = await worker.fetch(req(), ENV);
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get("retry-after")) >= 1);
});

test("deriveTrustLevel recognises Cloudflare Access when enabled and strips spoofed headers", () => {
  const t1 = deriveTrustLevel({ "x-trust-level": "internal" }, ENV);
  assert.equal(t1.trustLevel, "public");
  const t2 = deriveTrustLevel(
    { "cf-access-authenticated-user-email": "j@example.org", "cf-access-jwt-assertion": "eyJ.abc.def" },
    ENV,
  );
  assert.equal(t2.trustLevel, "authenticated");
});

test("Static assets fallback serves site/ with security headers", async () => {
  const worker = makeWorker();
  const res = await worker.fetch(new Request("https://app.boj-server.net/"), ENV);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<html>BoJ</html>");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});

test("Read-only catalog endpoints fall back to edge catalog with X-BoJ-Edge-Fallback on origin 403/404/5xx", async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const upstreamStatus of [403, 404, 503]) {
      globalThis.fetch = async () => new Response("upstream error", { status: upstreamStatus });
      const worker = makeWorker();
      const envWithOrigin = { ...ENV, BOJ_ORIGIN_URL: "https://origin.example.test" };
      const res = await worker.fetch(
        new Request("https://app.boj-server.net/menu", {
          headers: { Authorization: "Bearer api-secret-token" },
        }),
        envWithOrigin,
      );
      assert.equal(res.status, 200, `expected edge fallback on upstream ${upstreamStatus}`);
      assert.equal(res.headers.get("x-boj-edge-fallback"), `origin-${upstreamStatus}`);
      const menu = await res.json();
      assert.ok(menu.summary.total > 0);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

