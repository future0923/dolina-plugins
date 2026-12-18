"""Validate signed packages with their actual build's client, without the signing key."""
from pathlib import Path
import hashlib
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from catalog import inspect, PACKAGES, ROOT


def check(build, archive, work):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != build['digest']:
        raise ValueError('Wrong client artifact')
    suffix = '.exe' if os.name == 'nt' else ''
    host, probe = work/('dolina'+suffix), work/('probe'+suffix)
    with zipfile.ZipFile(archive) as bundle:
        receipt = json.loads(bundle.read('receipt.json'))
        if receipt['platform'] != sys.platform:
            raise ValueError('Wrong platform')
        for name, sha in receipt['files'].items():
            if not re.fullmatch(r'[A-Za-z0-9_.-]+', name) or name.endswith('.module'):
                continue
            data = bundle.read(name)
            if hashlib.sha256(data).hexdigest() != sha:
                raise ValueError('Damaged client')
            with (work/name).open('xb') as f:
                f.write(data)
            (work/name).chmod(0o755)
    env = dict(os.environ, DOLINA_DATA_DIR=str(work/'data'), DOLINA_NO_KEYCHAIN='1')
    env.pop('GH_TOKEN', None)
    if sys.platform == 'linux':
        env['LD_LIBRARY_PATH'] = str(work)
    (work/'data').mkdir()
    def run(*args, ok=True):
        proc = subprocess.run(args, env=env, cwd=work, capture_output=True, timeout=90)
        message = proc.stderr.decode('utf-8', 'replace')
        if ok and proc.returncode:
            raise RuntimeError(f'{args[0]} exited with {proc.returncode}: {message}')
        if not ok and proc.returncode != 1:
            raise RuntimeError('Expected a controlled rejection, got ' + str(proc.returncode))
        return proc.stdout if ok else message

    images = {}
    for sha in build['packages']:
        if not re.fullmatch('[a-f0-9]{64}', sha):
            raise ValueError('Malformed package digest')
        package = PACKAGES/(sha+'.dolina')
        item = inspect(package.read_bytes())
        if item['sha256'] != sha or item['sdk'] != receipt['sdk']:
            raise ValueError('Signature, package or SDK mismatch')
        folder = work/item['id']
        with tarfile.open(package, 'r:') as tar:
            for member in tar:
                dest = folder/member.name
                if not dest.resolve().is_relative_to(folder):
                    raise ValueError('Invalid package path')
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open('xb') as f:
                    f.write(tar.extractfile(member).read())
                if member.mode & 0o100:
                    dest.chmod(0o755)
        report = json.loads(run(host, '--plugin-worker-dev', 'validate', folder))
        if not report['valid'] or report['manifest']['id'] != item['id']:
            raise ValueError('Client manifest mismatch')
        rejection = run(host, '--install-plugin', work/'data', package, ok=False)
        if '确认可信 Worker 的权限' not in rejection and '确认原生扩展权限' not in rejection:
            raise ValueError('Unexpected installation result: '+rejection)
        images[item['id']] = folder/'native/desktop.dylib'
        print(item['id'], item['platform'], 'signature and permission checks passed')
    run(probe, images['example.zentao'], images['testlab.mobile'])
    zen = work/'example.zentao'
    with (zen/'dolina-plugin.json').open('ab') as f:
        f.write(b' ')
    if '签名' not in run(host, '--plugin-worker-dev', 'validate', zen, ok=False):
        raise ValueError('Unexpected tamper rejection')
    print('Both native modules loaded and a tampered plugin was rejected')


if __name__ == '__main__':
    builds = json.loads((ROOT/'.github/native-checks.json').read_text())
    build = next(b for b in builds if b['runner'] == sys.argv[1])
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        archive = work/'build.zip'
        with archive.open('xb') as file:
            subprocess.run(['gh','api',f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/artifacts/{int(build['artifact'])}/zip"],
                           stdout=file, check=True)
        check(build, archive, work)
