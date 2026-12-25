// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// dns-shield-mcp: DNS-over-HTTPS lookups, CAA and DNSSEC status.
//
// Permission: deny by default. DNS_SHIELD_ALLOW is a comma-separated list of
// domains; a listed domain covers its subdomains. Unset or empty means every
// lookup is refused before any query is sent.
//
// DNSSEC: signatures are checked by the resolver, not here. The answer names
// the resolver and says "resolver-validated", never plain "validated".
const DEFAULT_RESOLVER = "https://cloudflare-dns.com/dns-query";
const TIMEOUT_MS = 5_000;
const TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, MX: 15, TXT: 16, AAAA: 28, SRV: 33, DS: 43, DNSKEY: 48, HTTPS: 65, CAA: 257 };
const RCODES = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 4: "NOTIMP", 5: "REFUSED" };
const NAME = /^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

class Refusal extends Error {
  constructor(status, code, detail) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}

function permit(domain) {
  const name = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!NAME.test(name)) throw new Refusal(400, "bad-domain", "domain must be one fully qualified name");
  const allowed = (process.env.DNS_SHIELD_ALLOW ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const a of allowed) {
    if (!NAME.test(a)) throw new Refusal(500, "bad-allow-list", `DNS_SHIELD_ALLOW entry is not a domain: ${a}`);
  }
  if (!allowed.some((a) => name === a || name.endsWith(`.${a}`))) {
    throw new Refusal(403, "not-allowed", `${name} is not in DNS_SHIELD_ALLOW; nothing was sent`);
  }
  return name;
}

function resolver() {
  const url = new URL(process.env.DNS_SHIELD_RESOLVER || DEFAULT_RESOLVER);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new Refusal(500, "bad-resolver", "DNS_SHIELD_RESOLVER must be https, or http on loopback");
  }
  return url;
}

async function query(name, type, checkingDisabled = false) {
  const url = resolver();
  url.searchParams.set("name", name);
  url.searchParams.set("type", type);
  url.searchParams.set("do", "1");
  if (checkingDisabled) url.searchParams.set("cd", "1");
  let r, body;
  try {
    r = await fetch(url, { headers: { accept: "application/dns-json" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await r.json();
  } catch (e) {
    throw new Refusal(502, "resolver-failed", e.name === "TimeoutError" ? "timeout" : e.message);
  }
  if (!r.ok || !Number.isInteger(body?.Status)) throw new Refusal(502, "resolver-failed", `HTTP ${r.status}, no DNS status`);
  const answers = (body.Answer ?? []).map((a) => ({ name: String(a.name).replace(/\.$/, ""), type: a.type, ttl: a.TTL, data: a.data }));
  return { resolver: url.host, rcode: RCODES[body.Status] ?? `RCODE${body.Status}`, ad: body.AD === true, answers };
}

async function resolveDoh(args) {
  const name = permit(args.domain);
  const type = String(args.record_type ?? "A").toUpperCase();
  if (!Object.hasOwn(TYPES, type)) throw new Refusal(400, "bad-type", `record_type must be one of ${Object.keys(TYPES).join(", ")}`);
  const q = await query(name, type);
  // Signatures (RRSIG) come back because DNSSEC was asked for; they are not the answer.
  const answers = q.answers.filter((a) => a.type === TYPES[type] || a.type === TYPES.CNAME);
  return { domain: name, record_type: type, resolver: q.resolver, rcode: q.rcode, resolver_authenticated: q.ad, answers };
}

/** CAA in presentation form, or in the RFC 3597 "\# len hex" form. */
export function parseCaa(data) {
  let m = /^(\d{1,3})\s+([a-z0-9]+)\s+"?([^"]*)"?$/i.exec(data);
  if (m) return { critical: (Number(m[1]) & 128) !== 0, tag: m[2].toLowerCase(), value: m[3] };
  m = /^\\#\s+(\d+)\s+([0-9a-f\s]+)$/i.exec(data);
  if (!m) return null;
  const bytes = (m[2].replace(/\s/g, "").match(/../g) ?? []).map((h) => parseInt(h, 16));
  if (bytes.length !== Number(m[1]) || bytes.length < 2 || bytes.length < 2 + bytes[1]) return null;
  const text = String.fromCharCode(...bytes.slice(2));
  return { critical: (bytes[0] & 128) !== 0, tag: text.slice(0, bytes[1]).toLowerCase(), value: text.slice(bytes[1]) };
}

async function checkCaa(args) {
  const name = permit(args.domain);
  // RFC 8659: climb from the name to the root and use the first CAA set found.
  const labels = name.split(".");
  for (let i = 0; i < labels.length; i++) {
    const at = labels.slice(i).join(".");
    const q = await query(at, "CAA");
    if (!["NOERROR", "NXDOMAIN"].includes(q.rcode)) throw new Refusal(502, "lookup-failed", `${at}: ${q.rcode}`);
    const raw = q.answers.filter((a) => a.type === TYPES.CAA);
    if (raw.length === 0) continue;
    const records = raw.map((a) => parseCaa(a.data));
    if (records.includes(null)) throw new Refusal(502, "unreadable-caa", `${at}: ${raw[records.indexOf(null)].data}`);
    const issuers = (tag) => records.filter((r) => r.tag === tag).map((r) => r.value.split(";")[0].trim()).filter(Boolean);
    const hasIssue = records.some((r) => r.tag === "issue");
    return { domain: name, found_at: at, resolver: q.resolver, restricted: hasIssue, issuers: issuers("issue"), wildcard_issuers: issuers("issuewild"), records };
  }
  return { domain: name, found_at: null, restricted: false, issuers: [], wildcard_issuers: [], records: [], note: "No CAA record: any public CA may issue." };
}

async function dnssecStatus(args) {
  const name = permit(args.domain);
  const q = await query(name, "SOA");
  let state;
  if (q.rcode === "SERVFAIL") {
    // The same question with checking disabled tells a bad signature from a dead zone.
    const unchecked = await query(name, "SOA", true);
    state = unchecked.rcode === "SERVFAIL" ? "indeterminate" : "bogus";
  } else if (["NOERROR", "NXDOMAIN"].includes(q.rcode)) {
    state = q.ad ? "resolver-validated" : "insecure";
  } else {
    state = "indeterminate";
  }
  return { domain: name, state, rcode: q.rcode, resolver: q.resolver, checked_by: "resolver", note: "The resolver checked the signatures; this cartridge did not." };
}

function unsupported(detail) {
  return () => {
    throw new Refusal(501, "not-implemented", detail);
  };
}

const TOOLS = {
  dns_resolve_doh: resolveDoh,
  dns_check_caa: checkCaa,
  dns_validate_dnssec: dnssecStatus,
  // Version 0.1.0 listed these two and answered with a canned success. They are
  // no longer in the manifest; an old caller gets a plain refusal.
  dns_resolve_doq: unsupported("DNS over QUIC is not implemented; use dns_resolve_doh"),
  dns_flush_cache: unsupported("this cartridge keeps no cache, so there is nothing to flush"),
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
