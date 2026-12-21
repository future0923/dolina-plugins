"""Run the macOS process compatibility checks offline with isolated profiles."""
import os
from contextlib import contextmanager
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[4] / "Dolina"


@contextmanager
def isolated_env(**extra):
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="pg-native-") as directory:
        profile = Path(directory).resolve()
        (profile / "isolated-test").touch()
        env = dict(os.environ, DOLINA_NO_KEYCHAIN="1", DOLINA_DATA_DIR=str(profile),
                   TESTLAB_DATA_DIR=str(profile / "testlab"))
        env.update(extra)
        yield env


def run(*args, **extra):
    with isolated_env(**extra) as env:
        result = subprocess.run(args, env=env, cwd=ROOT, text=True, stdout=subprocess.PIPE)
        print(result.stdout, end="", flush=True)
        result.check_returncode()
        return result.stdout


def test(name, **env):
    output = run("cargo", "test", "--locked", "--offline", "-p", "dolina",
                 "--lib", name, "--", "--ignored", **env)
    if "1 passed; 0 failed" not in output:
        raise RuntimeError(f"Expected a single successful test for {name}")


def main(package):
    run("node", "docs/fixtures/native-baseline/replay.mjs", package)
    test("installed_job_providers_recover_and_respect_scope", TESTLAB_QA_PACKAGE=str(package))


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.platform != "darwin":
        sys.exit("macOS: python3 script/test-plugin-compat.py PATH_TO_TRUSTED_TESTLAB_PACKAGE")
    main(Path(sys.argv[1]).resolve(strict=True))
