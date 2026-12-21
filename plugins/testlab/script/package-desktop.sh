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
work="$(mktemp -d /private/tmp/testlab-publish.XXXXXXXX)"
trap 'rm -rf "$work"' EXIT
cache="${DOLINA_PLUGIN_BUILD_CACHE:-$work/cache}"
mkdir -p "$cache" "$(dirname "$out")"
cache="$(cd "$cache" && pwd -P)"

export CARGO_TARGET_DIR="$cache/writer"
node "$root/script/build-native.mjs"
proxy="$CARGO_TARGET_DIR/release/testlab-capture"
writer="$CARGO_TARGET_DIR/release/testlab-writer"
if [[ -n "${DOLINA_CODESIGN_IDENTITY:-}" && "$DOLINA_CODESIGN_IDENTITY" != "-" ]]; then
  codesign --force --sign "$DOLINA_CODESIGN_IDENTITY" --timestamp --options runtime "$writer" "$proxy"
fi
codesign --verify --strict "$writer" "$proxy"
node "$root/script/stage-native.mjs" "$work/service" >&2
cmp "$root/packages/plugin/dist/writes.json" "$work/service/dist/writes.json"
node "$sdk/module.mjs" --source "$root" --out "$work/desktop.dylib" --cache "$cache/modules" > "$work/build.json"
node "$sdk/pack.mjs" --client "$client" --key "$key" --service "$work/service" \
  --build "$work/build.json" --out "$out"
