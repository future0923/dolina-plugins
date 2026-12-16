"""Intel macOS only. Build FastEmbed with the API of Microsoft's x64 runtime."""
import ctypes
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

ORT = 'onnxruntime-osx-x86_64-1.23.2'
LIB = 'libonnxruntime.1.23.2.dylib'
CRATE = 'fastembed-7.8.0'


def fetch(path, url, digest):
    subprocess.run(['curl', '-fsSL', '--retry', '3', '--proto', '=https',
                    '--proto-redir', '=https', '-o', path, url], check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError('Unexpected SHA-256 for ' + path.name)


def prepare(client, target, out):
    work = target / 'intel-client'
    work.mkdir(parents=True, exist_ok=True)
    fetch(work/'ort.tgz', f'https://github.com/microsoft/onnxruntime/releases/download/v1.23.2/{ORT}.tgz',
          'd10359e16347b57d9959f7e80a225a5b4a66ed7d7e007274a15cae86836485a6')
    with tarfile.open(work/'ort.tgz') as tar:
        for name, dest in [('lib/'+LIB, LIB), ('LICENSE','onnxruntime-LICENSE'),
                           ('ThirdPartyNotices.txt','onnxruntime-ThirdPartyNotices.txt')]:
            (out/dest).write_bytes(tar.extractfile('./'+ORT+'/'+name).read())
    shutil.copyfile(out/LIB, work/'libonnxruntime.dylib')
    os.environ.update(ORT_LIB_PATH=str(work), ORT_PREFER_DYNAMIC_LINK='1')

    # Keep the locked crate and source intact. Change only the ort feature
    # requested by this isolated client build. ort-sys exposes cumulative APIs.
    fetch(work/'embed.tgz', f'https://static.crates.io/crates/fastembed/{CRATE}.crate',
          'eb32b4b0b8ff326c8737805388b51cb326c698979ba1acb32412bdd3c52a274a')
    with tarfile.open(work/'embed.tgz') as tar:
        for item in tar:
            path = Path(item.name)
            if not item.isfile() or path.parts[0] != CRATE or '..' in path.parts:
                raise ValueError('Unexpected FastEmbed source archive')
            (work/path).parent.mkdir(parents=True, exist_ok=True)
            (work/path).write_bytes(tar.extractfile(item).read())
    manifest = work/CRATE/'Cargo.toml'
    data = manifest.read_text()
    if data.count('"api-24"') != 1:
        raise ValueError('Recheck FastEmbed API selection')
    manifest.write_text(data.replace('"api-24"', '"api-23"'))
    shutil.copytree(client/'src', work/'src', dirs_exist_ok=True)
    (work/'Cargo.toml').write_text((client/'Cargo.toml').read_text() +
        '\n[patch.crates-io]\nfastembed = { path = "'+CRATE+'" }\n')
    return work


def verify(out):
    runtime = ctypes.CDLL(str(out/LIB))
    class ApiBase(ctypes.Structure):
        _fields_ = [('get_api', ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_uint32))]
    runtime.OrtGetApiBase.restype = ctypes.POINTER(ApiBase)
    if not runtime.OrtGetApiBase().contents.get_api(23):
        raise RuntimeError('Missing Intel ONNX Runtime API 23')
