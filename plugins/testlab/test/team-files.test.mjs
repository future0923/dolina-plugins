import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { materializeSuite, readSuite, suiteDigest, validateSuite } from '../packages/plugin/dist/team-files.mjs';

const template = fileURLToPath(new URL('../packages/plugin/templates/project/', import.meta.url));
const sample = {path:'tests/api/order.spec.ts',content:'globalThis.teamFileWasExecuted = true;\n'};
const flow = {id:'first_order', title:'首单回归', projects:['api','ios','android'], grep:'首单', repeat:1, retries:0};
const suite = (...files) => ({files:[sample,...files], flows:[]});
const withFlows = flows => ({...suite({path:'testlab.flows.json', content:JSON.stringify(flows)}),flows});

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(),'team-files-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  return root;
}

test('the complete template round-trips as inert UTF-8 files', t => {
  const root = temporary(t);
  const initial = readSuite(template);
  assert.deepEqual(initial.flows,[]);
  assert.deepEqual(initial.files.map(f=>f.path),[
    'kit/device.d.mts','kit/device.mjs','kit/index.ts','kit/package.json','kit/pages.d.mts','kit/pages.mjs','kit/roundtrip.d.mts','kit/roundtrip.mjs','kit/webview-android.mjs','kit/webview-hybrid.mjs','kit/webview-ios.mjs','kit/webview-pixels.mjs','kit/webview-timeline.mjs','package.json','playwright.config.ts','rules/coupon.json','testlab.config.ts',
    'testlab.environments.json','tests/api/checkout.spec.ts','tests/mobile/settings.spec.ts',
  ]);
  const dest = join(root,'import');
  materializeSuite(dest,initial);
  assert.deepEqual(readSuite(dest),initial);
  for (const {path} of initial.files) {
    assert.deepEqual(readFileSync(join(template,path)),readFileSync(join(dest,path)));
    assert.equal(statSync(join(dest,path)).mode & 0o777,0o600);
  }
  assert.equal(existsSync(join(dest,'node_modules')),false);
  assert.equal(statSync(dest).mode & 0o777,0o700);
});

test('reads only suite paths and ignores local configuration, linked dependencies and generated outputs', t => {
  const root = temporary(t);
  const dir = join(root,'suite');
  cpSync(template,dir,{recursive:true});
  for (const name of ['.git','.cache','src','android','ios','test-results','playwright-report','tests/dist','tests/coverage','tests/artifacts']) {
    mkdirSync(join(dir,name),{recursive:true});
    writeFileSync(join(dir,name,'bad.spec.ts'),Buffer.from([0xff]));
  }
  symlinkSync(template,join(dir,'node_modules'));
  for (const name of ['.gitignore','.npmrc','.env','.env.local','package-lock.json','testlab.sources.json','index.ts','app.config.ts']) {
    writeFileSync(join(dir,name),'SECRET="ignore me"');
  }
  assert.deepEqual(readSuite(dir),readSuite(template));
});

test('digest uses stable path order and preserves original bytes, flow order and runtime parameters', t => {
  const root = temporary(t);
  const dest = join(root,'checkout');
  const flows = [flow,{id:'smoke',title:'冒烟',projects:['api'],repeat:100,retries:10}];
  const value = withFlows(flows);
  value.files.push({path:'快速.test.mjs',content:'\ufeff// 🔍\r\n'});
  materializeSuite(dest,value);
  assert.equal(globalThis.teamFileWasExecuted,undefined);
  assert.deepEqual(readSuite(dest).flows,flows);
  const canonical = validateSuite(value);
  assert.deepEqual(readSuite(dest),canonical);
  assert.equal(suiteDigest(value),createHash('sha256').update(JSON.stringify(canonical)).digest('hex'));
  assert.equal(suiteDigest(value),suiteDigest({...value,files:[...value.files].reverse()}));
  const copy = structuredClone(value);
  copy.files[0].content += '// 改动';
  assert.notEqual(suiteDigest(value),suiteDigest(copy));
  assert.deepEqual(value.files[0],sample);
});

test('rejects flow metadata drift, unknown fields, unsafe IDs and invalid run inputs', () => {
  const value = withFlows([flow]);
  for (const invalid of [{},null,{files:[]},{...value,other:true},{...value,flows:[]},{...suite(),flows:[flow]},
    {...value,flows:[{...flow,grep:'changed'}]},withFlows([flow,flow]),withFlows(null),withFlows([null])]) {
    assert.throws(()=>validateSuite(invalid));
  }
  for (const bad of [{id:'../bad'},{id:'constructor'},{id:'中文'},{title:' '},{projects:[]},{projects:['foo bar']},
    {projects:['api','api']},{projects:Array.from({length:17},(_,i)=>String(i))},{projects:['x'.repeat(65)]},
    {grep:'a'.repeat(513)},{grep:1},{repeat:0},{repeat:101},{repeat:1.5},{retries:11},{retries:-1},{command:'npm install'}]) {
    assert.throws(()=>validateSuite(withFlows([{...flow,...bad}])));
  }
});

test('rejects traversal, aliases, collisions and malformed files before creating a destination', t => {
  const root = temporary(t);
  const dest = join(root,'import');
  for (const path of ['../escape.spec.ts','/tmp/out.test.js','tests/../escape.ts','tests//nested.ts','tests/./a.ts',
    'C:\\escape.test.ts','tests/a\\b.ts','tests/a.ts\0','tests/.git/config.ts','tests/NUL.ts','tests/.env.ts','tests/node_modules/a.ts',
    'tests/build/run.ts','tests/nested/Package.json','app/index.ts','testlab.sources.json','package-lock.json','tests/a.sh','tests/foo.png',
    sample.path,sample.path.toUpperCase().replace('TESTS','tests').replace('.TS','.ts'),'tests/api/order.spec.ts/file.ts']) {
    assert.throws(()=>materializeSuite(dest,suite({path,content:'{}'})),path);
    assert.equal(existsSync(dest),false);
  }
  assert.throws(()=>validateSuite(suite({path:'tests/é.ts',content:'a'},{path:'tests/e\u0301.ts',content:'b'})));
  for (const invalid of [{files:[],flows:[]},{files:[{path:'helpers/logger.ts',content:'// helper'}],flows:[]},
    suite({path:'tests/a.ts',content:'\u0000'}),suite({path:'tests/a.ts',content:'\ud800'}),suite({...sample,flag:true}),
    suite({path:'rules/coupon.json',content:'bad'})]) assert.throws(()=>validateSuite(invalid));
});

test('refuses file, directory and destination symlinks, hard links and existing targets', t => {
  const root=temporary(t);
  const src=join(root,'src'), alias=join(root,'alias');
  materializeSuite(src,suite());
  symlinkSync(src,alias);
  assert.throws(()=>readSuite(alias));
  assert.throws(()=>materializeSuite(join(alias,'child'),suite()));
  assert.throws(()=>materializeSuite(alias,suite()));
  assert.throws(()=>materializeSuite(src,withFlows([flow])));
  assert.deepEqual(readSuite(src),suite());
  const file=join(src,sample.path);
  const bad=join(src,'tests','escape.spec.ts');
  symlinkSync(file,bad);
  assert.throws(()=>readSuite(src));
  rmSync(bad);
  linkSync(file,bad);
  assert.throws(()=>readSuite(src));
  rmSync(bad);
  symlinkSync(template,join(src,'tests','linked'));
  assert.throws(()=>readSuite(src));
  assert.equal(existsSync(join(src,'child')),false);
});

test('blocks unsafe package scripts, credentials and local environment details', () => {
  for (const config of [
    {scripts:{postinstall:'echo no'}},{scripts:{test:'playwright test && echo no'}},{scripts:{prepare:'echo no'}},
    {bin:{task:'./test.ts'}},{devDependencies:{'@dolina/testlab':'file:../private'}},
    {dependencies:{other:'1.2.3'}},{dependencies:{'agent-device':'git+https://example.invalid/project'}},
  ]) assert.throws(()=>validateSuite(suite({path:'package.json',content:JSON.stringify(config)})));
  for (const content of ['const api_key = "not shared"', 'const secret = "not shared"', '-----BEGIN PRIVATE KEY-----',
    'https://user:password@example.invalid/','Authorization: Bearer abcdefghijklmnop','/Users/example/project']) {
    assert.throws(()=>validateSuite(suite({path:'helpers/api.ts',content})));
  }
  for (const [path,data] of [
    ['tests/storageState.json',{}],['fixtures/secrets.json',{}],['fixtures/session.json',{credentials:{apiKey:'value'}}],
    ['testlab.environments.json',{prod:{baseURL:'https://example.invalid/?q=1'}}],
    ['testlab.environments.json',{prod:{baseURL:'http://localhost',headers:{}}}],
  ]) assert.throws(()=>validateSuite(suite({path,content:JSON.stringify(data)})));
  assert.doesNotThrow(()=>validateSuite(suite({path:'helpers/run.ts',content:'const apiKey = process.env.API_KEY'})));
});

test('enforces the cumulative UTF-8 byte and file limits on both sides', t => {
  const dir=temporary(t);
  const content='汉'.repeat(699050)+'..';
  const full={files:[{path:'large.spec.ts',content}],flows:[]};
  assert.equal(Buffer.byteLength(content),2 * 1024 * 1024);
  assert.doesNotThrow(()=>validateSuite(full));
  assert.throws(()=>validateSuite(suite(...full.files)), /2 MiB/);
  assert.throws(()=>validateSuite(suite(...Array.from({length:512},(_,i)=>({path:'tests/'+i+'.ts',content:''})))));
  writeFileSync(join(dir,'large.spec.ts'),content);
  writeFileSync(join(dir,'extra.spec.ts'),'x');
  assert.throws(()=>readSuite(dir), /2 MiB/);
  rmSync(join(dir,'large.spec.ts'));
  writeFileSync(join(dir,'bad.spec.ts'),Buffer.from([0xff]));
  assert.throws(()=>readSuite(dir), /UTF-8/);
});

test('reviewed dynamic titles and per-project contracts survive publication without loading project code',async()=>{
  const {casesOf}=await import('../team/desktop.mjs');
  const first={...flow,requiredChecks:['visible'],requiredChecksByProject:{android:['tap'],ios:['confirm']}};
  const snapshot=validateSuite(withFlows([first]));
  assert.deepEqual(snapshot.flows,[first]);
  const index=casesOf(snapshot);
  assert.deepEqual(index.map(c=>[c.path,c.title]),[['testlab.flows.json',first.title]]);
  assert.equal(casesOf(withFlows([{...first,title:'renamed'}]))[0].id,index[0].id);
  assert.notEqual(suiteDigest(snapshot),suiteDigest(withFlows([{...first,requiredChecks:['other']}])));
  for (const bad of [{requiredChecks:[1]},{requiredChecks:['x','x']},{requiredChecksByProject:{other:['x']}},
    {requiredChecksByProject:{android:['']}},{requiredChecksByProject:[]}]) {
    assert.throws(()=>validateSuite(withFlows([{...first,...bad}])));
  }
});

test('authoring reports unpinnable offline scripts without evaluating them or changing publication scope',async t=>{
  const {authoring}=await import('../packages/plugin/dist/workflow.mjs');
  const {renameSync}=await import('node:fs');
  const root=temporary(t);
  cpSync(template,root,{recursive:true});
  const prior=suiteDigest(readSuite(root));
  mkdirSync(join(root,'offline'));
  writeFileSync(join(root,'offline','example.mjs'),"throw Error('must never be evaluated')");
  const issue=authoring(root).executionInputs;
  assert.equal(issue.ready,false);
  assert.equal(issue.folder,'offline');
  assert.match(issue.next,/support/);
  assert.doesNotMatch(JSON.stringify(issue),/example|must never/);
  assert.equal(suiteDigest(readSuite(root)),prior);
  renameSync(join(root,'offline'),join(root,'support'));
  assert.equal(authoring(root).executionInputs.ready,true);
  assert.notEqual(suiteDigest(readSuite(root,{complete:true})),prior);
});
