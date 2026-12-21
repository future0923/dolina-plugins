// Publisher regression. Run only against our own freshly built macOS app.
// Intentionally uses only Node builtins, the app's runtime, and macOS tools.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// The combined release must work offline. The host also supports installing
// other runtime versions, but neither of these plugins may rely on a download
// to open its first page. Changing this reviewed range requires a new matrix.
function checkRuntime(zen, lab) {
  assert.equal(zen.id,'example.zentao');
  assert.equal(lab.id,'testlab.mobile');
  assert.equal(zen.execution,'native');
  assert.ok(!('runtime' in zen) && !('main' in zen));
  assert.deepEqual(zen.files,[]);
  assert.deepEqual(lab.runtime,{node:'>=24 <27'},lab.id+' runtime declaration changed');
  assert.match(process.versions.node,/^(24|25|26)\.\d+\.\d+$/,
    'The combined distribution requires a stable Node version >=24 <27');
}

if (process.argv[2] === '--runtime-only') {
  const manifest = path => JSON.parse(readFileSync(new URL(path, import.meta.url),'utf8'));
  checkRuntime(manifest('../plugin/dolina-plugin.json'),
    manifest('../../testlab/packages/plugin/dolina-plugin.json'));
  process.exit(0);
}

const root = realpathSync(process.argv[2]);
const app = join(root,'Contents','MacOS','dolina');
const resources = join(root,'Contents','Resources');
const runtime = join(resources,'runtime','bin');
const plugins = join(resources,'plugins');
const node = join(runtime,'node');
assert.equal(realpathSync(process.execPath),realpathSync(node),'Run this check with the bundled Node');
const home = mkdtempSync('/private/tmp/dolina-delivery.');
const data = join(home,'isolated profile');
const cwd = join(home,'user project');
const env = {HOME:home,CFFIXED_USER_HOME:home,TMPDIR:home,LANG:'en_US.UTF-8',
  PATH:'/usr/bin:/bin:/usr/sbin:/sbin', DOLINA_NO_KEYCHAIN:'1', DOLINA_DATA_DIR:data,
  npm_config_offline:'true', DEVELOPER_DIR:join(home,'no-xcode')};
const options = {cwd,env,encoding:'utf8',timeout:20000};
const run = (cmd,...args) => execFileSync(cmd,args,options).trim();
try {
  mkdirSync(cwd); mkdirSync(data); writeFileSync(join(data,'isolated-test'),'');
  run('/bin/sh','-c','for tool in cargo rustc node npm; do if command -v "$tool"; then exit 1; fi; done');
  run('/usr/bin/codesign','--verify','--strict','--deep',root);
  const npm = run(join(runtime,'npm'),'--version');
  assert.ok(Number(npm.split('.')[0])>=10,'The plugin dependency installer needs npm 10+');
  const check = name => JSON.parse(run(app,'--plugin-worker-dev','validate',join(plugins,name))).manifest;
  const zen = check('zentao'), lab = check('testlab');
  checkRuntime(zen,lab);
  // Catch a declaration/adapter mismatch before a user enters credentials. Mirror
  // the host's directory fingerprint for this data-only declaration only.
  const folder = join(plugins,'zentao'), hash = createHash('sha256');
  const files = readdirSync(folder).sort();
  assert.deepEqual(files,['dolina-plugin.json']);
  function field(bytes) {
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(bytes.length));
    hash.update(len).update(bytes);
  }
  for (const file of files) {
    field(Buffer.from(file)); hash.update(Buffer.of(1)); field(readFileSync(join(folder,file)));
  }
  const registry = readFileSync(new URL('../src/lib.rs',import.meta.url),'utf8');
  const approved = registry.match(/fingerprints:\s*&\[([^\]]+)\]/)?.[1];
  assert.ok(approved?.includes(JSON.stringify(hash.digest('hex'))),'Declaration not recognized by the native adapter');
  const denied = spawnSync(app,['--install-plugin',data,folder],options);
  assert.equal(denied.status,1);
  assert.match(denied.stderr,/确认原生扩展权限/);
  assert.equal(run(app,'--install-plugin',data,join(plugins,'testlab')),'installed '+lab.id);
  // Check the actual host selection, not only the packaging shell's PATH.
  // The probe uses the released SDK and cannot use a machine-level override.
  const probe = join(home, 'Worker with spaces');
  mkdirSync(probe);
  writeFileSync(join(probe,'sdk.mjs'),readFileSync(new URL('../tests/legacy-worker/sdk.mjs',import.meta.url)));
  writeFileSync(join(probe,'main.mjs'),"import {serve} from './sdk.mjs'; serve({commands:{probe:()=>({version:process.version,exe:process.execPath})}});");
  const manifest = join(probe,'dolina-plugin.json');
  writeFileSync(manifest,JSON.stringify({
    id:'qa.runtime',name:'Runtime',version:'1.0.0',manifestVersion:1,execution:'worker',api:'^1.9',
    runtime:lab.runtime,main:'main.mjs',files:['sdk.mjs'],capabilities:[],
    contributes:{commands:[{id:'probe',title:'Runtime'}]}
  }));
  const selected = execFileSync(app,['--plugin-worker-dev','--trust-local-code',probe,'command','probe','{}'],
    {...options,env:{...env,DOLINA_PLUGIN_NODE:join(home,'missing-node')}});
  assert.deepEqual(JSON.parse(selected).result,{version:process.version,exe:realpathSync(node)});
  assert.ok(!readdirSync(data).includes('plugin-runtimes'),'Compatible bundle should need no runtime download');
  const before = readFileSync(join(data,'library.json'));
  writeFileSync(manifest,JSON.stringify({
    id:lab.id,name:'Unsupported runtime',version:'9.0.0',manifestVersion:1,execution:'declarative',
    api:'^1.6',runtime:{node:'99'},contributes:{mcpServers:{testlab:{command:'node'}}}
  }));
  const rejected = spawnSync(app,['--install-plugin',data,probe],options);
  assert.equal(rejected.status,1);
  assert.match(rejected.stderr,/Node 99/);
  assert.deepEqual(readFileSync(join(data,'library.json')),before,'Failed upgrade must keep the installed snapshot');
  const base = join(data,'plugins',lab.id);
  const releases = readdirSync(base).filter(item => item.startsWith('release-'));
  assert.equal(releases.length,1);
  const dist = join(base,releases[0],'dist');
  const {bundledWriter} = await import(pathToFileURL(join(dist,'writer.mjs')));
  assert.ok(bundledWriter().startsWith(base+'/'));
  const input = ['initialize','tools/list','tools/call','tools/call'].map((method,id) =>
    JSON.stringify({jsonrpc:'2.0',id:id+1,method,params:[{protocolVersion:'2025-03-26'}, {},
      {name:'team_status'}, {name:'run_list'}][id]})).join('\n')+'\n';
  const output = execFileSync(node,[join(dist,'testlabd.mjs')],{...options,input});
  const replies = output.trim().split('\n').map(line => JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.equal(replies.length,4);
  for (const reply of replies) assert.ok(reply.result && !reply.result.isError,JSON.stringify(reply));
  assert.equal(replies[0].result.serverInfo.version, lab.version);
  assert.ok(replies[1].result.tools.some(tool=>tool.name==='run_start'));
  const prepare = replies[1].result.tools.find(tool=>tool.name==='agent_device_prepare');
  assert.equal(prepare?.annotations.dolina.category,'execute');
  assert.deepEqual(prepare.inputSchema.properties,{});
  assert.deepEqual(JSON.parse(replies[2].result.content[0].text),{enabled:false});
  assert.equal(readdirSync(join(data,'testlab')).length,1);
  // An administrator can enroll a machine with the shipped client alone.
  // Enrollment must not require Git, a separate Node install, or an editable app.
  const admin = join(dist,'admin.mjs');
  const token = randomBytes(32).toString('hex');
  const bound = execFileSync(node,[admin,'bind',cwd],{...options,input:JSON.stringify({
    url:'https://team.example.invalid',team:'offline',project:'qa',actor:'user',token
  })});
  assert.equal(JSON.parse(bound).bound,true);
  const status = run(node,admin,'status',cwd);
  assert.equal(JSON.parse(status).actor,'user');
  assert.ok(!status.includes(token));
  assert.equal(JSON.parse(run(node,admin,'unbind',cwd)).bound,false);
  console.log('No developer tools required. Node',process.versions.node,'npm',npm,'Test Lab',lab.version,'ZenTao',zen.version);
} finally {
  rmSync(home,{recursive:true,force:true});
}
