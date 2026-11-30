#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
: "${BOJ_URL:=http://127.0.0.1:7700}"
export BOJ_URL BOJ_TRANSPORT=stdio

# Require a live backend and the canonical cartridge manifest. An offline
# menu entry or a JSON object containing an error cannot satisfy this check.
curl -fsS --max-time 10 "$BOJ_URL/cartridge/kategoria-mcp" |
    jq -e '.name == "kategoria-mcp" and any(.tools[]; .name == "kategoria_classify")' >/dev/null
call() {
    local input=$1
    {
        printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"kategoria-e2e","version":"1"}}}'
        printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
        jq -cn --arg input "$input" '{jsonrpc:"2.0",id:2,method:"tools/call",
          params:{name:"boj_cartridge_invoke",arguments:{name:"kategoria-mcp",
            params:{tool:"kategoria_classify",arguments:{input:$input}}}}}'
    } | timeout 20 deno run --allow-net --allow-env --allow-read "$root/mcp-bridge/main.js" |
        jq -es 'map(select(.id == 2)) | select(length == 1) | .[0] |
          select(.error == null and .result.isError != true) | .result.content[0].text | fromjson'
}
check_level() {
    local input=$1 level=$2 category=$3 result
    result=$(call "$input")
    jq -e --arg input "$input" --arg level "$level" --arg category "$category" \
        '.input == $input and .level == $level and .category == $category' <<< "$result" >/dev/null \
        || { echo "Unexpected classifier result: $result" >&2; return 1; }
    printf '%s -> %s (%s)\n' "$input" "$level" "$category"
}
check_level 'dependent types' C2 expert
check_level 'integer' A2 beginner
