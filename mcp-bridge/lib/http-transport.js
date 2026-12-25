// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — MCP Streamable HTTP transport (per ADR-0013, PR1 of 2)
//
// Adds an HTTP+SSE transport alongside stdio. Same `dispatchMcpMessage`,
// same `hardeningGate`, same tool surface — only the I/O layer differs.
//
// Endpoints:
//   POST /mcp     — submit a JSON-RPC request, get a JSON response
//   GET  /mcp     — open an SSE stream for server-initiated notifications
//   GET  /healthz — liveness probe (200 OK, no auth)
//
// Headers:
//   Mcp-Session-Id     — server-issued on `initialize`; client sends it
//                        on every subsequent request
//   Origin             — if sent, must be loopback or listed in
//                        BOJ_HTTP_ALLOWED_ORIGINS (CSV)
//   Authorization      — `Bearer <token>` when BOJ_HTTP_AUTH=bearer
//
// Zero deps. Uses Deno.serve / node:http via runtime detection.

import { isDeno, env } from "./runtime.js";
import { dispatchMcpMessage } from "./dispatcher.js";
import { sanitizeErrorMessage } from "./security.js";
import { info, warn } from "./logger.js";

const DEFAULT_PORT = 7780;
const DEFAULT_BIND = "127.0.0.1";
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const SSE_KEEPALIVE_MS = 25 * 1000;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB — same as stdio buffer cap

// Ceilings on state one client can make the server hold.
const MAX_SESSIONS = 1024;
const MAX_STREAMS_PER_SESSION = 8;
const MAX_CONNECTIONS = 1024;
// Time allowed for a client to deliver a complete request.
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Node and Bun look for late requests only this often (their default is 30 s,
// which would let a request run to twice its limit).
const TIMEOUT_CHECK_MS = 1000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"]);

// globalThis.crypto.randomUUID is stable on Deno (all versions) and Node
// (>=18.17). package.json declares engines.node >=18.0.0 — older Node 18
// builds without globalThis.crypto.randomUUID are out of support.
function makeSessionId() {
  return globalThis.crypto.randomUUID();
}

/**
 * Parse the BOJ_HTTP_AUTH_TOKENS CSV into a Set. Empty tokens are
 * dropped. Whitespace around each token is trimmed.
 */
function parseTokens(raw) {
  if (!raw) return new Set();
  return new Set(
    raw.split(",")
      .map((t) => t.trim())
      .filter((t) => t.length > 0),
  );
}

function isLoopback(host) {
  if (!host) return false;
  return LOOPBACK_HOSTS.has(host);
}

/**
 * Hostname part of an authority ("host", "host:port", "[v6]:port") in
 * lower case without brackets, or null when it does not parse.
 */
function authorityHostname(authority) {
  if (typeof authority !== "string" || authority.length === 0) return null;
  if (/[\s/\\@?#]/.test(authority)) return null;
  try {
    return new URL(`http://${authority}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Check where a request says it comes from. MCP's Streamable HTTP
 * transport requires servers to validate Origin.
 *   - Origin, when present, must be loopback or listed in
 *     BOJ_HTTP_ALLOWED_ORIGINS. Clients that are not browsers send none.
 *   - With auth=none the Host must be loopback too.
 */
function checkRequestSource({ authMode, allowedOrigins, headers }) {
  const denied = (error) => ({ ok: false, code: 403, body: { error } });
  const origin = headers["origin"];
  if (origin !== undefined && !allowedOrigins?.has(origin)) {
    let host = null;
    try {
      const u = new URL(origin);
      if (u.protocol === "http:" || u.protocol === "https:") host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch { /* unparseable origin stays null and is refused */ }
    if (!isLoopback(host)) return denied("origin not allowed");
  }
  if (authMode === "none" && !isLoopback(authorityHostname(headers["host"]))) {
    return denied("host not allowed");
  }
  return { ok: true };
}

/**
 * Read configuration from environment. Returns a normalised opts object
 * used by createHttpServer. Throws on configurations that would expose
 * the bridge unsafely (auth=none + non-loopback bind).
 */
export function configFromEnv() {
  const port = parseInt(env.get("BOJ_HTTP_PORT") ?? `${DEFAULT_PORT}`, 10) || DEFAULT_PORT;
  const bind = env.get("BOJ_HTTP_BIND") ?? DEFAULT_BIND;
  const authMode = (env.get("BOJ_HTTP_AUTH") ?? (isLoopback(bind) ? "none" : "bearer")).toLowerCase();
  const tokens = parseTokens(env.get("BOJ_HTTP_AUTH_TOKENS"));

  if (authMode === "none" && !isLoopback(bind)) {
    throw new Error(
      `BOJ_HTTP_AUTH=none refuses to serve on non-loopback bind '${bind}'. ` +
      `Set BOJ_HTTP_AUTH=bearer (with BOJ_HTTP_AUTH_TOKENS) or bind to 127.0.0.1.`,
    );
  }
  if (authMode === "bearer" && tokens.size === 0) {
    throw new Error(
      "BOJ_HTTP_AUTH=bearer requires BOJ_HTTP_AUTH_TOKENS (CSV of accepted tokens).",
    );
  }
  if (authMode !== "none" && authMode !== "bearer") {
    throw new Error(`Unsupported BOJ_HTTP_AUTH='${authMode}'. PR1 supports 'none' and 'bearer'; mTLS/OIDC owed in PR2.`);
  }

  const allowedOrigins = parseTokens(env.get("BOJ_HTTP_ALLOWED_ORIGINS"));

  return { port, bind, authMode, tokens, allowedOrigins };
}

// =====================================================================
// Session manager
// =====================================================================

class SessionManager {
  constructor({ timeoutMs = SESSION_TIMEOUT_MS, maxSessions = MAX_SESSIONS } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxSessions = maxSessions;
    this.sessions = new Map();
  }

  /** Mint a session, or return null when the table is full of live ones. */
  create() {
    if (this.sessions.size >= this.maxSessions) this.expireIdle();
    if (this.sessions.size >= this.maxSessions) return null;
    const id = makeSessionId();
    this.sessions.set(id, {
      id,
      createdMs: Date.now(),
      lastSeenMs: Date.now(),
      sseStreams: new Set(),
    });
    return id;
  }

  touch(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.lastSeenMs = Date.now();
    return true;
  }

  get(id) {
    return this.sessions.get(id);
  }

  delete(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    for (const stream of s.sseStreams) {
      try { stream.close(); } catch { /* ignore */ }
    }
    this.sessions.delete(id);
  }

  /** End every session and its streams, so that shutdown can finish. */
  closeAll() {
    for (const id of [...this.sessions.keys()]) this.delete(id);
  }

  /** Drop sessions idle beyond timeoutMs. Returns the count removed. */
  expireIdle(now = Date.now()) {
    let removed = 0;
    for (const [id, s] of this.sessions) {
      if (now - s.lastSeenMs > this.timeoutMs) {
        this.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  attachStream(id, stream) {
    const s = this.sessions.get(id);
    if (!s || s.sseStreams.size >= MAX_STREAMS_PER_SESSION) return false;
    s.sseStreams.add(stream);
    return true;
  }

  detachStream(id, stream) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.sseStreams.delete(stream);
  }

  /**
   * Fan out an event to every SSE stream for the given session. Used by
   * the ADR-0011 notifications path (wiring is owed; this is the seam).
   */
  emit(id, eventName, data) {
    const s = this.sessions.get(id);
    if (!s) return 0;
    let sent = 0;
    for (const stream of s.sseStreams) {
      try {
        stream.send(eventName, data);
        sent += 1;
      } catch {
        s.sseStreams.delete(stream);
      }
    }
    return sent;
  }
}

// =====================================================================
// Authentication
// =====================================================================

/** Compare without stopping at the first differing character. */
function sameToken(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) | 0) ^ b.charCodeAt(i);
  return diff === 0;
}

function tokenAccepted(tokens, presented) {
  let ok = false;
  for (const t of tokens) ok = sameToken(presented, t) || ok;
  return ok;
}

function checkAuth({ authMode, tokens, headerValue }) {
  if (authMode === "none") return { ok: true };
  if (authMode === "bearer") {
    if (!headerValue || typeof headerValue !== "string") {
      return { ok: false, code: 401, body: { error: "missing Authorization header" } };
    }
    const m = headerValue.match(/^Bearer\s+(.+)$/i);
    if (!m) return { ok: false, code: 401, body: { error: "expected 'Bearer <token>' Authorization header" } };
    if (!tokenAccepted(tokens, m[1].trim())) return { ok: false, code: 401, body: { error: "invalid bearer token" } };
    return { ok: true };
  }
  return { ok: false, code: 500, body: { error: `unsupported auth mode ${authMode}` } };
}

// =====================================================================
// Request handler (runtime-neutral)
// =====================================================================

/** Source check, then authentication. Every /mcp method goes through this. */
function admit({ headers, auth }) {
  const source = checkRequestSource({ authMode: auth.authMode, allowedOrigins: auth.allowedOrigins, headers });
  if (!source.ok) return source;
  return checkAuth({ authMode: auth.authMode, tokens: auth.tokens, headerValue: headers["authorization"] });
}

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

/**
 * Build the JSON-RPC response object for a POST /mcp call. Returns
 * `{ status, headers, body }` where body is a JS object (caller
 * stringifies). Pure-ish: only side effect is session-table mutation.
 */
async function handleMcpPost({ rawBody, headers, sessions, auth }) {
  const sessionHeader = headers["mcp-session-id"];

  const authResult = checkAuth({
    authMode: auth.authMode,
    tokens: auth.tokens,
    headerValue: headers["authorization"],
  });
  if (!authResult.ok) {
    return { status: authResult.code, headers: JSON_HEADERS, body: authResult.body };
  }

  if (rawBody.length > MAX_BODY_BYTES) {
    return {
      status: 413,
      headers: JSON_HEADERS,
      body: { jsonrpc: "2.0", error: { code: -32600, message: "Message too large" } },
    };
  }

  let msg;
  try {
    msg = JSON.parse(rawBody);
  } catch {
    return {
      status: 400,
      headers: JSON_HEADERS,
      body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    };
  }

  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      status: 400,
      headers: JSON_HEADERS,
      body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    };
  }

  let sessionId = sessionHeader;
  if (msg.method === "initialize") {
    // initialize mints a new session — ignore any client-supplied id
    sessionId = sessions.create();
    if (sessionId === null) {
      return {
        status: 503,
        headers: JSON_HEADERS,
        body: { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32000, message: "Too many open sessions" } },
      };
    }
  } else if (sessionId) {
    if (!sessions.touch(sessionId)) {
      return {
        status: 404,
        headers: JSON_HEADERS,
        body: { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32001, message: "Unknown or expired Mcp-Session-Id" } },
      };
    }
  }

  const response = await dispatchMcpMessage(msg, { transport: "http", sessionId });

  // notifications/* and any other no-response method
  if (response === null) {
    const respHeaders = { ...JSON_HEADERS };
    if (sessionId) respHeaders["Mcp-Session-Id"] = sessionId;
    return { status: 202, headers: respHeaders, body: "" };
  }

  const respHeaders = { ...JSON_HEADERS };
  if (sessionId) respHeaders["Mcp-Session-Id"] = sessionId;
  return { status: 200, headers: respHeaders, body: response };
}

// =====================================================================
// SSE stream wrapper (runtime-neutral handle)
// =====================================================================

function makeSseDenoStream(controller) {
  const encoder = new TextEncoder();
  return {
    send(event, data) {
      const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      controller.enqueue(encoder.encode(payload));
    },
    ping() {
      controller.enqueue(encoder.encode(`: keepalive\n\n`));
    },
    close() {
      try { controller.close(); } catch { /* idempotent */ }
    },
  };
}

function makeSseNodeStream(res) {
  return {
    send(event, data) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    ping() {
      res.write(`: keepalive\n\n`);
    },
    close() {
      try { res.end(); } catch { /* idempotent */ }
    },
  };
}

// =====================================================================
// Server lifecycle — Deno path
// =====================================================================

/**
 * Read a request body as text within a size cap and a deadline. Returns
 * `{ text }`, or `{ status, message }` when a limit is passed.
 */
async function readBodyCapped(req, timeoutMs) {
  const tooLarge = { status: 413, message: "Message too large" };
  if (Number(req.headers.get("content-length")) > MAX_BODY_BYTES) return tooLarge;
  if (!req.body) return { text: "" };
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), deadline]);
      if (step === null) {
        reader.cancel().catch(() => { /* the client has gone */ });
        return { status: 408, message: "Request timed out" };
      }
      if (step.done) return { text: text + decoder.decode() };
      total += step.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        reader.cancel().catch(() => { /* the client has gone */ });
        return tooLarge;
      }
      text += decoder.decode(step.value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
}

// Deno.serve has no setting for the number of connections or for the time a
// client takes over its headers, so those two limits hold on Node and Bun only.
async function startDeno({ port, bind, sessions, auth, requestTimeoutMs }) {
  const handler = async (req) => {
    const url = new URL(req.url);
    const headers = {};
    for (const [k, v] of req.headers) headers[k.toLowerCase()] = v;

    if (url.pathname === "/healthz" && req.method === "GET") {
      return new Response("ok\n", { status: 200, headers: { "Content-Type": "text/plain" } });
    }

    if (url.pathname !== "/mcp") {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: JSON_HEADERS });
    }

    const admitted = admit({ headers, auth });
    if (!admitted.ok) {
      return new Response(JSON.stringify(admitted.body), { status: admitted.code, headers: JSON_HEADERS });
    }

    if (req.method === "POST") {
      const read = await readBodyCapped(req, requestTimeoutMs);
      if (read.status) {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: read.message } }),
          { status: read.status, headers: JSON_HEADERS },
        );
      }
      const out = await handleMcpPost({ rawBody: read.text, headers, sessions, auth });
      return new Response(
        typeof out.body === "string" ? out.body : JSON.stringify(out.body),
        { status: out.status, headers: out.headers },
      );
    }

    if (req.method === "GET") {
      const sessionId = headers["mcp-session-id"];
      if (!sessionId || !sessions.touch(sessionId)) {
        return new Response(JSON.stringify({ error: "missing or invalid Mcp-Session-Id" }), { status: 400, headers: JSON_HEADERS });
      }
      if (sessions.get(sessionId).sseStreams.size >= MAX_STREAMS_PER_SESSION) {
        return new Response(JSON.stringify({ error: "too many streams for this session" }), { status: 429, headers: JSON_HEADERS });
      }
      let stream;
      const body = new ReadableStream({
        start(controller) {
          stream = makeSseDenoStream(controller);
          sessions.attachStream(sessionId, stream);
          stream.send("ready", { sessionId });
          const keepalive = setInterval(() => {
            try { stream.ping(); } catch { clearInterval(keepalive); }
          }, SSE_KEEPALIVE_MS);
          stream._keepalive = keepalive;
        },
        cancel() {
          if (stream?._keepalive) clearInterval(stream._keepalive);
          sessions.detachStream(sessionId, stream);
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "Mcp-Session-Id": sessionId,
        },
      });
    }

    if (req.method === "DELETE") {
      const sessionId = headers["mcp-session-id"];
      if (sessionId) sessions.delete(sessionId);
      // 204 responses MUST NOT carry a body per RFC 9110; Deno's
      // Response constructor enforces null-body status codes.
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ error: "method not allowed" }), { status: 405, headers: JSON_HEADERS });
  };

  const server = Deno.serve({ port, hostname: bind, onListen: () => {} }, handler);
  info("MCP HTTP transport listening", { bind, port, authMode: auth.authMode });
  return {
    address: { host: bind, port },
    async stop() {
      try { await server.shutdown(); } catch { /* ignore */ }
    },
  };
}

// =====================================================================
// Server lifecycle — Node path
// =====================================================================

async function startNode({ port, bind, sessions, auth, requestTimeoutMs }) {
  const { createServer } = await import("node:http");

  const handle = async (req, res) => {
    // req.url is client-controlled ("//" and absolute forms do not parse as
    // a path), so take the path textually instead of through new URL().
    const url = { pathname: String(req.url ?? "").split("?", 1)[0] };
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : v;
    }

    if (url.pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok\n");
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    const admitted = admit({ headers, auth });
    if (!admitted.ok) {
      res.writeHead(admitted.code, { ...JSON_HEADERS, "Connection": "close" });
      res.end(JSON.stringify(admitted.body));
      return;
    }

    if (req.method === "POST") {
      const chunks = [];
      let total = 0;
      let oversized = false;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) { oversized = true; break; }
        chunks.push(chunk);
      }
      if (oversized) {
        res.writeHead(413, JSON_HEADERS);
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "Message too large" } }));
        return;
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const out = await handleMcpPost({ rawBody, headers, sessions, auth });
      res.writeHead(out.status, out.headers);
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
      return;
    }

    if (req.method === "GET") {
      const sessionId = headers["mcp-session-id"];
      if (!sessionId || !sessions.touch(sessionId)) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: "missing or invalid Mcp-Session-Id" }));
        return;
      }
      if (sessions.get(sessionId).sseStreams.size >= MAX_STREAMS_PER_SESSION) {
        res.writeHead(429, JSON_HEADERS);
        res.end(JSON.stringify({ error: "too many streams for this session" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "Mcp-Session-Id": sessionId,
      });
      const stream = makeSseNodeStream(res);
      sessions.attachStream(sessionId, stream);
      stream.send("ready", { sessionId });
      const keepalive = setInterval(() => {
        try { stream.ping(); } catch { clearInterval(keepalive); }
      }, SSE_KEEPALIVE_MS);
      req.on("close", () => {
        clearInterval(keepalive);
        sessions.detachStream(sessionId, stream);
      });
      return;
    }

    if (req.method === "DELETE") {
      const sessionId = headers["mcp-session-id"];
      if (sessionId) sessions.delete(sessionId);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405, JSON_HEADERS);
    res.end(JSON.stringify({ error: "method not allowed" }));
  };

  // A failure in one request must end that request, never the process.
  const server = createServer({ connectionsCheckingInterval: Math.min(TIMEOUT_CHECK_MS, requestTimeoutMs) }, (req, res) => {
    handle(req, res).catch((e) => {
      warn("HTTP request failed", { error: sanitizeErrorMessage(e?.message ?? String(e)) });
      try {
        if (!res.headersSent) res.writeHead(500, JSON_HEADERS);
        res.end(JSON.stringify({ error: "internal error" }));
      } catch { /* the client has gone */ }
    });
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = requestTimeoutMs;
  server.maxConnections = MAX_CONNECTIONS;

  await new Promise((resolve, reject) => {
    const onError = (e) => { server.off("listening", onListen); reject(e); };
    const onListen = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListen);
    server.listen(port, bind);
  });

  info("MCP HTTP transport listening", { bind, port, authMode: auth.authMode });

  return {
    address: server.address(),
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// =====================================================================
// Public entry point
// =====================================================================

/**
 * Start the HTTP transport. Returns a handle with `.stop()` for tests
 * and graceful shutdown. Errors during startup propagate.
 *
 * @param {object} [opts] override env-derived config; useful in tests
 * @param {number} [opts.port]
 * @param {string} [opts.bind]
 * @param {"none"|"bearer"} [opts.authMode]
 * @param {Iterable<string>} [opts.tokens]
 * @param {number} [opts.sessionTimeoutMs]
 * @param {Iterable<string>} [opts.allowedOrigins]
 * @param {number} [opts.requestTimeoutMs]
 * @returns {Promise<{ address: object, stop: () => Promise<void>, sessions: SessionManager }>}
 */
export async function startHttpTransport(opts = {}) {
  const envConfig = (() => {
    try { return configFromEnv(); } catch (e) {
      // tests pass opts directly; only fail if env was the source of config
      if (opts.port === undefined && opts.bind === undefined && opts.authMode === undefined) {
        throw e;
      }
      return null;
    }
  })();

  const port = opts.port ?? envConfig?.port ?? DEFAULT_PORT;
  const bind = opts.bind ?? envConfig?.bind ?? DEFAULT_BIND;
  const authMode = opts.authMode ?? envConfig?.authMode ?? (isLoopback(bind) ? "none" : "bearer");
  const tokens = opts.tokens ? new Set(opts.tokens) : (envConfig?.tokens ?? new Set());

  if (authMode === "none" && !isLoopback(bind)) {
    throw new Error(`Refusing to start: BOJ_HTTP_AUTH=none on non-loopback bind '${bind}'.`);
  }
  if (authMode === "bearer" && tokens.size === 0) {
    throw new Error("BOJ_HTTP_AUTH=bearer requires at least one token.");
  }

  const sessions = new SessionManager({ timeoutMs: opts.sessionTimeoutMs ?? SESSION_TIMEOUT_MS });

  const reaper = setInterval(() => {
    const removed = sessions.expireIdle();
    if (removed > 0) info("HTTP sessions expired", { count: removed });
  }, 60 * 1000);
  if (typeof reaper.unref === "function") reaper.unref();

  const allowedOrigins = opts.allowedOrigins
    ? new Set(opts.allowedOrigins)
    : (envConfig?.allowedOrigins ?? new Set());
  const auth = { authMode, tokens, allowedOrigins };
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

  let handle;
  if (isDeno) {
    handle = await startDeno({ port, bind, sessions, auth, requestTimeoutMs });
  } else {
    handle = await startNode({ port, bind, sessions, auth, requestTimeoutMs });
  }

  return {
    address: handle.address,
    sessions,
    async stop() {
      clearInterval(reaper);
      sessions.closeAll();
      await handle.stop();
    },
  };
}

// Exposed for tests
export const _internals = {
  SessionManager,
  checkAuth,
  checkRequestSource,
  parseTokens,
  isLoopback,
  handleMcpPost,
  configFromEnv,
};
