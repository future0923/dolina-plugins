#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")/.."
source script/fixture.sh

cargo test --locked --offline
cargo test --locked --offline --manifest-path ui/Cargo.toml
cargo build --locked --offline --manifest-path tests/host/Cargo.toml
start_fixture
fixture_profile transition
for phase in read legacy restore contract; do
  if [[ "$phase" == contract ]]; then fixture_profile contract; fi
  "$CARGO_TARGET_DIR/debug/task-contract" "$phase" "$TASK_QA_PORT"
done
fixture_profile no-node
PATH=/usr/bin:/bin DOLINA_PLUGIN_NODE="$scratch/missing-node" \
  "$CARGO_TARGET_DIR/debug/task-contract" no-node "$TASK_QA_PORT"
