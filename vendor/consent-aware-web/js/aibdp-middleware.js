// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026-2027 Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// Vendored runtime middleware for metadatastician/consent-aware-web
// (AIBDP v0.2 + HTTP 430 Consent Required — draft-jewell-aibdp-00 &
// draft-jewell-http-430-consent-required-00).
//
// Zero external dependencies; runs identically on Bun, Node, Deno, and Cloudflare Workers.

export const AIBDP_VERSION = "0.2";
export const AIBDP_WELL_KNOWN_PATH = "/.well-known/aibdp.json";

export const AI_USER_AGENT_PATTERNS = Object.freeze([
  /GPTBot/i,
  /OAI-SearchBot/i,
  /ChatGPT-User/i,
  /Claude-Web/i,
  /ClaudeBot/i,
  /anthropic-ai/i,
  /Google-Extended/i,
  /CCBot/i,
  /PerplexityBot/i,
  /Bytespider/i,
  /Meta-ExternalAgent/i,
  /Amazonbot/i,
  /Applebot-Extended/i,
  /Omgilibot/i,
  /Diffbot/i,
  /cohere-ai/i,
  /YouBot/i,
]);

const EXEMPT_PREFIXES = Object.freeze([
  "/.well-known/",
  "/health",
  "/healthz",
  "/robots.txt",
]);

/**
 * Return true if the User-Agent matches a known AI crawler or agent.
 */
export function isAiUserAgent(userAgent) {
  if (typeof userAgent !== "string" || userAgent.length === 0) return false;
  return AI_USER_AGENT_PATTERNS.some((re) => re.test(userAgent));
}

/**
 * Extract the declared AI purpose from standard Consent-Aware Web headers.
 * Defaults to "training" for unlabelled AI scrapers (conservative / fail-closed).
 */
export function extractAiPurpose(headers = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lower[k.toLowerCase()] = String(v);
  }
  const raw =
    lower["x-ai-purpose"] ||
    lower["ai-purpose"] ||
    lower["x-purpose"] ||
    "";
  const normalized = raw.trim().toLowerCase().replace(/-/g, "_");
  return normalized || "training";
}

function matchPathPattern(pattern, pathname) {
  if (!pattern || pattern === "*") return true;
  if (pattern === pathname) return true;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return pathname.startsWith(prefix);
  }
  if (pattern.endsWith("*")) {
    return pathname.startsWith(pattern.slice(0, -1));
  }
  return false;
}

/**
 * Evaluate an incoming HTTP request against an AIBDP v0.2 manifest.
 *
 * Returns:
 *   - { allowed: true, status: 200, headers: { Link, X-AIBDP-Version, ... } }
 *   - { allowed: false, status: 430, headers, body }
 */
export function evaluateAibdpConsent(manifest, { pathname = "/", headers = {}, strictConditional = false } = {}) {
  const baseHeaders = {
    Link: `<${AIBDP_WELL_KNOWN_PATH}>; rel="ai-policy"`,
    "X-AIBDP-Version": manifest?.aibdp_version || AIBDP_VERSION,
  };

  // Never gate the policy manifest itself or liveness probes
  if (EXEMPT_PREFIXES.some((p) => pathname === p || pathname.startsWith(p))) {
    return { allowed: true, status: 200, reason: "exempt-path", headers: baseHeaders };
  }

  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lower[k.toLowerCase()] = String(v);
  }

  const ua = lower["user-agent"] || "";
  const explicitPurpose = lower["x-ai-purpose"] || lower["ai-purpose"] || lower["x-purpose"];
  const isAi = Boolean(explicitPurpose) || isAiUserAgent(ua);

  if (!isAi) {
    return { allowed: true, status: 200, reason: "non-ai-client", headers: baseHeaders };
  }

  const purpose = extractAiPurpose(lower);
  const policies = manifest?.policies || {};
  const policy = policies[purpose];

  // Unspecified purpose defaults to allowed unless manifest sets a default_policy
  if (!policy) {
    return { allowed: true, status: 200, reason: "purpose-unrestricted", purpose, headers: baseHeaders };
  }

  let effectiveStatus = policy.status;
  if (Array.isArray(policy.exceptions)) {
    for (const exc of policy.exceptions) {
      if (matchPathPattern(exc.path, pathname)) {
        effectiveStatus = exc.status;
        break;
      }
    }
  }

  if (effectiveStatus === "allowed") {
    return {
      allowed: true,
      status: 200,
      reason: "policy-allowed",
      purpose,
      headers: { ...baseHeaders, "X-AIBDP-Policy-Status": "allowed" },
    };
  }

  if (effectiveStatus === "conditional") {
    const consentAck = (lower["x-ai-consent-accepted"] || "").toLowerCase() === "true";
    if (!strictConditional || consentAck) {
      return {
        allowed: true,
        status: 200,
        reason: "policy-conditional",
        purpose,
        conditions: policy.conditions || [],
        headers: {
          ...baseHeaders,
          "X-AIBDP-Policy-Status": "conditional",
        },
      };
    }
  }

  // Procedural refusal: HTTP 430 Consent Required (distinct from 403 Unauthorized and 451 Legal)
  const body = {
    type: "https://consent-aware-web.org/errors/consent-required",
    title: "Consent Required",
    status: 430,
    detail:
      policy.rationale ||
      `AI use for purpose '${purpose}' is ${effectiveStatus} on this resource without explicit procedural consent.`,
    purpose,
    policy_status: effectiveStatus,
    conditions: policy.conditions || [],
    alternatives: policy.alternatives || "Consult /.well-known/aibdp.json for permitted uses and contact details.",
    aibdp_version: manifest?.aibdp_version || AIBDP_VERSION,
    canonical_uri: manifest?.canonical_uri || AIBDP_WELL_KNOWN_PATH,
    policy_uri: manifest?.policy_uri || AIBDP_WELL_KNOWN_PATH,
    contact: manifest?.contact || null,
  };

  return {
    allowed: false,
    status: 430,
    reason: "consent-required",
    purpose,
    headers: {
      ...baseHeaders,
      "Content-Type": "application/problem+json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-AIBDP-Policy-Status": effectiveStatus,
    },
    body,
  };
}
