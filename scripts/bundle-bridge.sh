#!/usr/bin/env bash
#
# Put the work-reporting plugins for official Claude Code and Codex
# (getkimchi/kimchi-bridge) into dist/share/kimchi/bridge, where
# install.sh and the updater install them from. The package is the same
# on every platform: its code runs on this binary's runtime.
#
# Usage: scripts/bundle-bridge.sh

set -euo pipefail

VERSION=v0.1.0-rc.43
# Every new bridge pin needs a new VERSION and VERSION_COMMIT. Append its pair to VERSION_HISTORY
# without rewriting old entries so existing installations continue to refresh.
VERSION_COMMIT=09db1d2cf347a10d2d0c7b370db783659a0ae752
# VERSION_HISTORY=v0.1.0-rc.31 74896af8fcc01ffe0d0a94de97468634a510eea0
# VERSION_HISTORY=v0.1.0-rc.32 2cee6ecfbf95747760b0369598546b12dc9d7fb5
# VERSION_HISTORY=v0.1.0-rc.33 a79bba940d1281879acd6830b3255a01954c94e3
# VERSION_HISTORY=v0.1.0-rc.34 31c6efc792cbcf7eead9155aa6430a07146c7308
# VERSION_HISTORY=v0.1.0-rc.35 6694589e8269ca0baacefc5eedc858abf7157804
# VERSION_HISTORY=v0.1.0-rc.36 ad9cee045501a6e937dd0bcfe0bfaf4091ed26e0
# VERSION_HISTORY=v0.1.0-rc.38 34abe36a73a66432b4d55274bbb27f600c240c8a
# VERSION_HISTORY=v0.1.0-rc.39 09f8274ebf89ce9d68cad6d2b30caa30e73323ab
# VERSION_HISTORY=v0.1.0-rc.40 6efe3514f71412bed3bc30c205cc7f9134ee173f
# VERSION_HISTORY=v0.1.0-rc.41 b78e4569572b05a569107b039b5ad8afea4be7ac
# VERSION_HISTORY=v0.1.0-rc.42 318aa4c9bb828fe435169c959d31468229baa315
# VERSION_HISTORY=v0.1.0-rc.43 09db1d2cf347a10d2d0c7b370db783659a0ae752
ASSET=kimchi-bridge.tar.gz

node scripts/check-bridge-pin.js

TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT

BRIDGE_COMMIT="$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const spec = JSON.parse(readFileSync("package.json", "utf8")).dependencies["@getkimchi/kimchi-bridge"];
  const match = spec.match(/^github:getkimchi\/kimchi-bridge#([0-9a-f]{40})$/);
  if (!match) throw new Error("Bridge dependency is not pinned to getkimchi/kimchi-bridge at a full commit");
  console.log(match[1]);
')"
[ "$BRIDGE_COMMIT" = "$VERSION_COMMIT" ] || {
  echo "$VERSION labels bridge commit $VERSION_COMMIT, but package.json pins $BRIDGE_COMMIT: set a new VERSION and VERSION_COMMIT in $0." >&2
  exit 1
}
BRIDGE_DIR="$(cd node_modules/@getkimchi/kimchi-bridge && pwd -P)"
KIMCHI_BRIDGE_COMMIT="$BRIDGE_COMMIT" bun "$BRIDGE_DIR/scripts/package.ts" "$VERSION" "$TEMP_DIR"
[ -s "$TEMP_DIR/SHA256SUMS" ] || {
  echo "$BRIDGE_DIR/scripts/package.ts did not produce SHA256SUMS." >&2
  exit 1
}
SHA256="$(cut -d' ' -f1 "$TEMP_DIR/SHA256SUMS")"
echo "$SHA256  $TEMP_DIR/$ASSET" | shasum -a 256 -c -
rm -rf dist/share/kimchi/bridge
mkdir -p dist/share/kimchi/bridge
tar -xzf "$TEMP_DIR/$ASSET" -C dist/share/kimchi/bridge
[ "$(cat dist/share/kimchi/bridge/VERSION)" = "$VERSION" ]
[ "$(cat dist/share/kimchi/bridge/lib/worker.build)" = "$BRIDGE_COMMIT" ]
