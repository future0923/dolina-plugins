// Produce a new, reviewable test suite. Nothing here loads project code or installs dependencies.
import {readdirSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {materializeSuite, readSuite, suiteDigest} from '../packages/plugin/dist/team-files.mjs';

const current = fileURLToPath(new URL('../packages/plugin/templates/project/', import.meta.url));
const kitFiles = suite => new Map(suite.files.filter(f => f.path.startsWith('kit/')).map(f => [f.path, f.content]));

function snapshot(root) {
  const suite = readSuite(root, {complete:true});
  const files = kitFiles(suite);
  if (!files.has('kit/index.ts') || !files.has('kit/package.json')) throw Error('KIT_INCOMPLETE');
  // readSuite intentionally ignores generated directories. Never silently drop
  // local extensions installed under one of those names inside the kit.
  function verify(dir) {
    for (const item of readdirSync(join(root, dir), {withFileTypes:true})) {
      const path = dir + '/' + item.name;
      if (item.isDirectory() && [...files.keys()].some(key => key.startsWith(path + '/'))) verify(path);
      else if (!item.isFile() || !files.has(path)) throw Error('KIT_UNTRACKED');
    }
  }
  verify('kit');
  return {suite, files};
}

export function stageKitUpgrade(project, original, output, target = current) {
  const parent = realpathSync.native(dirname(resolve(output)));
  for (const input of [project, original, target]) {
    const path = relative(realpathSync.native(input), parent);
    if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) throw Error('KIT_OUTPUT_INSIDE_INPUT');
  }
  const {suite, files:local} = snapshot(project);
  const {files:base} = snapshot(original);
  const {files:next} = snapshot(target);
  const changed = [], retained = [], conflicts = [];
  const files = suite.files.filter(f => !f.path.startsWith('kit/'));
  for (const path of new Set([...base.keys(), ...next.keys(), ...local.keys()])) {
    const previous = base.get(path), incoming = next.get(path), existing = local.get(path);
    let content = incoming;
    if (existing !== incoming) {
      if (existing === previous) changed.push(path);
      else if (incoming === previous && existing !== undefined) {
        retained.push(path);
        content = existing;
      } else conflicts.push(path);
    }
    if (content !== undefined) files.push({path, content});
  }
  if (conflicts.length) throw Error('KIT_CONFLICT · ' + conflicts.join(', '));
  const candidate = {files, flows:suite.flows};
  const sourceDigest = suiteDigest(suite), candidateDigest = suiteDigest(candidate);
  if (suiteDigest(snapshot(project).suite) !== sourceDigest) throw Error('KIT_INPUT_CHANGED');
  materializeSuite(output, candidate);
  if (suiteDigest(snapshot(output).suite) !== candidateDigest) throw Error('KIT_OUTPUT_CHANGED');
  return {changed, retained, sourceDigest, candidateDigest};
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (![3, 4].includes(args.length) || args.some(arg => !arg.trim())) {
    console.error('用法：node script/upgrade-kit.mjs <工程测试目录> <旧版模板工程> <不存在的输出目录> [新版模板工程]');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(stageKitUpgrade(...args), null, 2)); }
    catch (error) {
      console.error(error.code ?? error.message);
      process.exitCode = 1;
    }
  }
}
