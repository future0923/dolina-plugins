// The two redistributable binaries must build without a source checkout of Dolina.
// Both CI and SDK packaging use the same locked workspace, outside the source tree.
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(process.env.CARGO_TARGET_DIR || join(root, 'target'));
const work = mkdtempSync(join(tmpdir(), 'testlab-native-'));
try {
  cpSync(join(root, 'script/native/Cargo.toml.in'), join(work, 'Cargo.toml'));
  cpSync(join(root, 'script/native/Cargo.lock'), join(work, 'Cargo.lock'));
  for (const path of [
    'crates/testlab-capture/Cargo.toml', 'crates/testlab-capture/src',
    'crates/testlab-storage/Cargo.toml', 'crates/testlab-storage/src',
    'crates/testlab-plugin/src/bin/testlab-writer.rs', 'packages/plugin/dist/writes.json',
  ]) {
    cpSync(join(root, path), join(work, path), {recursive:true});
  }
  execFileSync('cargo', ['build', '--release', '--locked', '--target-dir', target,
    '-p', 'testlab-writer', '--bin', 'testlab-writer', '-p', 'testlab-capture', '--bin', 'testlab-capture'],
    {cwd:work, stdio:'inherit'});
} finally {
  rmSync(work, {recursive:true, force:true});
}
