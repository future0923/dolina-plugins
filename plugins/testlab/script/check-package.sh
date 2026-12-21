#!/usr/bin/env bash
# Build a local native service package and exercise the extracted artifact.
set -euo pipefail
cd "$(dirname "$0")/.."
host="$(cd ../../../Dolina && pwd -P)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_TARGET_DIR="$(cd "$CARGO_TARGET_DIR" && pwd -P)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/testlab-package.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
scratch="$(cd "$scratch" && pwd -P)"
export DOLINA_DATA_DIR="$scratch/profile" DOLINA_NO_KEYCHAIN=1
mkdir -p "$DOLINA_DATA_DIR" "$scratch/unpacked"
export DOLINA_BIN="$CARGO_TARGET_DIR/debug/dolina"
cargo build --locked --offline --manifest-path "$host/Cargo.toml" -p dolina --bin dolina
cargo build --locked --offline --release -p testlab-plugin --bin testlab-writer -p testlab-storage --bin testlab-handoff
cargo build --locked --offline --release -p testlab-capture
node script/stage-native.mjs "$scratch/service"
node "$host/script/dolina-plugin.mjs" pack "$scratch/service" "$scratch/service.tar"
tar -xf "$scratch/service.tar" -C "$scratch/unpacked"
test -x "$scratch/unpacked/bin/testlab-capture"
test ! -x "$scratch/unpacked/bin/testlab-capture.sha256"
cmp "$scratch/unpacked/bin/testlab-capture" "$CARGO_TARGET_DIR/release/testlab-capture"
test -x "$scratch/unpacked/bin/testlab-writer"
test ! -x "$scratch/unpacked/bin/testlab-writer.sha256"
cmp "$scratch/unpacked/bin/testlab-writer" "$CARGO_TARGET_DIR/release/testlab-writer"
node "$host/script/dolina-plugin.mjs" validate "$scratch/unpacked"
env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" GIT_CONFIG_NOSYSTEM=1 npm_config_offline=true \
  TESTLAB_STAGED_PLUGIN="$scratch/unpacked" TESTLAB_HANDOFF_BIN="$CARGO_TARGET_DIR/release/testlab-handoff" \
  node --test --test-name-pattern='a scheduled API run' test/run.test.mjs
# The example suite supplies its own Playwright dependency. Exercise the
# actual installed provider and its project-scoped job recovery as well.
if [[ "$(uname -s)" == Darwin ]]; then
  TESTLAB_QA_NODE_MODULES="$PWD/node_modules" python3 script/test-plugin-compat.py "$scratch/unpacked"
fi
