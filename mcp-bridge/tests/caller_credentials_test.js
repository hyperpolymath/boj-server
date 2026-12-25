// SPDX-License-Identifier: MPL-2.0
// Copyright (c) Jonathan D.A. Jewell <j.d.a.jewell@open.ac.uk>
//
// An MCP caller cannot set a cartridge's environment. fetch is replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { invokeCartridge } from "../lib/api-clients.js";

test("credentials in a tool call are refused and nothing is sent", async () => {
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent += 1; return new Response("{}"); };
  try {
    for (const credentials of [{ ANY_SETTING: "x" }, {}, null]) {
      assert.equal((await invokeCartridge("x-mcp", { tool: "t", credentials })).error, "credentials-not-accepted");
    }
    assert.equal(sent, 0);
    await invokeCartridge("x-mcp", { tool: "t", arguments: { credentials: "an ordinary argument" } });
    await invokeCartridge("x-mcp", undefined);
    assert.equal(sent, 2);
  } finally { globalThis.fetch = real; }
});
