// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// BoJ Server — outbound request construction in api-clients.js.
// fetch is replaced, so nothing here touches the network.
//
// Run: bun test mcp-bridge/tests/api_clients_test.js

import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";

process.env.GITHUB_TOKEN = "test-not-a-token";
process.env.GITLAB_TOKEN = "test-not-a-token";
const { handleGitHubTool, handleGitLabTool, invokeCartridge } = await import("../lib/api-clients.js?api_clients_test");

let calls = [];
let reply;

// Deno's node:test has no beforeEach, so each test installs the stub itself.
function test(name, fn) {
  nodeTest(name, async () => {
    const realFetch = globalThis.fetch;
    calls = [];
    reply = () => new Response("{}", { status: 200 });
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: new URL(url), opts });
      return reply();
    };
    try {
      await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

test("GitHub: arguments cannot leave their path segment", async () => {
  const bad = [
    ["boj_github_get_repo", { owner: "..", repo: "user" }],
    ["boj_github_get_repo", { owner: "o/../..", repo: "r" }],
    ["boj_github_create_issue", { owner: "../user", repo: "repos?x=", title: "t" }],
    ["boj_github_get_issue", { owner: "o", repo: "r", issue_number: "1/../../../../user" }],
    ["boj_github_merge_pr", { owner: "o", repo: "r", pull_number: "1/../2" }],
    ["boj_github_get_file", { owner: "o", repo: "r", path: "../../../../user" }],
  ];
  for (const [tool, args] of bad) {
    const r = await handleGitHubTool(tool, args);
    assert.match(r.error ?? "", /^Invalid /, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, 0);
});

test("GitHub: query values and file paths are encoded", async () => {
  await handleGitHubTool("boj_github_list_issues", { owner: "o", repo: "r", state: "open&per_page=9" });
  assert.equal(calls[0].url.searchParams.get("state"), "open&per_page=9");
  await handleGitHubTool("boj_github_get_file", { owner: "o", repo: ".github", path: "a dir/b?c#d.md", ref: "feat/x&y" });
  assert.equal(calls[1].url.pathname, "/repos/o/.github/contents/a%20dir/b%3Fc%23d.md");
  assert.equal(calls[1].url.searchParams.get("ref"), "feat/x&y");
});

test("GitLab: project_id is one segment and redirects are not followed", async () => {
  assert.match((await handleGitLabTool("boj_gitlab_get_project", { project_id: ".." })).error ?? "", /^Invalid /);
  assert.equal(calls.length, 0);
  await handleGitLabTool("boj_gitlab_get_project", { project_id: "group/proj" });
  assert.equal(calls[0].url.pathname, "/api/v4/projects/group%2Fproj");
  assert.equal(calls[0].opts.redirect, "manual");
  reply = () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } });
  const r = await handleGitLabTool("boj_gitlab_get_project", { project_id: "1" });
  assert.match(r.error ?? "", /redirect/);
});

test("every outbound call carries a deadline", async () => {
  await handleGitHubTool("boj_github_list_repos", {});
  await handleGitHubTool("boj_github_graphql", { query: "{viewer{login}}" });
  await handleGitLabTool("boj_gitlab_list_projects", {});
  await invokeCartridge("x-mcp", {});
  assert.equal(calls.length, 4);
  for (const c of calls) assert.ok(c.opts.signal instanceof AbortSignal, c.url.href);
});

test("an invocation that runs out of time says so", async () => {
  globalThis.fetch = async () => { throw new DOMException("timed out", "TimeoutError"); };
  assert.equal((await invokeCartridge("x-mcp", {})).error, "rest-timeout");
});
