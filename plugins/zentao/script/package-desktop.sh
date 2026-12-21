#!/usr/bin/env bash
# Publisher only. Do not run a build tool during installation.
set -euo pipefail
fail() { echo "$*" >&2; exit 2; }
[[ $# == 4 ]] || fail 'usage: script/package-desktop.sh SDK_DIR Dolina.app PUBLISHER_KEY.pem NEW_OUTPUT.dolina'
sdk=$1
client=$2
key=$3
out=$4
[[ "$(uname -s)" == Darwin ]] || fail 'Build with the matching macOS toolchain.'
[[ -f "$sdk/sdk.json" && -f "$sdk/module.mjs" && -f "$sdk/pack.mjs" ]] || fail 'Incomplete desktop SDK.'
[[ -x "$client/Contents/MacOS/dolina" && -f "$key" ]] || fail 'Provide the matching client and publisher key.'
[[ "$out" == *.dolina && ! -e "$out" && ! -L "$out" ]] || fail 'Choose a new .dolina file.'
[[ -z "${CARGO_BUILD_TARGET:-}" ]] || fail 'Use the native macOS toolchain.'

root="$(cd "$(dirname "$0")/.." && pwd -P)"
work="$(mktemp -d /private/tmp/zentao-publish.XXXXXXXX)"
trap 'rm -rf "$work"' EXIT
cache="${DOLINA_PLUGIN_BUILD_CACHE:-$work/cache}"
mkdir -p "$cache" "$(dirname "$out")"
cache="$(cd "$cache" && pwd -P)"
node "$sdk/module.mjs" --source "$root" --out "$work/desktop.dylib" --cache "$cache/modules" > "$work/build.json"
node "$sdk/pack.mjs" --client "$client" --key "$key" --service "$root/plugin" \
  --build "$work/build.json" --out "$out"
