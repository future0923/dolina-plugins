"""Sign reviewed CI modules locally. Never run downloaded executables or scripts."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile
import zipfile
from catalog import PUBLIC_KEY, ROOT, inspect, receipt, target


def service_file(plugin, original, path):
    if plugin == "testlab" and path == "dist/mysql-driver.mjs":
        # Reproduce the bundle locally. Never evaluate files from the CI archive.
        return subprocess.check_output(["node", ROOT / "plugins/testlab/script/bundle-driver.mjs"])
    return (original / path).read_bytes()


def sign(archive, expected, key, out):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise ValueError("CI artifact hash mismatch")
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        if len(set(names)) != len(names) or sum(i.file_size for i in bundle.infolist()) > 1024**3:
            raise ValueError("Invalid bundle")
        report = json.loads(bundle.read("receipt.json"))
        sdk = report["sdk"]

        def checked(name):
            data = bundle.read(name)
            if hashlib.sha256(data).hexdigest() != report["files"][name]:
                raise ValueError("Build receipt mismatch for " + name)
            return data

        runtime = {"darwin":"libdolina_desktop_sdk.dylib","win32":"dolina_desktop_sdk.dll",
                   "linux":"libdolina_desktop_sdk.so"}[report["platform"]]
        library = checked(runtime)
        if hashlib.sha256(library).hexdigest() != sdk:
            raise ValueError("SDK mismatch")
        platform = target(library)
        out.mkdir(exist_ok=True, parents=True)
        for name in ("zentao", "testlab"):
            image = checked(name + ".module")
            if target(image) != platform:
                raise ValueError("Incorrect module architecture")
            original = ROOT / "plugins" / name / ("plugin" if name == "zentao" else "packages/plugin")
            doc = json.loads(checked(name + "/dolina-plugin.json"))
            source = json.loads((original/"dolina-plugin.json").read_bytes())
            if name == "testlab":
                writer = "bin/testlab-writer" + (".exe" if platform.startswith("windows-") else "")
                binaries = [writer, writer.replace("writer","capture")]
                for binary in binaries:
                    source["files"].extend([binary, binary + ".sha256"])
                source["executables"] = binaries
            if doc != source:
                raise ValueError("Manifest does not match local plugin source")
            files = {}
            paths = list(doc["files"])
            if doc["execution"] == "worker":
                paths.append(doc["main"])
            for path in paths:
                if any(part in ("", ".", "..") for part in path.split("/")) or "\\" in path:
                    raise ValueError("Unsafe archive path")
                body = checked(name + "/" + path)
                if name == "testlab" and path.removesuffix(".sha256") in binaries:
                    if path in binaries and target(body) != platform:
                        raise ValueError("Writer platform mismatch")
                    if path.endswith(".sha256") and body.decode().strip() != hashlib.sha256(files[path.removesuffix(".sha256")]).hexdigest():
                        raise ValueError("Invalid writer checksum")
                elif body != service_file(name, original, path):
                    raise ValueError("Unexpected service file " + path)
                files[path] = body
            # desktop.dylib is the stable wire name on all three platforms.
            files["native/desktop.dylib"] = image
            doc["files"].extend(["native/desktop.dylib","native/desktop.json"])
            files["dolina-plugin.json"] = (json.dumps(doc,ensure_ascii=False,indent=2)+"\n").encode()
            digest = receipt(files, sdk).hexdigest()
            signature = subprocess.check_output(["node","-e", """
                const crypto = require('node:crypto');
                const [file, pub, digest] = process.argv.slice(1);
                const key = crypto.createPrivateKey(require('node:fs').readFileSync(file));
                const check = crypto.createPublicKey(key).export({format:'der',type:'spki'});
                if (key.asymmetricKeyType !== 'ed25519' || check.subarray(-32).toString('hex') !== pub)
                    throw Error('Wrong publisher');
                process.stdout.write(crypto.sign(null, Buffer.from(digest,'hex'), key).toString('hex'));
            """,key,PUBLIC_KEY,digest],text=True)
            files["native/desktop.json"] = (json.dumps({"sdk":sdk,"signature":signature})+"\n").encode()
            data = io.BytesIO()
            with tarfile.open(mode="w",fileobj=data,format=tarfile.USTAR_FORMAT) as package:
                for path,body in sorted(files.items()):
                    member = tarfile.TarInfo(path)
                    member.size = len(body)
                    member.mode = 0o755 if path in doc.get("executables",[]) else 0o644
                    package.addfile(member,io.BytesIO(body))
            item = inspect(data.getvalue())
            dest = out / (name + "-" + platform + "-" + sdk[:12] + ".dolina")
            with dest.open('xb') as f:
                f.write(data.getvalue())
            print(dest.name, item["sha256"])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("archive", type=Path)
    cli.add_argument("--sha256", required=True, help="SHA-256 reported by GitHub Actions")
    cli.add_argument("--key", required=True, type=Path)
    cli.add_argument("--out", required=True, type=Path)
    args = cli.parse_args()
    sign(args.archive, args.sha256, args.key, args.out)
