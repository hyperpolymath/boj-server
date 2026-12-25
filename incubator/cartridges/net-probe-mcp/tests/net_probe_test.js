// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// Runs only against servers this file starts on loopback.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTool, parseAllow, stats } from "../mod.js";

const manifest = JSON.parse(readFileSync(new URL("../cartridge.json", import.meta.url), "utf8"));
let hits = 0;
let web, secure, port, tlsPort, dir;
const listen = (s) => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok(s.address().port)));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "net-probe-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=probe.test",
    "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
  web = http.createServer((req, res) => {
    hits++;
    if (req.url === "/bad") res.statusCode = 503;
    if (req.url === "/move") {
      res.statusCode = 302;
      res.setHeader("location", "/health");
    }
    res.end("x");
  });
  secure = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_q, r) => r.end());
  port = await listen(web);
  tlsPort = await listen(secure);
});
afterAll(() => {
  web?.close();
  secure?.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  hits = 0;
  process.env.NET_PROBE_ALLOW = `127.0.0.1:${port},127.0.0.1:${tlsPort}`;
});

test("deny by default: with no list every tool refuses and sends nothing", async () => {
  delete process.env.NET_PROBE_ALLOW;
  const calls = {
    net_http_health: { url: `http://127.0.0.1:${port}/` },
    net_tcp_latency: { host: "127.0.0.1", port },
    net_tls_inspect: { host: "127.0.0.1", port: tlsPort },
    net_service_discover: { service: "_http._tcp.example.com" },
    net_mesh_status: { peers: [`http://127.0.0.1:${port}/`] },
  };
  expect(Object.keys(calls).sort()).toEqual(manifest.tools.map((t) => t.name).sort());
  for (const [tool, args] of Object.entries(calls)) {
    const r = await handleTool(tool, args);
    expect([tool, r.status, r.data.error]).toEqual([tool, 403, "not-allowed"]);
  }
  expect(hits).toBe(0);
});

test("the list is exact: another port, a wildcard and a range are refused", async () => {
  expect((await handleTool("net_tcp_latency", { host: "127.0.0.1", port: 1 })).status).toBe(403);
  for (const entry of ["*", "*.example.com", "10.0.0.0/8", "h:1-9", "h:0", "h:70000"]) {
    expect(() => parseAllow(entry)).toThrow();
  }
  expect((await handleTool("net_tcp_latency", { host: "10.0.0.0/8", port })).status).toBe(400);
  expect([...parseAllow("Example.com, [::1]:8080")]).toEqual(["example.com|443", "::1|8080"]);
});

test("http health reports status and latency", async () => {
  const r = await handleTool("net_http_health", { url: `http://127.0.0.1:${port}/health`, samples: 4 });
  expect(r.status).toBe(200);
  expect(r.data.healthy).toBe(true);
  expect(r.data.samples.length).toBe(4);
  expect(r.data.latency.min_ms).toBeLessThanOrEqual(r.data.latency.max_ms);
  expect(hits).toBe(4);
  expect((await handleTool("net_http_health", { url: `http://127.0.0.1:${port}/bad` })).data.healthy).toBe(false);
});

test("a redirect is reported, not followed", async () => {
  const r = await handleTool("net_http_health", { url: `http://127.0.0.1:${port}/move`, samples: 1 });
  expect(r.data.samples[0].status).toBe(302);
  expect(r.data.healthy).toBe(false);
  expect(hits).toBe(1);
});

test("bad input is refused", async () => {
  for (const [tool, args] of [
    ["net_http_health", { url: "file:///etc/passwd" }],
    ["net_http_health", { url: `http://u:p@127.0.0.1:${port}/` }],
    ["net_http_health", { url: `http://127.0.0.1:${port}/`, samples: 11 }],
    ["net_tcp_latency", { host: "127.0.0.1", port: "80-90" }],
    ["net_service_discover", { service: "example.com" }],
    ["net_mesh_status", { peers: [] }],
    ["net_mesh_status", { peers: Array(17).fill(`http://127.0.0.1:${port}/`) }],
  ]) {
    expect([tool, (await handleTool(tool, args)).status]).toEqual([tool, 400]);
  }
  expect(hits).toBe(0);
  expect((await handleTool("toString", {})).status).toBe(404);
});

test("tcp latency reports an open port and a closed one", async () => {
  expect((await handleTool("net_tcp_latency", { host: "127.0.0.1", port })).data.reachable).toBe(true);
  const gone = http.createServer();
  const closed = await listen(gone);
  await new Promise((ok) => gone.close(ok));
  process.env.NET_PROBE_ALLOW = `127.0.0.1:${closed}`;
  const r = await handleTool("net_tcp_latency", { host: "127.0.0.1", port: closed, samples: 1 });
  expect(r.data.reachable).toBe(false);
  expect(r.data.latency).toBeNull();
});

test("tls inspect describes a self-signed certificate and calls it untrusted", async () => {
  const r = await handleTool("net_tls_inspect", { host: "127.0.0.1", port: tlsPort });
  expect(r.status).toBe(200);
  expect(r.data.trusted).toBe(false);
  expect(r.data.trust_error).toBeTruthy();
  expect(r.data.subject).toBe("probe.test");
  expect(r.data.expired).toBe(false);
  expect([29, 30]).toContain(r.data.days_left);
  expect((await handleTool("net_tls_inspect", { host: "127.0.0.1", port })).status).toBe(502);
});

test("mesh status: healthy, degraded, and one denied peer stops all traffic", async () => {
  const base = `http://127.0.0.1:${port}`;
  expect((await handleTool("net_mesh_status", { peers: [`${base}/a`, `${base}/b`] })).data.state).toBe("healthy");
  const r = await handleTool("net_mesh_status", { peers: [`${base}/a`, `${base}/bad`] });
  expect([r.data.state, r.data.up, r.data.total]).toEqual(["degraded", 1, 2]);
  hits = 0;
  expect((await handleTool("net_mesh_status", { peers: [`${base}/a`, "https://example.com/"] })).status).toBe(403);
  expect(hits).toBe(0);
});

test("stats", () => {
  expect(stats([])).toBeNull();
  expect(stats([3, 1, 2, 10])).toEqual({ min_ms: 1, median_ms: 2.5, max_ms: 10 });
});
