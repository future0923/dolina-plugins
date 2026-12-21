#!/usr/bin/env bash
# Publisher regression for the paired release. Keep the old end-user CLI,
# global package installations and user account data out of this test.
set -euo pipefail
if [[ "$(uname)" != Darwin || $# != 3 ]]; then
    echo 'usage: script/check-runtime-matrix.sh NODE_22_HOME NODE_24_HOME NODE_26_HOME' >&2
    exit 2
fi
here="$(cd -P "$(dirname "$0")/.." && pwd)"
lab="$(cd -P "$here/../testlab" && pwd)"
target="$(cd -P "${CARGO_TARGET_DIR:-$here/../../../Dolina/target}" && pwd)"
for tool in testlab-handoff testlab-writer testlab-capture; do
    [[ -x "$target/release/$tool" ]] || { echo "Missing publisher tool $tool" >&2; exit 2; }
done
scratch="$(mktemp -d /private/tmp/dolina-runtime-test.XXXXXXXX)"
trap 'rm -rf "$scratch"' EXIT
for major in 22 24 26; do
    bin="$(cd -P "$1/bin" && pwd)"
    shift
    home="$scratch/node-$major"
    mkdir -p "$home/profile"
    touch "$home/profile/isolated-test"
    run=(env -i PATH="$bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$home"
        CFFIXED_USER_HOME="$home" GIT_CONFIG_NOSYSTEM=1 npm_config_offline=true
        DOLINA_NO_KEYCHAIN=1 DOLINA_DATA_DIR="$home/profile" CARGO_TARGET_DIR="$target")
    version="$("${run[@]}" "$bin/node" --version)"
    [[ "$version" == "v$major."* ]] || { echo "Expected Node $major, got $version" >&2; exit 1; }
    check=("${run[@]}" "$bin/node" "$here/script/check-distribution.mjs" --runtime-only)
    if [[ "$major" == 22 ]]; then
        if "${check[@]}" > "$home/rejection" 2>&1; then
            echo "Unexpectedly accepted $version" >&2
            exit 1
        fi
        grep -Fq 'distribution requires a stable Node version >=24 <27' "$home/rejection"
        echo "$version excluded by the paired release"
        continue
    fi
    "${check[@]}"
    echo "Offline regression for $version"
    (cd "$here" && "${run[@]}" "$bin/node" --test tests/legacy-worker/worker.test.mjs)
    (
        cd "$lab"
        "${run[@]}" "$bin/node" script/stage-native.mjs "$home/service"
        "${run[@]}" TESTLAB_STAGED_PLUGIN="$home/service" TESTLAB_HANDOFF_BIN="$target/release/testlab-handoff" \
            "$bin/node" --test test/*.test.mjs
    )
done
