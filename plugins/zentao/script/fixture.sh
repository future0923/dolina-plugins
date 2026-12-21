# Shared by check-sources.sh and check-worker.sh from the checkout root.
# Keep rustup's HOME for the offline cache. Limit credentials and curl to our fixture.
host="$(cd -P ../../../Dolina && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$host/target}"
export DOLINA_NO_KEYCHAIN=1 DOLINA_TASK_QA_PACKAGE="$PWD/tests/legacy-worker"
DOLINA_PLUGIN_NODE="$(command -v node)"
export DOLINA_PLUGIN_NODE
unset NODE_OPTIONS NODE_PATH HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
export NO_PROXY='*' no_proxy='*'
scratch="$(mktemp -d /private/tmp/dolina-task-qa.XXXXXXXX)"
export CURL_HOME="$scratch"
cleanup_fixture() {
  if [[ -n "${server:-}" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
server=''
trap cleanup_fixture EXIT

fixture_profile() {
  export DOLINA_DATA_DIR="$scratch/$1"
  mkdir -p "$DOLINA_DATA_DIR"
  touch "$DOLINA_DATA_DIR/isolated-test"
}
fixture_profile base

start_fixture() {
  node "$DOLINA_TASK_QA_PACKAGE/mock-server.mjs" 0 >"$scratch/port" &
  server=$!
  for ((i=0; i<100; i++)); do
    if [[ -s "$scratch/port" ]]; then
      read -r TASK_QA_PORT < "$scratch/port"
      [[ "$TASK_QA_PORT" =~ ^[0-9]+$ ]] && (( TASK_QA_PORT > 0 && TASK_QA_PORT < 65536 )) || return 1
      export TASK_QA_PORT
      return
    fi
    kill -0 "$server" || return 1
    sleep 0.05
  done
  echo 'Local mock server did not start' >&2
  return 1
}
