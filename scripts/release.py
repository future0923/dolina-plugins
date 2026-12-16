"""One release per plugin version. Verify assets without replacing existing bytes."""
from collections import defaultdict
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile

from catalog import INDEX, PACKAGES


def gh(*args):
    return subprocess.check_output(['gh', *args], text=True)


def grouped(index):
    groups = defaultdict(dict)
    for item in index['plugins']:
        tag = f"{item['id']}-v{item['version']}"
        asset = f"{tag}-{item['platform']}-{item['sdk'][:12]}.dolina"
        if asset in groups[tag]:
            raise ValueError('Ambiguous SDK suffix: ' + asset)
        groups[tag][asset] = item
    return groups


def publish(tag, entries, known):
    first = next(iter(entries.values()))
    title = f"{first['name']} v{first['version']}"
    notes = (first['description'] + '\n\n在 Dolina 的「设置 → 插件 → 市场 → Dolina 官方」安装，'
             '客户端会自动匹配系统、架构和 SDK。手动下载时，文件名最后 12 位是 SDK 摘要前缀。')
    if tag not in known:
        gh('release', 'create', tag, '--draft', '--target', os.environ['GITHUB_SHA'],
           '--title', title, '--notes', notes)
    current = json.loads(gh('release','view',tag,'--json','assets,isDraft'))
    present = {a['name'] for a in current['assets']}
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        downloads = work / 'download'
        downloads.mkdir()
        for name, item in entries.items():
            source = PACKAGES / (item['sha256'] + '.dolina')
            if name not in present:
                shutil.copyfile(source, work/name)
                gh('release', 'upload', tag, str(work/name))
            gh('release', 'download', tag, '--pattern', name, '--dir', str(downloads))
            if (downloads/name).read_bytes() != source.read_bytes():
                raise ValueError('Published asset differs from signed package: ' + name)
            print('Verified', name)
    if current['isDraft']:
        gh('release', 'edit', tag, '--draft=false')


if __name__ == '__main__':
    known = {r['tagName'] for r in json.loads(gh('release','list','--limit','1000','--json','tagName'))}
    for tag, entries in grouped(json.loads(INDEX.read_bytes())).items():
        publish(tag, entries, known)
