import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Dolina installs into immutable release directories. A development update
// can keep the same manifest version, so compare the actual installation.
export const installation = createHash('sha256').update(realpathSync(new URL('../',import.meta.url))).digest('hex');

// Do not share project databases, team grants or a live socket across host
// profiles. Explicit Test Lab roots remain authoritative for existing installs.
function storageRoot() {
  if (process.env.TESTLAB_DATA_DIR) return process.env.TESTLAB_DATA_DIR;
  const profile = process.env.DOLINA_DATA_DIR;
  return join(profile || join(homedir(), 'Library', 'Application Support', 'Dolina'), 'testlab');
}

export function location(project = process.cwd(), data = storageRoot()) {
  const canonical = realpathSync(project);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const root = resolve(data);
  const dir = join(root, hash(canonical));
  return { project: canonical, dir, shared: join(root, 'team-services'), key: hash(dir) };
}
export function endpoint(project, data) {
  const paths = location(project, data);
  // Darwin limits Unix socket paths to 104 bytes, even under long application data roots.
  const directory = '/tmp/dolina-testlab-' + process.getuid();
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Test Lab 通信目录权限无效');
  return {...paths, socketPath: join(directory, paths.key.slice(0, 32) + '.sock')};
}
