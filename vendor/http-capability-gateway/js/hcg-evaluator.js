// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// Vendored runtime evaluator for hyperpolymath/http-capability-gateway (DSL v1).
// Zero external dependencies; runs identically on Bun, Node, Deno, and Cloudflare Workers.
//
// Enforces:
//   1. Global verb allowlist (default-deny any verb omitted from governance.global_verbs)
//   2. Three-tier route lookup: exact -> anchored regex -> default-deny (no public fallback)
//   3. Trust-level hierarchy: public (0) < authenticated (1) < internal (2)
//   4. Untrusted header stripping for non-trusted proxies (Phase A §3 invariant 3)
//   5. Stealth 404 masking for internal routes probed by lesser-trust callers
//   6. Per-key sliding-window rate limiting and per-origin circuit breaker

const TRUST_RANK = Object.freeze({
  public: 0,
  authenticated: 1,
  internal: 2,
});

const UNTRUSTED_IDENTITY_HEADERS = Object.freeze([
  "x-trust-level",
  "x-node-identity",
  "x-forwarded-client-cert",
  "x-ssl-client-verify",
  "x-ssl-client-dn",
]);

/**
 * Normalise a trust level header string to a known rank.
 * Unknown or missing values always collapse to "public" (fail-closed).
 */
export function normalizeTrustLevel(raw) {
  if (typeof raw !== "string") return "public";
  const v = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TRUST_RANK, v) ? v : "public";
}

/**
 * Strip gateway-asserted identity/trust headers unless the caller arrived
 * via a trusted proxy / loopback hop.
 */
export function stripUntrustedHeaders(headers, { trustedProxy = false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase();
    if (!trustedProxy && UNTRUSTED_IDENTITY_HEADERS.includes(lk)) continue;
    out[lk] = v;
  }
  return out;
}

/**
 * Minimal deterministic parser for HCG DSL v1 YAML (config/gateway-policy-boj.yaml).
 * Supports dsl_version, governance.global_verbs, governance.routes[], and stealth.{enabled,status_code}.
 */
export function parseHcgPolicyYaml(yamlText) {
  const lines = String(yamlText).split(/\r?\n/);
  const policy = {
    dsl_version: null,
    governance: { global_verbs: [], routes: [] },
    stealth: { enabled: true, status_code: 404 },
  };

  let section = null;
  let subSection = null;
  let currentRoute = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const topMatch = line.match(/^([a-z_]+):\s*(.*)$/);
    if (topMatch) {
      const [, key, rest] = topMatch;
      const val = rest.trim().replace(/^["']|["']$/g, "");
      if (key === "dsl_version") {
        policy.dsl_version = val;
        section = null;
      } else {
        section = key;
        subSection = null;
        currentRoute = null;
      }
      continue;
    }

    if (section === "governance") {
      const subMatch = line.match(/^  ([a-z_]+):\s*$/);
      if (subMatch) {
        subSection = subMatch[1];
        currentRoute = null;
        continue;
      }
      if (subSection === "global_verbs") {
        const item = line.match(/^\s+-\s+([A-Z]+)\s*$/);
        if (item) policy.governance.global_verbs.push(item[1]);
      } else if (subSection === "routes") {
        const startRoute = line.match(/^\s+-\s+path:\s*"([^"]+)"\s*$/);
        if (startRoute) {
          currentRoute = { path: startRoute[1], verbs: [], exposure: "internal", stealth_profile: null, name: "" };
          policy.governance.routes.push(currentRoute);
          continue;
        }
        if (currentRoute) {
          const verbsInline = line.match(/^\s+verbs:\s*\[([^\]]+)\]\s*$/);
          if (verbsInline) {
            currentRoute.verbs = verbsInline[1]
              .split(",")
              .map((v) => v.trim().replace(/^["']|["']$/g, "").toUpperCase())
              .filter(Boolean);
            continue;
          }
          const kv = line.match(/^\s+(exposure|stealth_profile|name):\s*"([^"]+)"\s*$/);
          if (kv) currentRoute[kv[1]] = kv[2];
        }
      }
    } else if (section === "stealth") {
      const kv = line.match(/^\s+(enabled|status_code):\s*(\S+)\s*$/);
      if (kv) {
        if (kv[1] === "enabled") policy.stealth.enabled = kv[2] === "true";
        if (kv[1] === "status_code") policy.stealth.status_code = Number(kv[2]);
      }
    }
  }

  validateHcgPolicy(policy);
  return policy;
}

/**
 * Validate DSL v1 invariants (mirrors HttpCapabilityGateway.PolicyValidator).
 */
export function validateHcgPolicy(policy) {
  if (!policy || policy.dsl_version !== "1") {
    throw new Error(`HCG policy invalid: dsl_version must be "1", got ${JSON.stringify(policy?.dsl_version)}`);
  }
  const verbs = policy.governance?.global_verbs;
  if (!Array.isArray(verbs) || verbs.length === 0) {
    throw new Error("HCG policy invalid: governance.global_verbs must be a non-empty list");
  }
  const routes = policy.governance?.routes;
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new Error("HCG policy invalid: governance.routes must be a non-empty list");
  }
  for (const r of routes) {
    if (!r.path || !Array.isArray(r.verbs) || r.verbs.length === 0) {
      throw new Error(`HCG policy invalid: route missing path or verbs: ${JSON.stringify(r)}`);
    }
    if (!Object.prototype.hasOwnProperty.call(TRUST_RANK, r.exposure)) {
      throw new Error(`HCG policy invalid: unknown exposure ${JSON.stringify(r.exposure)} on ${r.path}`);
    }
  }
  const sc = policy.stealth?.status_code ?? 404;
  if (!Number.isInteger(sc) || sc < 100 || sc > 599) {
    throw new Error(`HCG policy invalid: stealth.status_code out of range: ${sc}`);
  }
  return true;
}

/**
 * Compile a validated DSL v1 policy into O(1) exact-route tables + precompiled regex rules.
 */
export function compileHcgPolicy(policy) {
  validateHcgPolicy(policy);
  const globalVerbs = new Set(policy.governance.global_verbs.map((v) => v.toUpperCase()));
  const exactByPath = new Map();
  const regexRules = [];

  for (const route of policy.governance.routes) {
    const compiled = {
      name: route.name || route.path,
      path: route.path,
      verbs: new Set(route.verbs.map((v) => v.toUpperCase())),
      exposure: route.exposure,
      minTrust: TRUST_RANK[route.exposure],
      stealth: Boolean(route.stealth_profile) && (policy.stealth?.enabled ?? true),
    };
    if (route.path.startsWith("^")) {
      compiled.regex = new RegExp(route.path);
      regexRules.push(compiled);
    } else {
      if (!exactByPath.has(route.path)) exactByPath.set(route.path, []);
      exactByPath.get(route.path).push(compiled);
    }
  }

  return {
    dslVersion: policy.dsl_version,
    globalVerbs,
    exactByPath,
    regexRules,
    stealthStatus: policy.stealth?.status_code ?? 404,
    stealthEnabled: policy.stealth?.enabled ?? true,
  };
}

/**
 * Evaluate a single HTTP request against a compiled HCG policy.
 * Fail-closed: unknown verbs, unmatched paths, and insufficient trust are denied.
 */
export function evaluateHcgRequest(compiled, { method, pathname, trustLevel = "public" }) {
  const verb = String(method || "").toUpperCase();
  const rank = TRUST_RANK[normalizeTrustLevel(trustLevel)];

  // Tier 0: Global verb allowlist (DELETE/PUT/PATCH etc. denied globally unless declared)
  if (!compiled.globalVerbs.has(verb)) {
    return {
      allow: false,
      status: 405,
      reason: "verb-globally-denied",
      rule: null,
      headers: { Allow: [...compiled.globalVerbs].join(", ") },
    };
  }

  // Collect matching rules for pathname (exact first, then regex)
  let pathMatches = compiled.exactByPath.get(pathname) || [];
  if (pathMatches.length === 0) {
    pathMatches = compiled.regexRules.filter((r) => r.regex.test(pathname));
  }

  // Default-deny: unmatched paths are NEVER public fallback
  if (pathMatches.length === 0) {
    return {
      allow: false,
      status: 404,
      reason: "route-unmatched-default-deny",
      rule: null,
      headers: {},
    };
  }

  // Find rule matching this verb
  const rule = pathMatches.find((r) => r.verbs.has(verb));
  if (!rule) {
    // If all rules for this path are stealthed internal rules and caller has lesser trust, mask as 404
    const allStealthHidden = pathMatches.every((r) => r.stealth && rank < r.minTrust);
    if (allStealthHidden) {
      return {
        allow: false,
        status: compiled.stealthStatus,
        reason: "stealth-denied",
        rule: pathMatches[0].name,
        headers: {},
      };
    }
    const allowedVerbs = [...new Set(pathMatches.flatMap((r) => [...r.verbs]))];
    return {
      allow: false,
      status: 405,
      reason: "verb-not-allowed-for-route",
      rule: pathMatches[0].name,
      headers: { Allow: allowedVerbs.join(", ") },
    };
  }

  // Trust-level check
  if (rank < rule.minTrust) {
    if (rule.stealth) {
      return {
        allow: false,
        status: compiled.stealthStatus,
        reason: "stealth-denied",
        rule: rule.name,
        headers: {},
      };
    }
    return {
      allow: false,
      status: 403,
      reason: "insufficient-trust",
      required: rule.exposure,
      rule: rule.name,
      headers: {},
    };
  }

  return {
    allow: true,
    status: 200,
    reason: "allowed",
    rule: rule.name,
    exposure: rule.exposure,
    headers: { "X-HCG-Policy-Rule": rule.name },
  };
}

/**
 * In-memory sliding-window rate limiter (mirrors HCG RateLimiter).
 */
export class SlidingWindowRateLimiter {
  constructor({ maxRequests = 120, windowMs = 60_000, maxKeys = 4096 } = {}) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }

  check(key, now = Date.now()) {
    const k = String(key || "anonymous");
    let timestamps = this.buckets.get(k);
    if (!timestamps) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        this.buckets.delete(oldest);
      }
      timestamps = [];
      this.buckets.set(k, timestamps);
    }
    const cutoff = now - this.windowMs;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
    if (timestamps.length >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + this.windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    timestamps.push(now);
    return { allowed: true, remaining: this.maxRequests - timestamps.length, retryAfterSec: 0 };
  }
}

/**
 * Per-origin circuit breaker (mirrors Proven.SafeCircuitBreaker & HCG CircuitBreaker).
 * States: "closed" -> "open" -> "half_open" -> "closed".
 */
export class OriginCircuitBreaker {
  constructor({ failureThreshold = 5, resetTimeoutMs = 30_000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = "closed";
    this.failures = 0;
    this.openedAt = 0;
  }

  canPass(now = Date.now()) {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (now - this.openedAt >= this.resetTimeoutMs) {
        this.state = "half_open";
        return true;
      }
      return false;
    }
    return true; // half_open probe
  }

  recordSuccess() {
    this.state = "closed";
    this.failures = 0;
    this.openedAt = 0;
  }

  recordFailure(now = Date.now()) {
    this.failures += 1;
    if (this.state === "half_open" || this.failures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = now;
    }
  }
}
