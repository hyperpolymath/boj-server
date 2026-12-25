// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — HTTP transport request-handling limits.
//
// Run: bun test mcp-bridge/tests/http_hardening_test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";

import { startHttpTransport, _internals } from "../lib/http-transport.js";

const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
const PING = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function withServer(opts, fn) {
  const port = await pickPort();
  const handle = await startHttpTransport({ bind: "127.0.0.1", authMode: "none", ...opts, port });
  try {
    return await fn({ handle, port });
  } finally {
    await handle.stop();
  }
}

/** Send exact bytes and return the status code, or null if the peer just closed. */
function raw(port, text, { abortAfterWrite = false, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(text);
      if (abortAfterWrite) setTimeout(() => { sock.destroy(); resolve(null); }, 50);
    });
    let got = "";
    const finish = () => {
      clearTimeout(timer);
      sock.destroy();
      const m = got.match(/^HTTP\/1\.1 (\d{3})/);
      resolve(m ? Number(m[1]) : null);
    };
    const timer = setTimeout(finish, timeoutMs);
    sock.on("data", (d) => { got += d; if (got.includes("\r\n\r\n")) finish(); });
    sock.on("error", finish);
    sock.on("close", finish);
  });
}

function post(port, body, headers = {}) {
  const all = { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Connection: "close", ...headers };
  const head = Object.entries(all).map(([k, v]) => `${k}: ${v}`).join("\r\n");
  return raw(port, `POST /mcp HTTP/1.1\r\n${head}\r\n\r\n${body}`);
}

test("Origin: a foreign origin is refused, loopback and listed ones are not", async () => {
  await withServer({ allowedOrigins: ["https://ok.example"] }, async ({ port }) => {
    assert.equal(await post(port, PING, { Origin: "https://evil.example" }), 403);
    assert.equal(await post(port, PING, { Origin: "null" }), 403);
    assert.equal(await post(port, PING, { Origin: "http://127.0.0.1.evil.example" }), 403);
    assert.equal(await post(port, PING, { Origin: "http://localhost:3000" }), 200);
    assert.equal(await post(port, PING, { Origin: "https://ok.example" }), 200);
    assert.equal(await post(port, PING), 200);
  });
});

test("Host: with auth=none only a loopback Host is served", async () => {
  await withServer({}, async ({ port }) => {
    assert.equal(await post(port, PING, { Host: `evil.example:${port}` }), 403);
    assert.equal(await post(port, PING, { Host: `localhost:${port}` }), 200);
    assert.equal(await post(port, PING, { Host: `[::1]:${port}` }), 200);
  });
});

test("DELETE needs the same credentials as every other method", async () => {
  await withServer({ authMode: "bearer", tokens: ["t0ken"] }, async ({ handle, port }) => {
    const id = handle.sessions.create();
    const del = (headers) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "DELETE", headers: { "Mcp-Session-Id": id, ...headers } });
    assert.equal((await del({})).status, 401);
    assert.ok(handle.sessions.get(id));
    assert.equal((await del({ Authorization: "Bearer t0ken" })).status, 204);
    assert.equal(handle.sessions.get(id), undefined);
  });
});

test("malformed requests get an answer and the server stays up", async () => {
  await withServer({}, async ({ port }) => {
    const host = `Host: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`;
    assert.equal(await raw(port, `GET // HTTP/1.1\r\n${host}`), 404);
    for (const body of ["null", "1", "\"x\"", "[]"]) assert.equal(await post(port, body), 400, body);
    // A client that promises a body and goes away.
    await raw(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\n\r\n{`, { abortAfterWrite: true });
    assert.equal(await post(port, PING), 200);
  });
});

test("an unauthenticated client is refused before its body is read", async () => {
  await withServer({ authMode: "bearer", tokens: ["t0ken"] }, async ({ port }) => {
    const head = `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\n\r\n`;
    assert.equal(await raw(port, head), 401);
  });
});

test("the session table is bounded and recovers once sessions expire", async () => {
  const sessions = new _internals.SessionManager({ timeoutMs: 1000, maxSessions: 2 });
  const auth = { authMode: "none", tokens: new Set() };
  const init = () => _internals.handleMcpPost({ rawBody: INIT, headers: {}, sessions, auth });
  assert.equal((await init()).status, 200);
  assert.equal((await init()).status, 200);
  assert.equal((await init()).status, 503);
  assert.equal(sessions.sessions.size, 2);
  for (const s of sessions.sessions.values()) s.lastSeenMs -= 5000;
  assert.equal((await init()).status, 200);
});

test("streams per session are bounded", () => {
  const sm = new _internals.SessionManager();
  const id = sm.create();
  let attached = 0;
  for (let i = 0; i < 50; i++) if (sm.attachStream(id, { close() {} })) attached += 1;
  assert.equal(attached, 8);
});

test("a client that stalls mid-body is cut off at the limit, not at twice the limit", async () => {
  await withServer({ requestTimeoutMs: 500 }, async ({ port }) => {
    const started = Date.now();
    const status = await raw(port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 1000\r\n\r\n{`, { timeoutMs: 5000 });
    assert.equal(status, 408);
    assert.ok(Date.now() - started < 3000);
    assert.equal(await post(port, PING), 200);
  });
});

test("stop() finishes while an event stream is open", async () => {
  const port = await pickPort();
  const handle = await startHttpTransport({ bind: "127.0.0.1", authMode: "none", port });
  const id = handle.sessions.create();
  const sock = connect(port, "127.0.0.1", () => sock.write(`GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nMcp-Session-Id: ${id}\r\n\r\n`));
  sock.on("error", () => {});
  await new Promise((resolve) => sock.once("data", resolve));
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve("late"), 4000); });
  const outcome = await Promise.race([handle.stop().then(() => "stopped"), late]);
  clearTimeout(timer);
  sock.destroy();
  assert.equal(outcome, "stopped");
});
