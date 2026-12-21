"""Build the public catalog from signed native archives, or verify it in CI."""
import hashlib
import io
import json
from pathlib import Path
import re
import struct
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "registry.json"
PACKAGES = ROOT / "packages"
PUBLIC_KEY = "4616761ed7958bacae30d1a350b85d368b5395cac487043fd6e79c519bb20fbc"


def target(image):
    if image[:4] == bytes.fromhex("cffaedfe"):
        return {0x01000007: "macos-x86_64", 0x0100000c: "macos-aarch64"}[struct.unpack_from("<I", image, 4)[0]]
    if image.startswith(b"\x7fELF\x02\x01"):
        return {62: "linux-x86_64", 183: "linux-aarch64"}[struct.unpack_from("<H", image, 18)[0]]
    if image.startswith(b"MZ"):
        offset = struct.unpack_from("<I", image, 60)[0]
        if image[offset:offset+4] == b"PE\0\0":
            return {0x8664: "windows-x86_64", 0xaa64: "windows-aarch64"}[struct.unpack_from("<H", image, offset + 4)[0]]
    raise ValueError("Unsupported native format")


def identity(item):
    return item["id"], item["platform"], item["sdk"]


def receipt(files, sdk):
    digest = hashlib.sha256(b"dolina.desktop.v1\0" + bytes.fromhex(sdk))
    for name, body in sorted(files.items()):
        for value in (name.encode(), body):
            digest.update(struct.pack("<Q", len(value)))
            digest.update(value)
    return digest


def inspect(data):
    if len(data) > 100 * 1024 ** 2:
        raise ValueError("Archive exceeds 100 MiB")
    files = {}
    with tarfile.open(mode="r:", fileobj=io.BytesIO(data)) as archive:
        for member in archive:
            if (not member.isfile() or member.name in files or len(files) >= 127
                    or any(x in ("", ".", "..") for x in member.name.split("/"))):
                raise ValueError("Invalid archive member")
            files[member.name] = archive.extractfile(member).read()
    proof = json.loads(files.pop("native/desktop.json"))
    doc = json.loads(files["dolina-plugin.json"])
    expected = set(doc["files"]) | {"dolina-plugin.json"}
    if doc["execution"] == "worker":
        expected.add(doc["main"])
    if expected != set(files) | {"native/desktop.json"}:
        raise ValueError("Unexpected contents")
    platform = target(files["native/desktop.dylib"])
    for executable in doc.get("executables", []):
        if executable.startswith(("bin/testlab-writer","bin/testlab-capture")) and target(files[executable]) != platform:
            raise ValueError("Test Lab binary platform does not match the module")
    if not (re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,95}", doc["id"])
            and re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", doc["version"])
            and re.fullmatch("[0-9a-f]{64}", proof["sdk"])
            and re.fullmatch("[0-9a-f]{128}", proof["signature"])):
        raise ValueError("Invalid release metadata")
    digest = receipt(files, proof["sdk"])
    subprocess.run(["node", "-e", """
        const {verify, createPublicKey} = require("node:crypto");
        const [key, digest, signature] = process.argv.slice(1);
        const pub = createPublicKey({format:"der", type:"spki",
          key:Buffer.from("302a300506032b6570032100"+key,"hex")});
        if (!verify(null, Buffer.from(digest,"hex"), pub, Buffer.from(signature,"hex"))) {
          throw Error("Invalid publisher signature");
        }
    """, PUBLIC_KEY, digest.hexdigest(), proof["signature"]], check=True)
    return {**{k: doc[k] for k in ("id", "name", "version", "description")},
            "platform": platform, "sdk": proof["sdk"], "desktop": digest.hexdigest(),
            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def main(paths):
    current = json.loads(INDEX.read_text()) if INDEX.exists() else {"schema": 1, "plugins": []}
    entries = {identity(p): p for p in current["plugins"]}
    additions = {}
    for path in paths:
        data = Path(path).read_bytes()
        item = inspect(data)
        old = entries.get(identity(item))
        if old and old != item and list(map(int, old["version"].split("."))) >= list(map(int, item["version"].split("."))):
            raise ValueError("Bump version before publishing " + item["id"])
        entries[identity(item)] = item
        additions[item["sha256"]] = data
    result = {"schema": 1, "plugins": sorted(entries.values(), key=identity)}
    if not entries or (not paths and current != result):
        raise ValueError("Invalid catalog")
    for item in result["plugins"]:
        sha = item["sha256"]
        if not re.fullmatch("[0-9a-f]{64}", sha):
            raise ValueError("Invalid SHA-256")
        file = PACKAGES / (sha + ".dolina")
        if sha in additions:
            PACKAGES.mkdir(exist_ok=True)
            file.write_bytes(additions[sha])
        if inspect(file.read_bytes()) != item:
            raise ValueError("Metadata mismatch")
        print(sha)
    if paths:
        INDEX.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main(sys.argv[1:])
