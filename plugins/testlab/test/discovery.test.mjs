
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,symlink,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {discover}=await import(pathToFileURL(plugin+'/dist/discovery.mjs'));
const projects=['ios','android'];
async function fixture(t,source){
  const tests=await mkdtemp(join(tmpdir(),'tl-fixture-'));
  const config='playwright.config.ts';
  t.after(()=>rm(tests,{recursive:true,force:true}));
  await symlink(resolve('node_modules'),join(tests,'node_modules'));
  await writeFile(join(tests,config),"export default {projects:[{name:'ios'},{name:'android'}]}");
  await writeFile(join(tests,'demo.spec.ts'),"import {test} from '@playwright/test';\n"+source);
  return {tests,inspect(flag){assert.equal(flag,false);return {config,tests,state:'ready'};}};
}

test('explicit list loads dynamic declarations, groups by location across projects and generates runnable unique selections',async t=>{
  const service=await fixture(t,[
    "import fs from 'node:fs';",
    "if(process.env.TESTLAB_RUN_ID)throw Error('inherited run');",
    "console.log('private project log');",
    "test.describe('panel',{tag:'@smoke'},()=>{",
    "for(const label of ['a+[1]','a+[2]'])test(label,()=>fs.writeFileSync('executed','true'));",
    "test('same',()=>{});",
    "});",
    "test.describe('second',()=>test('same',()=>{}));",
  ].join('\n'));
  const before=await readdir(service.tests);
  const result=await discover(service,{projects});
  assert.doesNotMatch(JSON.stringify(result),/private project log|executed|\/tmp\//);
  assert.equal(result.truncated,false);
  assert.equal(result.cases.length,4);
  const [a,b]=result.cases;
  assert.equal(a.title,'a+[1]');
  assert.equal(a.file,'demo.spec.ts');
  assert.equal(a.line,6);
  assert.deepEqual(a.projects,projects);
  assert.deepEqual(a.path,['panel']);
  assert.ok(a.flow,JSON.stringify(result));
  assert.notEqual(a.flow.id,b.flow.id);
  for(const item of result.cases.slice(2)){
    assert.equal(item.flow,undefined);
    assert.match(item.hint,/唯一标签/);
  }
  const {stdout}=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),
    'test','--list','--grep='+a.flow.grep,...a.flow.projects.map(p=>'--project='+p)],{cwd:service.tests});
  assert.match(stdout,/Total: 2 tests/);
  assert.match(stdout,/a\+\[1\]/);
  assert.doesNotMatch(stdout,/a\+\[2\]/);
  assert.deepEqual(await readdir(service.tests),before);
});

test('only explicitly selected projects, bounded receipts and no recommendations for collisions beyond reply limit',async t=>{
  const service=await fixture(t,[
    "for(let n=0;n<90;n++)test('title '+n,()=>{});",
    "test.describe('again',()=>test('title 0',()=>{}));",
    "test('private@example.com',()=>{});",
  ].join('\n'));
  const result=await discover(service,{projects:['android']});
  assert.equal(result.truncated,true);
  assert.equal(result.total,92);
  assert.equal(result.cases.length,64);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<48*1024);
  assert.deepEqual(result.cases[0].projects,['android']);
  assert.equal(result.cases[0].flow,undefined);
  assert.doesNotMatch(JSON.stringify(result),/private@example.com/);
});

test('reject unselected or missing projects before loading and discard project error details',async t=>{
  for(const invalid of [undefined,[],['*'],['ios','ios']])await assert.rejects(discover({},{projects:invalid}),/PROJECTS_INVALID/);
  await assert.rejects(discover({inspect:()=>({state:'missing'})},{projects}),/SETUP_REQUIRED/);
  const service=await fixture(t,"throw Error('sensitive secret');");
  await assert.rejects(discover(service,{projects}),e=>/DISCOVERY_FAILED/.test(e.message)&&!/secret/.test(e.message));
});


test('discard sensitive titles and do not pass through project output',async t=>{
  const service=await fixture(t,[
    "test('private@example.com',()=>{});",
    "test('secret=hidden',()=>{});",
    "test('safe',()=>{});",
    "console.error('sensitive stack');",
  ].join('\n'));
  const result=await discover(service,{projects});
  assert.equal(result.truncated,true);
  assert.equal(result.total,3);
  assert.equal(result.cases.length,1);
  assert.equal(result.cases[0].title,'safe');
  assert.doesNotMatch(JSON.stringify(result),/private@example|secret|hidden|sensitive/);
});

test('kill a stuck declaration before returning any partial receipt',{timeout:15000},async t=>{
  const service=await fixture(t,"Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);");
  await assert.rejects(discover(service,{projects}),/DISCOVERY_TIMEOUT/);
});
