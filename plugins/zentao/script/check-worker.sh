#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")/.."
source script/fixture.sh

node --test tests/legacy-worker/worker.test.mjs
cargo build --locked --offline --manifest-path "$host/Cargo.toml" -p dolina --bin dolina
"$CARGO_TARGET_DIR/debug/dolina" --plugin-worker-dev validate "$DOLINA_TASK_QA_PACKAGE"

host_check() {
  local name="$1"
  cargo test --locked --offline --manifest-path "$host/Cargo.toml" -p dolina --lib \
    "$name" -- --ignored --exact | tee "$scratch/result"
  # A renamed or feature-gated host check must not silently become "0 passed".
  grep -Fq 'test result: ok. 1 passed' "$scratch/result"
}

start_fixture
fixture_profile lifecycle
host_check task_sources::task_session_lifecycle_with_mock_service

# This test starts its own local server with a delayed acknowledgement.
fixture_profile writeback
unset TASK_QA_PORT
host_check task_sources::writeback::tests::writeback_confirm_once_and_lose_receipt
