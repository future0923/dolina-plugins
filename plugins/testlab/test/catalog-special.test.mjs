import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,cpSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {Runs}=await load('runs');
const {readWorkspace}=await load('workspace');
const {selectCase}=await load('catalog');
const {readSuite}=await load('team-files');
const daily={id:'save',title:'Example',projects:['ios','android'],grep:'@save$',requiredChecks:['saved']};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'testlab-special-'));
  const root=join(dir,'tests');
  cpSync(join(plugin,'templates/project'),root,{recursive:true});
  const service=new Runs(root,join(dir,'store'));
  t.after(()=>{service.db.close();rmSync(dir,{force:true,recursive:true});});
  const write=rows=>writeFileSync(join(root,'testlab.flows.json'),JSON.stringify(rows));
  return {root,write,service};
}

test('daily and special selections keep independent keys and original scopes even with identical names',async t=>{
  const {write,service}=fixture(t);
  const extra={...daily,id:'check',special:true,projects:['ios'],grep:'@check$'};
  write([daily,extra]);
  const entries=async section=>(await readWorkspace(service,{section})).catalog;
  const ordinary=await entries('overview'),special=await entries('special');
  assert.deepEqual(ordinary.map(x=>x.id),['save']);
  assert.deepEqual(await entries('open'),ordinary);
  assert.deepEqual(special.map(x=>x.id),['check']);
  assert.notEqual(special[0].catalogKey,ordinary[0].catalogKey);
  assert.equal(selectCase(service,undefined,ordinary[0].catalogKey,['ios']).grep,'@save$');
  assert.equal(selectCase(service,undefined,special[0].catalogKey,['ios']).grep,'@check$');
  assert.throws(()=>selectCase(service,undefined,special[0].catalogKey,['android']));
  write([{...daily,special:true},extra]);
  assert.deepEqual(await entries('overview'),[]);
  assert.equal((await entries('special')).length,2);
  assert.throws(()=>selectCase(service,undefined,ordinary[0].catalogKey,['ios']));
});

test('invalid special or restore flags cannot change the list or authorize wider write selection',t=>{
  const {write,root}=fixture(t);
  for(const options of [{special:1},{restoreWrites:'true'},{restoreWrites:true,retries:1},
      {restoreWrites:true,repeat:2},{restoreWrites:true,projects:['api']},{restoreWrites:true,grep:'@save.*'}]){
    write([{...daily,...options}]);
    assert.throws(()=>readSuite(root),/布尔值|精确标签/);
  }
  write([{...daily,restoreWrites:true}]);
  assert.equal(readSuite(root).flows[0].restoreWrites,true);
});
