// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — API client module
//
// Direct passthrough clients for GitHub and GitLab APIs, plus
// BoJ REST API wrappers for cartridge operations.

import { env } from "./runtime.js";
import { isValidCartridgeName } from "./security.js";
import { warn } from "./logger.js";
import { SERVER_VERSION } from "./version.js";

const BOJ_BASE = env.get("BOJ_URL") ?? "http://localhost:7700";
const GITHUB_TOKEN = env.get("GITHUB_TOKEN") ?? "";
const GITLAB_TOKEN = env.get("GITLAB_TOKEN") ?? "";
const GITLAB_BASE = env.get("GITLAB_URL") ?? "https://gitlab.com";

// Every outbound call is bounded, so a stalled peer cannot hold a tool
// call open for ever. Invocations run real work and get longer.
const FETCH_TIMEOUT_MS = 30_000;
const INVOKE_TIMEOUT_MS = 300_000;

function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
}

// -------------------------------------------------------------------
// URL building. Tool arguments are data: each fills exactly one path
// segment or one query value and can never add another.
// -------------------------------------------------------------------

class InvalidArgument extends Error {}

/** One owner or repository name. */
function nameSegment(field, value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(value) || value === "." || value === "..") {
    throw new InvalidArgument(`Invalid ${field}`);
  }
  return value;
}

/** An issue or pull request number. */
function numberSegment(field, value) {
  if (!/^[1-9][0-9]{0,18}$/.test(String(value))) throw new InvalidArgument(`Invalid ${field}`);
  return String(value);
}

/** A file path inside a repository; "/" separates, everything else is encoded. */
function filePath(value) {
  const parts = String(value ?? "").split("/").filter((p) => p.length > 0);
  if (parts.some((p) => p === "." || p === "..")) throw new InvalidArgument("Invalid path");
  return parts.map(encodeURIComponent).join("/");
}

function repoPath(args) {
  return `/repos/${nameSegment("owner", args.owner)}/${nameSegment("repo", args.repo)}`;
}

function projectPath(args) {
  const id = String(args.project_id);
  if (id === "." || id === ".." || id.length === 0) throw new InvalidArgument("Invalid project_id");
  return `/projects/${encodeURIComponent(id)}`;
}

const q = encodeURIComponent;

/** Turn a refused argument into a tool error; let anything else propagate. */
async function withArgumentErrors(run) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof InvalidArgument) return { error: err.message };
    throw err;
  }
}

// ===================================================================
// BoJ REST API wrappers
// ===================================================================

/**
 * Report backend liveness: the REST /health payload plus per-cartridge status,
 * or a structured "rest-unavailable" result when the backend cannot be reached.
 * @returns {Promise<object>}
 */
async function fetchHealth() {
  try {
    const res = await fetchWithTimeout(`${BOJ_BASE}/health`);
    const health = await res.json();
    
    // Add cartridge connection status
    const cartridges = await fetchCartridges();
    const cartridgeStatus = {};
    for (const cartridge of cartridges.cartridges) {
      try {
        const info = await fetchCartridgeInfo(cartridge.name);
        cartridgeStatus[cartridge.name] = {
          status: "connected",
          tools: info.tools.length,
        };
      } catch {
        cartridgeStatus[cartridge.name] = {
          status: "disconnected",
          tools: 0,
        };
      }
    }
    
    return {
      ...health,
      cartridge_status: cartridgeStatus,
    };
  } catch {
    return {
      status: "rest-unavailable",
      mode: "stdio-only",
      message: "BoJ REST backend is not reachable at " + BOJ_BASE + ". It is the Elixir app in elixir/ (boj_rest): start it with `just run` (cd elixir && mix run --no-halt) or install the `boj-rest.service` user unit with `just install-service`; set BOJ_URL if it listens elsewhere. Offline-capable tools (menu, cartridges, cartridge-info, github, gitlab) still work; backend-only tools (invoke, research, codeseeker, cloud, comms, browser) fail until it is up.",
      base_url_probed: BOJ_BASE,
    };
  }
}

/** @returns {Promise<object>} */
async function fetchMenu() {
  try {
    const res = await fetchWithTimeout(`${BOJ_BASE}/menu`);
    return await res.json();
  } catch {
    warn("BoJ REST API unreachable, using offline menu");
    const { OFFLINE_MENU } = await import("./offline-menu.js");
    return OFFLINE_MENU;
  }
}

async function offlineCartridges() {
  const { OFFLINE_MENU } = await import("./offline-menu.js");
  return [...OFFLINE_MENU.tier_teranga, ...OFFLINE_MENU.tier_shield, ...OFFLINE_MENU.tier_ayo];
}

/** @returns {Promise<object>} */
async function fetchCartridges() {
  try {
    const res = await fetchWithTimeout(`${BOJ_BASE}/cartridges`);
    return await res.json();
  } catch {
    return {
      note: "Offline mode — cartridge matrix available when BoJ REST API is running",
      cartridges: [...new Set((await offlineCartridges()).map(cart => cart.name))],
    };
  }
}

/**
 * @param {string} name
 * @param {object} [params]
 * @returns {Promise<object>}
 */
async function invokeCartridge(name, params) {
  if (!isValidCartridgeName(name)) {
    return { error: `Invalid cartridge name: ${name}` };
  }
  // The host turns `credentials` into environment variables of the cartridge.
  // Those are the operator's to set, never the MCP caller's.
  if (params && Object.hasOwn(params, "credentials")) {
    return { error: "credentials-not-accepted", cartridge: name, message: "Credentials are set by the operator on the host, not sent with a tool call." };
  }
  try {
    const res = await fetchWithTimeout(`${BOJ_BASE}/cartridge/${encodeURIComponent(name)}/invoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params || {}),
    }, INVOKE_TIMEOUT_MS);
    return await res.json();
  } catch (err) {
    if (err?.name === "TimeoutError") {
      return { error: "rest-timeout", cartridge: name, message: `No answer within ${INVOKE_TIMEOUT_MS / 1000}s. The call may still have run.` };
    }
    return {
      error: "rest-unreachable",
      cartridge: name,
      message: "Could not reach the BoJ REST core at " + BOJ_BASE + " to route /cartridge/" + name + "/invoke. The core is implemented (Elixir REST/SSE → unified Zig ABI; see elixir/README.adoc and docs/architecture/README.adoc) — this means it is not running/reachable here, or the http-capability-gateway (ADR-0004 tier-2) is not yet wired. The stdio MCP bridge cannot dispatch on its own.",
      base_url_probed: BOJ_BASE,
    };
  }
}

/**
 * @param {string} name
 * @returns {Promise<object>}
 */
async function fetchCartridgeInfo(name) {
  if (!isValidCartridgeName(name)) {
    return { error: `Invalid cartridge name: ${name}` };
  }
  try {
    const res = await fetchWithTimeout(`${BOJ_BASE}/cartridge/${encodeURIComponent(name)}`);
    return await res.json();
  } catch {
    const all = await offlineCartridges();
    const found = all.find(c => c.name === name);
    return found || { error: `Unknown cartridge: ${name}` };
  }
}

// ===================================================================
// GitHub API
// ===================================================================

/**
 * @param {string} method
 * @param {string} path
 * @param {object} [body]
 * @returns {Promise<object>}
 */
async function githubApiCall(method, path, body) {
  if (!GITHUB_TOKEN) {
    return { error: "GITHUB_TOKEN not set. Store in vault-mcp or export to environment." };
  }
  try {
    const url = `https://api.github.com${path}`;
    const opts = {
      method,
      headers: {
        "Authorization": `Bearer ${GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": `boj-server/${SERVER_VERSION}`,
      },
    };
    if (body && method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetchWithTimeout(url, opts);
    const data = await res.json();
    const rateLimit = {
      remaining: res.headers.get("x-ratelimit-remaining"),
      reset: res.headers.get("x-ratelimit-reset"),
      limit: res.headers.get("x-ratelimit-limit"),
    };
    return { status: res.status, data, rateLimit };
  } catch (err) {
    return { error: `GitHub API error: ${err.message}` };
  }
}

/**
 * @param {string} query
 * @param {object} [variables]
 * @returns {Promise<object>}
 */
async function githubGraphQL(query, variables) {
  if (!GITHUB_TOKEN) {
    return { error: "GITHUB_TOKEN not set." };
  }
  try {
    const res = await fetchWithTimeout("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GITHUB_TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": `boj-server/${SERVER_VERSION}`,
      },
      body: JSON.stringify({ query, variables: variables || {} }),
    });
    return await res.json();
  } catch (err) {
    return { error: `GitHub GraphQL error: ${err.message}` };
  }
}

/**
 * Route GitHub tool calls to real API.
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @returns {Promise<object>}
 */
function handleGitHubTool(toolName, args) {
  return withArgumentErrors(() => routeGitHubTool(toolName, args));
}

async function routeGitHubTool(toolName, args) {
  switch (toolName) {
    case "boj_github_list_repos":
      return githubApiCall("GET", `/user/repos?per_page=${q(args.per_page || 30)}&sort=${q(args.sort || "updated")}`);
    case "boj_github_get_repo":
      return githubApiCall("GET", repoPath(args));
    case "boj_github_create_issue":
      return githubApiCall("POST", `${repoPath(args)}/issues`, { title: args.title, body: args.body, labels: args.labels });
    case "boj_github_list_issues":
      return githubApiCall("GET", `${repoPath(args)}/issues?state=${q(args.state || "open")}&per_page=${q(args.per_page || 30)}`);
    case "boj_github_get_issue":
      return githubApiCall("GET", `${repoPath(args)}/issues/${numberSegment("issue_number", args.issue_number)}`);
    case "boj_github_comment_issue":
      return githubApiCall("POST", `${repoPath(args)}/issues/${numberSegment("issue_number", args.issue_number)}/comments`, { body: args.body });
    case "boj_github_create_pr":
      return githubApiCall("POST", `${repoPath(args)}/pulls`, { title: args.title, body: args.body, head: args.head, base: args.base || "main" });
    case "boj_github_list_prs":
      return githubApiCall("GET", `${repoPath(args)}/pulls?state=${q(args.state || "open")}`);
    case "boj_github_get_pr":
      return githubApiCall("GET", `${repoPath(args)}/pulls/${numberSegment("pull_number", args.pull_number)}`);
    case "boj_github_merge_pr":
      return githubApiCall("PUT", `${repoPath(args)}/pulls/${numberSegment("pull_number", args.pull_number)}/merge`, { merge_method: args.method || "merge" });
    case "boj_github_search_code":
      return githubApiCall("GET", `/search/code?q=${encodeURIComponent(args.query)}`);
    case "boj_github_search_issues":
      return githubApiCall("GET", `/search/issues?q=${encodeURIComponent(args.query)}`);
    case "boj_github_get_file":
      return githubApiCall("GET", `${repoPath(args)}/contents/${filePath(args.path)}?ref=${q(args.ref || "main")}`);
    case "boj_github_graphql":
      return githubGraphQL(args.query, args.variables);
    default:
      return { error: `Unknown GitHub tool: ${toolName}` };
  }
}

// ===================================================================
// GitLab API
// ===================================================================

/**
 * @param {string} method
 * @param {string} path
 * @param {object} [body]
 * @returns {Promise<object>}
 */
async function gitlabApiCall(method, path, body) {
  if (!GITLAB_TOKEN) {
    return { error: "GITLAB_TOKEN not set." };
  }
  try {
    const url = `${GITLAB_BASE}/api/v4${path}`;
    const opts = {
      method,
      headers: {
        "PRIVATE-TOKEN": GITLAB_TOKEN,
        "Accept": "application/json",
        "User-Agent": `boj-server/${SERVER_VERSION}`,
      },
    };
    if (body && method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    // fetch() drops Authorization on a cross-origin redirect but keeps
    // PRIVATE-TOKEN, so redirects are not followed with the token attached.
    opts.redirect = "manual";
    const res = await fetchWithTimeout(url, opts);
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      return { error: "GitLab answered with a redirect, which is not followed. Check GITLAB_URL, and use the project's current path or numeric id." };
    }
    const data = await res.json();
    return { status: res.status, data };
  } catch (err) {
    return { error: `GitLab API error: ${err.message}` };
  }
}

/**
 * Route GitLab tool calls to real API.
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @returns {Promise<object>}
 */
function handleGitLabTool(toolName, args) {
  return withArgumentErrors(() => routeGitLabTool(toolName, args));
}

async function routeGitLabTool(toolName, args) {
  switch (toolName) {
    case "boj_gitlab_list_projects":
      return gitlabApiCall("GET", `/projects?owned=true&per_page=${q(args.per_page || 20)}`);
    case "boj_gitlab_get_project":
      return gitlabApiCall("GET", projectPath(args));
    case "boj_gitlab_create_issue":
      return gitlabApiCall("POST", `${projectPath(args)}/issues`, { title: args.title, description: args.description });
    case "boj_gitlab_list_issues":
      return gitlabApiCall("GET", `${projectPath(args)}/issues?state=${q(args.state || "opened")}`);
    case "boj_gitlab_create_mr":
      return gitlabApiCall("POST", `${projectPath(args)}/merge_requests`, { title: args.title, source_branch: args.source, target_branch: args.target || "main" });
    case "boj_gitlab_list_mrs":
      return gitlabApiCall("GET", `${projectPath(args)}/merge_requests?state=${q(args.state || "opened")}`);
    case "boj_gitlab_list_pipelines":
      return gitlabApiCall("GET", `${projectPath(args)}/pipelines`);
    case "boj_gitlab_setup_mirror":
      return gitlabApiCall("POST", `${projectPath(args)}/remote_mirrors`, { url: args.target_url, enabled: true });
    default:
      return { error: `Unknown GitLab tool: ${toolName}` };
  }
}

export {
  BOJ_BASE,
  fetchCartridgeInfo,
  fetchCartridges,
  fetchHealth,
  fetchMenu,
  handleGitHubTool,
  handleGitLabTool,
  invokeCartridge,
};
