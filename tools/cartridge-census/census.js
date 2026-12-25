// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
//
// census.js: say what the host would really run for every cartridge.
//
//   bun tools/cartridge-census/census.js <registry>/cartridges [--adoc]
//
// The host (elixir/lib/boj_rest/router.ex, dispatch/4) runs the Zig library when
// the manifest has an "ffi" key, and mod.js only when it has none. So a working
// mod.js behind a canned library is never reached. This reads source; it does
// not run a cartridge, and it says "reads arguments", never "works".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const read = (p) => readFileSync(p, "utf8");

function* manifests(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "templates" || e.name.startsWith(".")) continue;
    if (e.isDirectory()) yield* manifests(join(dir, e.name));
    else if (e.name === "cartridge.json") yield join(dir, e.name);
  }
}

function files(dir, suffix) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(suffix));
}

/** Text of the exported boj_cartridge_invoke body, or null when absent. */
export function invokeBody(source) {
  const start = source.indexOf("fn boj_cartridge_invoke(");
  if (start < 0) return null;
  const end = source.indexOf("\n}", start);
  return source.slice(start, end < 0 ? undefined : end);
}

/** What the library's invoke does with the caller's arguments. */
export function classifyLibrary(dir) {
  const sources = files(join(dir, "ffi"), ".zig").filter((f) => !["build.zig", "cartridge_shim.zig"].includes(basename(f)));
  for (const f of sources) {
    const body = invokeBody(read(join(dir, "ffi", f)));
    if (body === null) continue;
    return /_\s*=\s*json_args\s*;/.test(body) ? "canned" : "reads-args";
  }
  return "no-invoke";
}

/** Where mod.js gets its answer. */
export function classifyModule(source) {
  if (source === null) return "none";
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  if (!/export\s+(async\s+)?(function|const)\s+handleTool\b/.test(code)) return "no-handler";
  // The host installs every cartridge flat, so a path out of its own folder is lost.
  if (/from\s+["']\.\.\/\.\.\//.test(code)) return "import-outside";
  if (/https?:\/\/(127\.0\.0\.1|localhost)|local:\/\//.test(code)) return "local-backend";
  if (/https:\/\/[a-z0-9]/i.test(code)) return "remote-api";
  return "self-contained";
}

export function verdict(row) {
  if (row.route === "library") {
    if (row.library === "reads-args") return "library reads arguments";
    if (row.library === "no-invoke") return "stub: library has no invoke";
    return row.module === "remote-api" || row.module === "self-contained"
      ? "masked: canned library hides mod.js"
      : "stub: canned library";
  }
  if (row.route === "module") {
    if (row.module === "no-handler") return "stub: mod.js has no handler";
    if (row.module === "import-outside") return "broken: mod.js imports a file the host does not install";
    return row.module === "local-backend" ? "gateway: needs a local backend" : "module answers directly";
  }
  return "manifest only";
}

export function census(root) {
  const rows = [];
  for (const path of manifests(root)) {
    const dir = dirname(path);
    const cart = JSON.parse(read(path));
    const mod = join(dir, "mod.js");
    const row = {
      name: cart.name,
      path: relative(root, dir),
      tools: (cart.tools ?? []).length,
      route: cart.ffi ? "library" : existsSync(mod) ? "module" : "none",
      library: classifyLibrary(dir),
      module: classifyModule(existsSync(mod) ? read(mod) : null),
      abi: files(join(dir, "abi"), ".idr").length,
      adapter: files(join(dir, "adapter"), "").filter((f) => /\.(zig|js|ex|exs|rs)$/.test(f)).length,
      tests: files(dir, "").filter((f) => /(^|\/)tests?\/|[._]test\./.test(f)).length,
    };
    row.verdict = verdict(row);
    rows.push(row);
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export function summary(rows) {
  const count = {};
  for (const r of rows) count[r.verdict] = (count[r.verdict] ?? 0) + 1;
  return Object.entries(count).sort((a, b) => b[1] - a[1]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: census.js <registry>/cartridges [--adoc]");
    process.exit(2);
  }
  const rows = census(root);
  if (process.argv.includes("--adoc")) {
    console.log("|===\n| Verdict | Count\n");
    for (const [v, n] of summary(rows)) console.log(`| ${v} | ${n}`);
    console.log(`| *all* | ${rows.length}\n|===\n`);
    console.log('[cols="3,1,1,2,2,1,1,1,4"]\n|===');
    console.log("| Cartridge | Tools | Host runs | Library | mod.js | ABI files | Adapter files | Test files | Verdict\n");
    for (const r of rows) {
      console.log(`| ${r.name} | ${r.tools} | ${r.route} | ${r.library} | ${r.module} | ${r.abi} | ${r.adapter} | ${r.tests} | ${r.verdict}`);
    }
    console.log("|===");
  } else {
    for (const r of rows) console.log(JSON.stringify(r));
    for (const [v, n] of summary(rows)) console.error(`${n}\t${v}`);
  }
}
