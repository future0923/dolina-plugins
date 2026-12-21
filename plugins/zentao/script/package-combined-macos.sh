#!/usr/bin/env bash
# Publisher only. Users receive the disk image and never invoke Cargo or npm.
set -euo pipefail
[[ "$(uname)" == Darwin && $# == 1 && -n "${DOLINA_PACKAGE_NODE_HOME:-}" ]] || {
  echo 'usage: DOLINA_PACKAGE_NODE_HOME=/path/to/official-node script/package-combined-macos.sh NEW_OUTPUT_DIRECTORY' >&2
  exit 2
}
here="$(cd "$(dirname "$0")/.." && pwd -P)"
host="$(cd "$here/../../../Dolina" && pwd -P)"
lab="$(cd "$here/../testlab" && pwd -P)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$host/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd -P)"
export DOLINA_PACKAGE_NODE_HOME="$(cd "$DOLINA_PACKAGE_NODE_HOME" && pwd -P)"
node="$DOLINA_PACKAGE_NODE_HOME/bin/node"
env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin "$node" "$here/script/check-distribution.mjs" --runtime-only
mkdir "$1"
output="$(cd "$1" && pwd -P)"
scratch="$(mktemp -d /private/tmp/pg-package.XXXXXXXX)"
trap 'rm -rf "$scratch"' EXIT
export DOLINA_DATA_DIR="$scratch/data" DOLINA_NO_KEYCHAIN=1
mkdir -p "$scratch/data" "$scratch/disk" "$scratch/packages"
touch "$scratch/data/isolated-test"
cargo build --locked --offline --release --manifest-path "$here/tests/combined/Cargo.toml"
CARGO_NET_OFFLINE=true "$node" "$lab/script/build-native.mjs"
bin="$CARGO_TARGET_DIR/release/dolina-combined-desktop"
"$node" "$lab/script/stage-native.mjs" "$scratch/service"
for name in zentao testlab; do
    if [[ "$name" == zentao ]]; then src="$here/plugin"; else src="$scratch/service"; fi
    "$bin" --plugin-worker-dev pack "$src" "$output/$name.tar" > "$scratch/$name.json"
    mkdir "$scratch/packages/$name"
    tar -xf "$output/$name.tar" -C "$scratch/packages/$name"
    "$bin" --plugin-worker-dev validate "$scratch/packages/$name" >/dev/null
done
app="$scratch/disk/Dolina.app"
export DOLINA_PACKAGED_PLUGINS="$scratch/packages"
"$host/script/package-macos.sh" "$bin" "$app"
for name in zentao testlab; do
    diff -qr "$scratch/packages/$name" "$app/Contents/Resources/plugins/$name"
    "$app/Contents/MacOS/dolina" --plugin-worker-dev validate "$app/Contents/Resources/plugins/$name" >/dev/null
done
test -x "$app/Contents/Resources/plugins/testlab/bin/testlab-writer"
env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$scratch" \
  "$app/Contents/Resources/runtime/bin/node" "$here/script/check-distribution.mjs" "$app"
ln -s /Applications "$scratch/disk/Applications"
hdiutil create -quiet -volname Dolina -srcfolder "$scratch/disk" -format UDZO -fs HFS+ "$output/Dolina.dmg"
hdiutil verify -quiet "$output/Dolina.dmg"
(cd "$output" && shasum -a 256 Dolina.dmg testlab.tar zentao.tar > SHA256SUMS)
