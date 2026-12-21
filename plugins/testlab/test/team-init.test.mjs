import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prepareTeamDependencies } from '../packages/plugin/dist/init.mjs';
import { serveClient } from '../packages/plugin/dist/protocol.mjs';
import { openTeam } from '../packages/plugin/dist/team.mjs';
import { bindTeam } from './team-helper.mjs';
import { readSuite, suiteDigest } from '../packages/plugin/dist/team-files.mjs';

const template = fileURLToPath(new URL('../packages/plugin/templates/project', import.meta.url));

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'team-init-')));
  const paths = {project:root, dir:join(root,'private')};
  bindTeam(paths,{project:'qa',actor:'runner'});
  const team = openTeam(paths);
  const suite = readSuite(template);
  const digest = suiteDigest(suite);
  const {directory} = team.use(suite,1,digest);
  const modules = join(directory,'node_modules');
  const original = process.execPath;
  process.execPath = join(root,'bin','node');
  mkdirSync(join(root,'bin'));
  // Offline npm double. Refuse inherited configuration or a project that copied
  // ignored files. Emit a tiny runner instead of downloading real dependencies.
  function npm(extra = '') {
    writeFileSync(join(root,'bin','npm'), `#!/bin/sh
set -eu
test ! -e .npmrc
test ! -e package-lock.json
test ! -e kit/.npmrc
test -z "\${npm_config_registry:-}"
test -z "\${NODE_OPTIONS:-}"
test -f kit/index.ts
test "$PWD" = "$HOME/project"
for flag in --ignore-scripts --install-links --workspaces=false --no-package-lock --no-audit --registry=https://registry.npmjs.org/
do
  case " $* " in
    *" $flag "*) ;;
    *) exit 1 ;;
  esac
done
mkdir -p node_modules/@playwright/test
echo ok > node_modules/@playwright/test/cli.js
${extra}
`, {mode:0o700});
  }
  npm();
  t.after(() => {
    process.execPath = original;
    team.close();
    rmSync(root,{recursive:true,force:true});
  });
  return {team,suite,digest,directory,modules,npm};
}

// Exercise the real project_init descriptor, argument checks and dispatch.
async function client(t, service) {
  let reply;
  const socket = new Duplex({read(){}, write(data, _, done){reply(JSON.parse(data).result); done();}});
  serveClient(socket,service);
  t.after(()=>socket.destroy());
  const rpc = (method,params={})=>new Promise(resolve=>{
    reply=resolve;
    socket.push(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
  });
  await rpc('initialize');
  const tool = (await rpc('tools/list')).tools.find(tool=>tool.name==='project_init');
  assert.equal(tool.annotations.dolina.category,'execute');
  assert.deepEqual(tool.inputSchema.required,[]);
  return async args=>{
    const result=await rpc('tools/call',{name:'project_init',arguments:args});
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
}

test('project_init prepares a reviewed team checkout in isolation and publishes only node_modules',async t=>{
  const {team,digest,directory,modules,suite}=setup(t);
  const init = await client(t,{team,tests:directory});
  const config=join(directory,'.npmrc');
  writeFileSync(config,'registry=https://example.invalid');
  symlinkSync(config,join(directory,'kit','.npmrc'));
  writeFileSync(join(directory,'package-lock.json'),'do not touch');
  const before=readdirSync(directory);
  await assert.rejects(init({}),/核对/);
  await assert.rejects(init({digest:'wrong'}),/核对/);
  assert.equal(existsSync(modules),false);
  assert.deepEqual(await init({digest}),{state:'ready',dependenciesInstalled:true,digest});
  assert.deepEqual(readSuite(directory),suite);
  assert.deepEqual(readdirSync(directory).filter(name=>name!=='node_modules'),before);
  assert.equal(readFileSync(join(directory,'package-lock.json'),'utf8'),'do not touch');
  assert.equal(readFileSync(join(modules,'@playwright','test','cli.js'),'utf8'),'ok\n');
  assert.equal(lstatSync(join(directory,'kit','.npmrc')).isSymbolicLink(),true);
  await assert.rejects(init({digest}),/已有 node_modules/);
  assert.ok(!readdirSync(team.root).some(name=>name.startsWith('.testlab-init-')));
});

test('unbound projects never prepare team dependencies and existing local suites stay intact',async t=>{
  const {directory,digest,suite}=setup(t);
  const init=await client(t,{tests:directory});
  await assert.rejects(init({digest}),/未启用团队共享/);
  await assert.rejects(init({}),/PROJECT_NOT_EMPTY/);
  assert.deepEqual(readSuite(directory),suite);
});

test('team initialization rejects edits, replaced files and dependency symlinks',async t=>{
  const {team,digest,directory,modules}=setup(t);
  symlinkSync(directory,modules);
  await assert.rejects(prepareTeamDependencies(team,digest),/已有 node_modules/);
  assert.equal(lstatSync(modules).isSymbolicLink(),true);
  unlinkSync(modules);
  const spec=join(directory,'tests/api/checkout.spec.ts');
  writeFileSync(spec,'local edits');
  await assert.rejects(prepareTeamDependencies(team,digest),/工作副本已变化/);
  assert.equal(readFileSync(spec,'utf8'),'local edits');
  unlinkSync(spec);
  symlinkSync(join(directory,'kit/index.ts'),spec);
  await assert.rejects(prepareTeamDependencies(team,digest),/符号链接/);
  assert.equal(existsSync(modules),false);
});

test('npm failure, mid-install edits and concurrent dependencies never overwrite the checkout',async t=>{
  const {team,digest,directory,modules,npm}=setup(t);
  npm('exit 7');
  await assert.rejects(prepareTeamDependencies(team,digest),/安装失败/);
  assert.equal(existsSync(modules),false);
  npm(`mkdir "${modules}" && echo local > "${modules}/existing"`);
  await assert.rejects(prepareTeamDependencies(team,digest),/已有 node_modules/);
  assert.equal(readFileSync(join(modules,'existing'),'utf8'),'local\n');
  rmSync(modules,{recursive:true});
  npm(`echo changed > "${directory}/tests/api/checkout.spec.ts"`);
  await assert.rejects(prepareTeamDependencies(team,digest),/工作副本已变化/);
  assert.equal(existsSync(modules),false);
  assert.ok(!readdirSync(team.root).some(name=>name.startsWith('.testlab-init-')));
});

test('reviewed suites may only use the local kit and must declare a runner',async t=>{
  const {team,suite}=setup(t);
  for (const [deps,reason] of [
    [{}, /@playwright/],
    [{'@playwright/test':'1.65.2','@dolina/testlab':'1.0.0'}, /自带的 kit/],
  ]) {
    const edit=structuredClone(suite);
    edit.files.find(file=>file.path==='package.json').content=JSON.stringify({devDependencies:deps});
    const digest=suiteDigest(edit);
    team.use(edit,2,digest);
    await assert.rejects(prepareTeamDependencies(team,digest),reason);
    assert.equal(existsSync(join(team.directory,'node_modules')),false);
  }
});

test('revoking a team binding while npm is running prevents publication',async t=>{
  const {team,digest,npm,modules}=setup(t);
  npm(`rm "${team.paths.dir}/mysql.local.json"`);
  await assert.rejects(prepareTeamDependencies(team,digest),/绑定已更改/);
  assert.equal(existsSync(modules),false);
});

test('the shared and freshly initialized template loads its JSON environment on the packaged Node runtime',async()=>{
  const {default:config} = await import('../packages/plugin/templates/project/testlab.config.ts');
  assert.deepEqual(config.environments,JSON.parse(readFileSync(join(template,'testlab.environments.json'),'utf8')));
});
