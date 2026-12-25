// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// Runs against a resolver this file starts on loopback, never a public one.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import http from "node:http";
import { handleTool, parseCaa } from "../mod.js";

const manifest = JSON.parse(readFileSync(new URL("../cartridge.json", import.meta.url), "utf8"));
const seen = [];
const zone = {
  "signed.test A": { Status: 0, AD: true, Answer: [
    { name: "signed.test.", type: 1, TTL: 60, data: "192.0.2.1" }, { name: "signed.test.", type: 46, TTL: 60, data: "A 13 2 ..." }] },
  "signed.test SOA": { Status: 0, AD: true },
  "plain.test SOA": { Status: 0, AD: false },
  "broken.test SOA": { Status: 2, AD: false },
  "broken.test SOA cd": { Status: 0, AD: false },
  "dead.test SOA": { Status: 2, AD: false },
  "dead.test SOA cd": { Status: 2, AD: false },
  "signed.test CAA": { Status: 0, Answer: [
    { name: "signed.test.", type: 257, TTL: 60, data: '0 issue "ca.example; policy=ev"' },
    { name: "signed.test.", type: 257, TTL: 60, data: "\\# 11 00 05 69 73 73 75 65 63 61 2e 78" }] },
  "closed.test CAA": { Status: 0, Answer: [{ name: "closed.test.", type: 257, TTL: 60, data: '0 issue ";"' }] },
  "odd.test CAA": { Status: 0, Answer: [{ name: "odd.test.", type: 257, TTL: 60, data: "???" }] },
  "fail.test CAA": { Status: 2 },
};
let server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const q = new URL(req.url, "http://x").searchParams;
    const key = `${q.get("name")} ${q.get("type")}${q.get("cd") ? " cd" : ""}`;
    seen.push(key);
    res.end(JSON.stringify(zone[key] ?? { Status: 0 }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.DNS_SHIELD_RESOLVER = `http://127.0.0.1:${server.address().port}/dns-query`;
});
afterAll(() => server?.close());
beforeEach(() => {
  seen.length = 0;
  process.env.DNS_SHIELD_ALLOW = "signed.test,plain.test,broken.test,dead.test,closed.test,odd.test,fail.test";
});

test("deny by default: with no list every tool refuses and sends nothing", async () => {
  delete process.env.DNS_SHIELD_ALLOW;
  for (const t of manifest.tools) {
    const r = await handleTool(t.name, { domain: "signed.test" });
    expect([t.name, r.status, r.data.error]).toEqual([t.name, 403, "not-allowed"]);
  }
  expect(seen).toEqual([]);
});

test("a listed domain covers its subdomains and not a lookalike", async () => {
  expect((await handleTool("dns_resolve_doh", { domain: "WWW.signed.test." })).status).toBe(200);
  expect((await handleTool("dns_resolve_doh", { domain: "notsigned.test" })).status).toBe(403);
  process.env.DNS_SHIELD_ALLOW = "*";
  expect((await handleTool("dns_resolve_doh", { domain: "signed.test" })).status).toBe(500);
});

test("a lookup returns the records asked for, not the signatures", async () => {
  const r = await handleTool("dns_resolve_doh", { domain: "signed.test" });
  expect(r.data.answers).toEqual([{ name: "signed.test", type: 1, ttl: 60, data: "192.0.2.1" }]);
  expect(r.data.resolver_authenticated).toBe(true);
  expect((await handleTool("dns_resolve_doh", { domain: "signed.test", record_type: "ANY" })).status).toBe(400);
});

test("dnssec has four outcomes", async () => {
  const state = async (domain) => (await handleTool("dns_validate_dnssec", { domain })).data.state;
  expect(await state("signed.test")).toBe("resolver-validated");
  expect(await state("plain.test")).toBe("insecure");
  expect(await state("broken.test")).toBe("bogus");
  expect(await state("dead.test")).toBe("indeterminate");
});

test("caa climbs to the parent and reads both text forms", async () => {
  const r = await handleTool("dns_check_caa", { domain: "a.b.signed.test" });
  expect(r.data.found_at).toBe("signed.test");
  expect(r.data.issuers).toEqual(["ca.example", "ca.x"]);
  expect(seen).toEqual(["a.b.signed.test CAA", "b.signed.test CAA", "signed.test CAA"]);
});

test("caa: nobody may issue, no policy, and unreadable are three different answers", async () => {
  const closed = (await handleTool("dns_check_caa", { domain: "closed.test" })).data;
  expect([closed.restricted, closed.issuers]).toEqual([true, []]);
  const open = (await handleTool("dns_check_caa", { domain: "plain.test" })).data;
  expect([open.restricted, open.found_at]).toEqual([false, null]);
  expect((await handleTool("dns_check_caa", { domain: "odd.test" })).status).toBe(502);
  expect((await handleTool("dns_check_caa", { domain: "fail.test" })).status).toBe(502);
  expect(parseCaa("\\# 9 00 05 69")).toBeNull();
});

test("retired tools refuse and are not advertised", async () => {
  for (const t of ["dns_resolve_doq", "dns_flush_cache"]) {
    expect((await handleTool(t, { domain: "signed.test" })).status).toBe(501);
    expect(manifest.tools.some((m) => m.name === t)).toBe(false);
  }
});

test("a plain-http resolver off loopback is refused", async () => {
  const old = process.env.DNS_SHIELD_RESOLVER;
  process.env.DNS_SHIELD_RESOLVER = "http://192.0.2.1/dns-query";
  expect((await handleTool("dns_resolve_doh", { domain: "signed.test" })).data.error).toBe("bad-resolver");
  process.env.DNS_SHIELD_RESOLVER = old;
});
