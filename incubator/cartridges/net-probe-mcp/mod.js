// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// net-probe-mcp: read-only checks of endpoints the operator has named.
//
// Permission: deny by default. NET_PROBE_ALLOW is a comma-separated list of
// exact "host" (port 443 only) or "host:port" entries. Unset or empty means
// every call is refused before any packet is sent. There are no wildcards, no
// address ranges and no port ranges, so this cannot be used as a scanner.
import net from "node:net";
import tls from "node:tls";
import { resolveSrv, resolveTxt } from "node:dns/promises";

const TIMEOUT_MS = 5_000;
const MAX_SAMPLES = 10;
const MAX_PEERS = 16;
const HOST = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

class Refusal extends Error {
  constructor(status, code, detail) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}

/** Parse the allow list. A malformed entry is an error, not a silent skip. */
export function parseAllow(text) {
  const out = new Set();
  for (const raw of (text ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const m = /^(\[[0-9a-f:]+\]|[^:\s]+)(?::(\d{1,5}))?$/.exec(raw);
    const host = m?.[1].replace(/^\[|\]$/g, "");
    const port = Number(m?.[2] ?? 443);
    if (!m || !(HOST.test(host) || net.isIP(host)) || port < 1 || port > 65535) {
      throw new Refusal(500, "bad-allow-list", `NET_PROBE_ALLOW entry is not host or host:port: ${raw}`);
    }
    out.add(`${host}|${port}`);
  }
  return out;
}

function permit(host, port) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const p = Number(port);
  if (!(HOST.test(h) || net.isIP(h))) throw new Refusal(400, "bad-host", "host must be one name or address");
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Refusal(400, "bad-port", "port must be one integer, 1 to 65535");
  if (!parseAllow(process.env.NET_PROBE_ALLOW).has(`${h}|${p}`)) {
    throw new Refusal(403, "not-allowed", `${h}:${p} is not in NET_PROBE_ALLOW; nothing was sent`);
  }
  return { host: h, port: p };
}

function permitUrl(text) {
  let url;
  try {
    url = new URL(String(text));
  } catch {
    throw new Refusal(400, "bad-url", "url must be an absolute http or https URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Refusal(400, "bad-url", "only http and https are supported");
  if (url.username || url.password) throw new Refusal(400, "bad-url", "credentials in the URL are refused");
  permit(url.hostname, url.port || (url.protocol === "https:" ? 443 : 80));
  return url;
}

function sampleCount(value) {
  const n = value ?? 3;
  if (!Number.isInteger(n) || n < 1 || n > MAX_SAMPLES) {
    throw new Refusal(400, "bad-samples", `samples must be an integer from 1 to ${MAX_SAMPLES}`);
  }
  return n;
}

const ms = (since) => Math.round((performance.now() - since) * 100) / 100;

export function stats(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 100) / 100;
  return { min_ms: s[0], median_ms: median, max_ms: s[s.length - 1] };
}

async function httpOnce(url) {
  const start = performance.now();
  try {
    // Redirects are reported, never followed: the target may not be allowed.
    const r = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const latency_ms = ms(start);
    await r.body?.cancel();
    return { ok: r.ok, status: r.status, latency_ms };
  } catch (e) {
    return { ok: false, error: e.name === "TimeoutError" ? "timeout" : e.message };
  }
}

async function httpHealth(args) {
  const url = permitUrl(args.url);
  const samples = [];
  for (let i = sampleCount(args.samples); i > 0; i--) samples.push(await httpOnce(url));
  return {
    url: url.href,
    healthy: samples.every((s) => s.ok),
    latency: stats(samples.filter((s) => s.latency_ms !== undefined).map((s) => s.latency_ms)),
    samples,
  };
}

function tcpOnce(target) {
  return new Promise((done) => {
    const start = performance.now();
    const socket = net.connect(target);
    const finish = (r) => {
      socket.destroy();
      done(r);
    };
    socket.setTimeout(TIMEOUT_MS, () => finish({ ok: false, error: "timeout" }));
    socket.once("connect", () => finish({ ok: true, latency_ms: ms(start) }));
    socket.once("error", (e) => finish({ ok: false, error: e.code ?? e.message }));
  });
}

async function tcpLatency(args) {
  const target = permit(args.host, args.port ?? 443);
  const samples = [];
  for (let i = sampleCount(args.samples); i > 0; i--) samples.push(await tcpOnce(target));
  return {
    ...target,
    reachable: samples.every((s) => s.ok),
    latency: stats(samples.filter((s) => s.ok).map((s) => s.latency_ms)),
    samples,
  };
}

function tlsInspect(args) {
  const target = permit(args.host, args.port ?? 443);
  return new Promise((done, fail) => {
    // Verification still runs and is reported as "trusted". It does not abort
    // the handshake, because an expired or self-signed certificate is exactly
    // what an inspection has to describe. No application data is sent.
    const socket = tls.connect({
      ...target,
      servername: net.isIP(target.host) ? "" : target.host,
      rejectUnauthorized: false,
    });
    const stop = (e) => {
      socket.destroy();
      fail(new Refusal(502, "tls-failed", e));
    };
    socket.setTimeout(TIMEOUT_MS, () => stop("timeout"));
    socket.once("error", (e) => stop(e.message));
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const notAfter = Date.parse(cert?.valid_to ?? "");
      if (Number.isNaN(notAfter)) return stop("peer sent no readable certificate");
      done({
        ...target,
        trusted: socket.authorized === true,
        trust_error: socket.authorized ? null : String(socket.authorizationError?.code ?? socket.authorizationError ?? "unverified"),
        protocol: socket.getProtocol(),
        cipher: socket.getCipher()?.name ?? null,
        subject: cert.subject?.CN ?? null,
        issuer: cert.issuer?.CN ?? cert.issuer?.O ?? null,
        alt_names: cert.subjectaltname ?? null,
        valid_from: cert.valid_from,
        valid_to: cert.valid_to,
        days_left: Math.floor((notAfter - Date.now()) / 86_400_000),
        expired: notAfter < Date.now(),
        sha256: cert.fingerprint256 ?? null,
      });
      socket.end();
    });
  });
}

async function serviceDiscover(args) {
  const m = /^(_[a-z0-9-]{1,15}\._(?:tcp|udp))\.(.+)$/.exec(String(args.service ?? "").toLowerCase());
  if (!m || !HOST.test(m[2])) throw new Refusal(400, "bad-service", "service must look like _name._tcp.domain");
  permit(m[2], 443);
  const empty = (e) => {
    if (["ENOTFOUND", "ENODATA"].includes(e.code)) return [];
    throw new Refusal(502, "dns-failed", e.code ?? e.message);
  };
  const [srv, txt] = await Promise.all([resolveSrv(m[0]).catch(empty), resolveTxt(m[0]).catch(empty)]);
  return {
    service: m[0],
    found: srv.length > 0,
    // Listed only. An instance is not contacted unless it is itself allowed.
    instances: srv
      .map((r) => ({ host: r.name, port: r.port, priority: r.priority, weight: r.weight }))
      .sort((a, b) => a.priority - b.priority || b.weight - a.weight),
    txt: txt.map((parts) => parts.join("")),
  };
}

async function meshStatus(args) {
  if (!Array.isArray(args.peers) || args.peers.length < 1 || args.peers.length > MAX_PEERS) {
    throw new Refusal(400, "bad-peers", `peers must list 1 to ${MAX_PEERS} health URLs`);
  }
  // All permissions are settled first, so one denied peer means no traffic.
  const urls = args.peers.map(permitUrl);
  const peers = await Promise.all(urls.map(async (u) => ({ url: u.href, ...(await httpOnce(u)) })));
  const up = peers.filter((p) => p.ok).length;
  return { state: up === peers.length ? "healthy" : up === 0 ? "down" : "degraded", up, total: peers.length, peers };
}

const TOOLS = {
  net_http_health: httpHealth,
  net_tcp_latency: tcpLatency,
  net_tls_inspect: tlsInspect,
  net_service_discover: serviceDiscover,
  net_mesh_status: meshStatus,
};

export async function handleTool(toolName, args) {
  if (!Object.hasOwn(TOOLS, toolName)) return { status: 404, data: { error: "unknown-tool", detail: String(toolName) } };
  try {
    return { status: 200, data: await TOOLS[toolName](args ?? {}) };
  } catch (e) {
    if (e instanceof Refusal) return { status: e.status, data: { error: e.code, detail: e.message } };
    return { status: 500, data: { error: "internal", detail: e.message } };
  }
}
