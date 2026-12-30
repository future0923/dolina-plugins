import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {appendFileSync,copyFileSync,cpSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';

const plugin=process.env.TESTLAB_STAGED_PLUGIN||realpathSync('packages/plugin');
const hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const manifest=dir=>Object.fromEntries(readdirSync(dir).map(name=>[name,hash(join(dir,name))]));
async function fixture(t,mode='missing'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'testlab-kit-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const tests=join(root,'suite'),service={tests,dir:join(root,'data','project')};
  const kit=join(tests,'kit'),dep=join(tests,'node_modules','@dolina','testlab');
  const dist=join(root,'dist'),template=join(root,'templates','project','kit');
  mkdirSync(dist);
  for(const file of ['resource-lock.mjs','team-files.mjs','kit-update.mjs'])
    copyFileSync(join(plugin,'dist',file),join(dist,file));
  cpSync(join(plugin,'templates/project/kit'),template,{recursive:true});
  cpSync(template,kit,{recursive:true});
  writeFileSync(join(tests,'package.json'),JSON.stringify({devDependencies:{'@dolina/testlab':'file:./kit'}}));
  writeFileSync(join(tests,'example.spec.ts'),"throw Error('must not execute project code')");
  for(const file of readdirSync(kit)){
    const path=join(kit,file);
    appendFileSync(path,file==='package.json'?'\n':'\n// prior template');
  }
  const prior=manifest(kit);
  const alternate={...prior,'index.ts':hash(join(template,'index.ts')),'device.mjs':hash(join(template,'device.mjs'))};
  writeFileSync(join(dist,'kit-baselines.json'),JSON.stringify([prior,alternate]));
  if(mode==='copy')cpSync(kit,dep,{recursive:true});
  if(mode==='link'){
    mkdirSync(join(tests,'node_modules/@dolina'),{recursive:true});
    symlinkSync(kit,dep,'junction');
  }
  const url=pathToFileURL(join(dist,'kit-update.mjs')).href;
  const {kitReview,upgradeKit}=await import(url);
  const {readSuiteLease}=await import(pathToFileURL(join(dist,'resource-lock.mjs')).href);
  return {service,tests,kit,dep,template,root,url,prior,kitReview,upgradeKit,readSuiteLease};
}

for(const mode of ['missing','link','copy'])test('kit update preserves unrelated files and handles dependency '+mode,async t=>{
  const {service,tests,kit,dep,template,kitReview,upgradeKit}=await fixture(t,mode);
  const extra=join(kit,'custom.ts');
  writeFileSync(extra,'// custom');
  const before=manifest(kit),spec=hash(join(tests,'example.spec.ts'));
  const info=kitReview(tests);
  assert.equal(info.state,'upgrade');
  assert.deepEqual(manifest(kit),before);
  assert.equal(info.files.length,Object.keys(manifest(template)).length*(mode==='copy'?2:1));
  assert.deepEqual(upgradeKit(service,info.digest),{updated:true,files:info.files});
  assert.deepEqual(manifest(kit),{...manifest(template),'custom.ts':before['custom.ts']});
  if(mode==='copy')assert.deepEqual(manifest(dep),manifest(template));
  if(mode==='link')assert.equal(realpathSync(dep),kit);
  assert.equal(hash(join(tests,'example.spec.ts')),spec);
  assert.equal(kitReview(tests),undefined);
  assert.throws(()=>upgradeKit(service,info.digest),/KIT_CHANGED/);
});

test('a current source with a stale installed copy requires an update too',async t=>{
  const {service,tests,kit,dep,template,kitReview,upgradeKit}=await fixture(t,'copy');
  cpSync(template,kit,{recursive:true});
  const info=kitReview(tests);
  assert.ok(info.files.every(file=>file.startsWith('node_modules/')));
  upgradeKit(service,info.digest);
  assert.deepEqual(manifest(dep),manifest(template));
});

test('customized, mixed, incomplete, linked and unmanaged inputs never receive an automatic write',async t=>{
  const {service,tests,kit,dep,root,template,prior,kitReview,upgradeKit}=await fixture(t,'copy');
  const reject=()=>{
    const info=kitReview(tests);
    assert.equal(info.state,'review');
    assert.throws(()=>upgradeKit(service,info.digest),/KIT_REVIEW/);
    assert.deepEqual(manifest(kit),prior);
  };
  copyFileSync(join(template,'index.ts'),join(dep,'index.ts'));
  reject(); // Known hashes from two releases must not be mixed.
  appendFileSync(join(dep,'index.ts'),'// custom');
  reject();
  rmSync(join(dep,'index.ts'));
  reject();
  linkSync(join(kit,'index.ts'),join(dep,'index.ts'));
  reject();
  rmSync(dep,{recursive:true});
  symlinkSync(template,dep,'junction');
  reject();
  rmSync(dep);
  rmSync(join(tests,'node_modules'),{recursive:true});
  symlinkSync(root,join(tests,'node_modules'),'junction');
  reject();
  writeFileSync(join(tests,'package.json'),'{}');
  assert.equal(kitReview(tests),undefined);
});

test('review binds project, suite and target and refuses active, queued, team and leased suites',async t=>{
  const {service,tests,kit,template,root,prior,kitReview,upgradeKit,readSuiteLease}=await fixture(t);
  const {digest}=kitReview(tests);
  assert.throws(()=>upgradeKit(service),/KIT_CHANGED/);
  assert.throws(()=>upgradeKit({...service,team:{scope:'x'}},digest),/KIT_REVIEW/);
  for(const blocked of [{active:new Set(['id'])},{waiting:new Set(['id'])},{db:{prepare:()=>({get:()=>({})})}}])
    assert.throws(()=>upgradeKit({...service,...blocked},digest),/REUSE_BUSY/);
  const lease=readSuiteLease(service,tests);
  try{assert.throws(()=>upgradeKit(service,digest),/REUSE_BUSY/);}finally{lease.close();}
  const other=join(root,'other');
  cpSync(tests,other,{recursive:true});
  assert.throws(()=>upgradeKit({...service,tests:other},digest),/KIT_CHANGED/);
  appendFileSync(join(tests,'example.spec.ts'),'\n// changed');
  assert.throws(()=>upgradeKit(service,digest),/KIT_CHANGED/);
  const current=kitReview(tests);
  appendFileSync(join(template,'index.ts'),'\n// changed');
  assert.throws(()=>upgradeKit(service,current.digest),/KIT_CHANGED/);
  assert.deepEqual(manifest(kit),prior);
});

for(const interrupt of [false,true])test('kit update '+(interrupt?'blocks mixed files after a process exit':'rolls back both copies on write failure'),async t=>{
  const {service,tests,kit,dep,url,prior,kitReview,readSuiteLease}=await fixture(t,'copy');
  const {digest}=kitReview(tests);
  const child=spawnSync(process.execPath,['--input-type=module','-e',[
    "import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';",
    'const rename=fs.renameSync; let count=0;',
    'fs.renameSync=(src,dst)=>{if(src.startsWith('+JSON.stringify(dep)+')&&++count===2){',
    interrupt?'process.exit(77);':"throw Error('injected failure');",
    '}return rename(src,dst)};syncBuiltinESMExports();',
    'const {upgradeKit}=await import('+JSON.stringify(url)+');',
    'try{upgradeKit('+JSON.stringify(service)+','+JSON.stringify(digest)+')}catch(e){if(!e.message.startsWith("KIT_CHANGED"))throw e;process.exit(76)}'
  ].join('\n')],{encoding:'utf8'});
  assert.equal(child.status,interrupt?77:76,child.stderr);
  if(interrupt)assert.throws(()=>readSuiteLease(service,tests),/REUSE_UNCONFIRMED/);
  else{
    assert.deepEqual(manifest(kit),prior);
    assert.deepEqual(manifest(dep),prior);
    readSuiteLease(service,tests).close();
  }
});

test('a concurrent save is never overwritten, even between verification and publication',async t=>{
  const {service,tests,kit,prior,url,kitReview,readSuiteLease}=await fixture(t);
  const {digest}=kitReview(tests);
  const child=spawnSync(process.execPath,['--input-type=module','-e',[
    "import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';",
    'const rename=fs.renameSync;let count=0;',
    'fs.renameSync=(src,dst)=>{rename(src,dst);if(++count===2)fs.writeFileSync(src,"editor change")};',
    'syncBuiltinESMExports();const {upgradeKit}=await import('+JSON.stringify(url)+');',
    'try{upgradeKit('+JSON.stringify(service)+','+JSON.stringify(digest)+')}catch(e){if(!e.message.startsWith("REUSE_UNCONFIRMED"))throw e;process.exit(77)}'
  ].join('\n')],{encoding:'utf8'});
  assert.equal(child.status,77,child.stderr);
  const file=Object.keys(prior).sort()[1];
  assert.equal(readFileSync(join(kit,file),'utf8'),'editor change');
  const backup=readdirSync(kit).find(name=>name.startsWith(file+'.')&&name.endsWith('.previous'));
  assert.equal(hash(join(kit,backup)),prior[file]);
  assert.throws(()=>readSuiteLease(service,tests),/REUSE_UNCONFIRMED/);
});
