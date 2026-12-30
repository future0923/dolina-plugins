import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=name=>import(pathToFileURL(join(dist,name+'.mjs')));
const {selections,usesTestData}=await load('catalog');
const {Runs}=await load('runs');
const {readWorkspace}=await load('workspace');

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tl-restore-hint-'));
  const project=join(root,'project');
  const mobile=join(project,'tests','mobile');
  mkdirSync(mobile,{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),'');
  writeFileSync(join(mobile,'shared.ts'),`
    throw Error('never evaluate helper code during launch');
    export function apply(lab,mode) {
      return mode==='edit'?lab.withTestData(plan,write):lab.observe('read',true,'ui');
    }`);
  writeFileSync(join(mobile,'case.spec.ts'),`
    import {apply} from './shared';
    for(const mode of ['edit','read','inspect']) {
      const title=mode==='inspect'?'Inspect @inspect':mode==='edit'?'Update @update':'Read @read';
      test(title,async({lab})=>apply(lab,mode));
    }`);
  const service=new Runs(project,join(root,'data'));
  service.inventory=()=>assert.fail('unexpected device scan');
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  const save=declared=>{
    const projects=['android','ios'];
    writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([
      {id:'update',title:'Edit',projects,grep:'@update$',...(declared&&{restoreWrites:true})},
      {id:'read',title:'Read',projects,grep:'@read$'}
    ]));
    return Object.fromEntries(selections(service).map(({flow,catalogKey})=>[flow.id,catalogKey]));
  };
  return {service,mobile,save};
}

test('a shared writer requests one-time consent only on the declared tagged flow',async t=>{
  const {service,save}=fixture(t);
  const options=catalogKey=>readWorkspace(service,{section:'launchOptions',platform:'all',refresh:false,catalogKey},true);
  const old=save(false);
  assert.equal((await options(old.update)).testData,false);
  const keys=save(true);
  assert.throws(()=>usesTestData(service,old.update),/用例已变化/);
  assert.equal((await options(keys.update)).testData,true);
  assert.equal((await options(keys.read)).testData,false);
  const args={requestId:'edit',catalogLaunch:true,catalogKey:keys.update,environment:'local',
    projects:['android'],androidDevice:'test-phone',appIds:{android:'org.example.app'}};
  const click=change=>service.start({...args,...change},undefined,undefined,undefined,undefined,
    undefined,undefined,undefined,true);
  assert.throws(()=>click({}),/WRITE_NOT_AUTHORIZED/);
  assert.throws(()=>click({allowTestData:false}),/WRITE_NOT_AUTHORIZED/);
  assert.throws(()=>service.start({...args,allowTestData:true}),/WRITE_SCOPE_INVALID/);
  assert.throws(()=>click({catalogKey:keys.read,allowTestData:true}),/WRITE_SCOPE_INVALID/);
  assert.equal(service.list().length,0);
});

test('a stale or ambiguous tag cannot trigger a declared restore prompt',t=>{
  const {service,mobile,save}=fixture(t);
  const spec=join(mobile,'case.spec.ts');
  const sample="test('Update @update',async({lab})=>apply(lab,'edit'));";
  const hint=()=>usesTestData(service,save(true).update);
  writeFileSync(spec,"test('Update @update-other',()=>{});");
  assert.equal(hint(),false);
  writeFileSync(spec,sample+sample);
  assert.equal(hint(),false);
  writeFileSync(spec,sample);
  assert.equal(hint(),true);
  writeFileSync(join(mobile,'duplicate.spec.ts'),sample);
  assert.equal(hint(),false);
});
