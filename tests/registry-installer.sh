#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
manifest="${1:?pass a valid kategoria-mcp manifest}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
registry="$work/source"
cache="$work/installed/cartridges"
git init -q -b main "$registry"
mkdir -p "$registry"/{cartridges/kategoria-mcp,tools/validate-cartridges,schemas}
cp "$manifest" "$registry/cartridges/kategoria-mcp/cartridge.json"
mkdir -p "$registry/cartridges/templates/example"
printf '{}\n' > "$registry/cartridges/templates/example/cartridge.json"

# These inert files are deliberately unreadable as JavaScript, Bun package
# inputs or a schema. A valid data-only installation must still succeed.
for path in tools/validate-cartridges/main.js bun.lock package.json schemas/cartridge-v1.json; do
    printf 'registry fixture contains data only\n' > "$registry/$path"
done
commit_fixture() {
    git -C "$registry" add .
    git -C "$registry" -c user.name=fixture -c user.email=fixture@example.invalid \
        -c commit.gpgsign=false commit -qm fixture
}
install_fixture() {
    BOJ_CARTRIDGES_REPO="file://$registry" BOJ_CARTRIDGES_REF=main \
        bash "$root/scripts/fetch-cartridges.sh" "$cache"
}
commit_fixture
install_fixture
cmp "$manifest" "$cache/kategoria-mcp/cartridge.json"
test ! -e "$cache/example"
cmp "$root/scripts/registry-validator/schemas/cartridge-v1.json" "$work/installed/schemas/cartridge-v1.json"

printf '{}\n' > "$registry/cartridges/kategoria-mcp/cartridge.json"
commit_fixture
if install_fixture >"$work/rejection.log" 2>&1; then
    echo 'error: installer accepted a manifest with missing required fields' >&2
    exit 1
fi
grep -F '1 manifests checked; 1 invalid' "$work/rejection.log"
cmp "$manifest" "$cache/kategoria-mcp/cartridge.json"
echo 'Host validator accepted valid registry data and preserved the cache after rejecting invalid data.'
