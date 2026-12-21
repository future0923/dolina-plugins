#!/usr/bin/env bash
# Offline regression for the independently composed Test Lab desktop.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch="$(mktemp -d "${TMPDIR:-/tmp}/testlab-desktop.XXXXXXXX")"
trap 'rm -rf "$scratch"' EXIT
export DOLINA_DATA_DIR="$scratch/profile" DOLINA_NO_KEYCHAIN=1
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
mkdir -p "$DOLINA_DATA_DIR"
node --input-type=module -e 'if (!/^(24|25|26)\.\d+\.\d+$/.test(process.versions.node)) throw Error("Test Lab requires Node >=24 <27"); import.meta.resolve("@playwright/test");'
cargo clippy --locked --offline --workspace --all-targets --features testlab-ui/ui-test -- -D warnings
cargo test --locked --offline --workspace --features testlab-ui/ui-test
cargo test --locked --offline --manifest-path tests/native-host/Cargo.toml
cargo test --locked --offline --manifest-path tests/native-host/Cargo.toml --test playwright -- --ignored
cargo build --locked --offline -p testlab-plugin --bin testlab-writer -p testlab-storage --bin testlab-handoff
bins="$(cd "$CARGO_TARGET_DIR/debug" && pwd -P)"
cargo build --locked --offline --release -p testlab-capture
node script/stage-native.mjs "$scratch/service" debug
env -i PATH="$PATH" HOME="$scratch" TMPDIR="$scratch" GIT_CONFIG_NOSYSTEM=1 npm_config_offline=true \
  TESTLAB_STAGED_PLUGIN="$scratch/service" TESTLAB_HANDOFF_BIN="$bins/testlab-handoff" npm test
cargo build --locked --offline --manifest-path desktop/Cargo.toml
