#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
# Copyright (c) 2026 Jonathan D.A. Jewell (hyperpolymath) <j.d.a.jewell@open.ac.uk>
#
# Drives the built library through boj-invoke, the program the host uses.
#   BOJ_INVOKE_CLI   path of boj-invoke (required)
#   REAL_PLASMA_BIN  path of a real plasma (optional; its checks are skipped, and
#                    the last line says so, when it is unset)
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
cli=${BOJ_INVOKE_CLI:?set BOJ_INVOKE_CLI to the boj-invoke binary}
so="$here/ffi/zig-out/lib/libestate_tools_mcp.so"
test -f "$so" || { echo "build it first: cd ffi && zig build" >&2; exit 1; }
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/root/repo" "$work/rootless" "$work/bin"
echo '{}' >"$work/root/har.json"
ln -s "$work/rootless" "$work/root/escape"
# A stand-in that records its arguments: it proves what would be run, not har.
printf '#!/bin/sh\nprintf "%%s\\n" "$@" >"%s/args"\nenv >"%s/env"\necho routed\n' "$work" "$work" >"$work/bin/har"
chmod +x "$work/bin/har"

unset ESTATE_TOOLS_ALLOW ESTATE_TOOLS_ROOT PLASMA_BIN HAR_BIN
base=(PATH="$work/bin:/usr/bin:/bin" SECRET_TOKEN=leak)
open=("${base[@]}" ESTATE_TOOLS_ALLOW=plasma,har ESTATE_TOOLS_ROOT="$work/root")
count=0
expect() { # name wanted env... -- tool args
    local name=$1 want=$2 got envs=()
    shift 2
    while [ "$1" != -- ]; do envs+=("$1"); shift; done
    got=$(env "${envs[@]}" "$cli" "$so" invoke "$2" "$3" 2>&1 || true)
    case $got in
        *"$want"*) count=$((count + 1)) ;;
        *) echo "FAIL $name: wanted $want, got $got" >&2; exit 1 ;;
    esac
}
route="{\"config\":\"$work/root/har.json\",\"category\":\"filesystem\",\"tags\":[\"a; touch $work/pwned\"]}"

expect 'deny by default' '"error":"not_allowed"' "${base[@]}" -- har_route "$route"
test ! -e "$work/args"
expect 'root is required' '"error":"no_root"' "${base[@]}" ESTATE_TOOLS_ALLOW=har -- har_route "$route"
expect 'path outside' '"error":"outside_root"' "${open[@]}" -- plasma_check "{\"path\":\"$work/rootless\"}"
expect 'link out of the root' '"error":"outside_root"' "${open[@]}" -- plasma_check "{\"path\":\"$work/root/escape\"}"
expect 'dot-dot out of the root' '"error":"outside_root"' "${open[@]}" -- plasma_check "{\"path\":\"$work/root/../rootless\"}"
expect 'absent program' '"error":"absent"' "${open[@]}" PLASMA_BIN="$work/none" -- plasma_check "{\"path\":\"$work/root/repo\"}"
expect 'config is required' '"error":"bad_arguments"' "${open[@]}" -- har_route '{"category":"web"}'
expect 'an option is not a value' '"error":"bad_arguments"' "${open[@]}" -- har_route "{\"config\":\"$work/root/har.json\",\"category\":\"--help\"}"
test ! -e "$work/args"
expect 'har runs' '"output":"routed\n"' "${open[@]}" -- har_route "$route"
diff <(printf '%s\n' --config "$work/root/har.json" route filesystem --tag "a; touch $work/pwned") "$work/args"
test ! -e "$work/pwned"
if grep -q SECRET_TOKEN "$work/env"; then echo 'FAIL: the child saw a secret' >&2; exit 1; fi
expect 'status hides paths of tools not allowed' '"tool":"har","allowed":false,"installed":true,"path":null' "${base[@]}" -- estate_tools_status '{}'

if [ -n "${REAL_PLASMA_BIN:-}" ]; then
    expect 'plasma finds violations' '"passed":false' "${open[@]}" PLASMA_BIN="$REAL_PLASMA_BIN" -- plasma_check "{\"path\":\"$work/root/repo\"}"
    for i in $(seq 1 600); do echo 'fn f() {}' >"$work/root/repo/file_with_a_long_name_$i.rs"; done
    got=$(env "${open[@]}" PLASMA_BIN="$REAL_PLASMA_BIN" "$cli" "$so" invoke plasma_check "{\"path\":\"$work/root/repo\"}")
    total=$(sed -E 's/.*"findings_total":([0-9]+).*/\1/' <<<"$got")
    shown=$(sed -E 's/.*"findings_shown":([0-9]+).*/\1/' <<<"$got")
    if [ "$shown" -ge "$total" ] || [ "$total" -lt 600 ]; then echo "FAIL long report: $shown of $total" >&2; exit 1; fi
    count=$((count + 1))
    printf 'not a policy' >"$work/root/bad.toml"
    expect 'a failure to check is not a pass' '"error":"plasma_failed"' "${open[@]}" PLASMA_BIN="$REAL_PLASMA_BIN" -- plasma_check "{\"path\":\"$work/root/repo\",\"policy\":\"$work/root/bad.toml\"}"
    echo "$count checks passed, real plasma included"
else
    echo "$count checks passed; real plasma NOT RUN (REAL_PLASMA_BIN unset)"
fi
