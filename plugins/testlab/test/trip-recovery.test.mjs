import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {cpSync,symlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
let kit=join(plugin,'templates/project/kit');
if(process.env.TESTLAB_STAGED_PLUGIN) {
  const dir=mkdtempSync(join(tmpdir(),'tl-recovery-kit-'));
  test.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(kit,join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'junction');
  kit=join(dir,'kit');
}
const {inspectTripRecovery}=await import(pathToFileURL(join(kit,'index.ts')));
const {tripJournal,pendingTrip,beginTripCleanup}=await import(pathToFileURL(join(plugin,'dist/unattended.mjs')));

const frame=(group,ids,settled)=>({group,ids,complete:true,fresh:true,empty:!ids.length,settled});
const before=['a','b','a'];
const target='private-id';
function fixture(t) {
  const db=new DatabaseSync(':memory:'),store={db,schema:'main'};
  t.after(()=>db.close());
  const journal=tripJournal(store,'run','owner');
  for(const f of [frame('one',before),frame('two',[])])
    journal.record({...f,kind:'baseline',checks:[1,2,3].map(n=>f.group+n)},false);
  journal.begin();
  const original=()=>{
    const {events,salt}=pendingTrip(store,'run');
    return {events,key:(group,id)=>createHmac('sha256',salt).update(JSON.stringify([group,id])).digest('hex')};
  };
  const act=(action,outcome='returned',group='one',phase='business')=>{
    const item={group,action,phase,target};
    journal.record({...item,kind:'intent'},true);
    if(outcome!=='missing')journal.record({...item,kind:'receipt',outcome},true);
  };
  const read=(ids,settled,second=[])=>inspectTripRecovery(original(),[frame('two',second,settled),frame('one',ids,settled)]);
  return {original,act,read,observe:event=>journal.record({...event,group:'one',target,label:'item'},true),
    cleanup:()=>beginTripCleanup(store,'run')};
}

test('private recovery compares whole groups with multiplicity and returns only one eligible candidate',t=>{
  const {act,read}=fixture(t);
  assert.deepEqual(read(['a','a','b']),{status:'restored'});
  assert.deepEqual(read([...before,target]),{status:'conflict'});
  act('add');
  assert.deepEqual(read(['a',target,'a','b']),{status:'candidate',group:'one',target});
  for(const ids of [[...before,target,target],['a','b',target],['a','b','b',target],[...before,'other']])
    assert.deepEqual(read(ids,true),{status:'conflict'});
  assert.deepEqual(read([...before,target],true,['external']),{status:'conflict'});
  act('add','returned','two');
  assert.deepEqual(read([...before,target],true,[target]),{status:'conflict'});
  assert.deepEqual(read([...before,target],true),{status:'conflict'});
});

test('missing and unknown receipts need independent settlement, including an unchanged original list',t=>{
  for(const outcome of ['unknown','missing','returned']) {
    const {act,read}=fixture(t);
    act('add',outcome);
    const pending={status:'pending',group:'one',action:'add'};
    assert.deepEqual(read(before),pending);
    if(outcome!=='returned')assert.deepEqual(read([...before,target]),pending);
    assert.deepEqual(read(before,true),{status:'restored'});
    assert.deepEqual(read([...before,target],true),{status:'candidate',group:'one',target});
  }
});

test('any business or cleanup removal intent permanently rules out another candidate',t=>{
  for(const outcome of ['unknown','missing','returned','cleanup']) {
    const {act,read,cleanup}=fixture(t);
    act('add');
    if(outcome==='cleanup')cleanup();
    else act('remove',outcome);
    const pending={status:'pending',group:'one',action:'remove'};
    assert.deepEqual(read([...before,target]),pending);
    assert.deepEqual(read([...before,target],true),{status:'conflict'});
    if(outcome!=='returned')assert.deepEqual(read(before),pending);
    assert.deepEqual(read(before,true),{status:'restored'});
  }
});

test('normal business observations remain readable but cannot stand in for a missing removal intent',t=>{
  const {original,act,read,observe}=fixture(t);
  act('add');
  observe({kind:'added',ids:[...before,target],empty:false});
  observe({kind:'detail',expectedTarget:target});
  assert.equal(read([...before,target]).status,'candidate');
  act('remove');
  observe({kind:'removed',ids:before,empty:false});
  observe({kind:'verified',ids:before,empty:false});
  assert.deepEqual(read(before),{status:'restored'});
  const broken=original();
  broken.events=broken.events.filter(e=>e.action!=='remove').map((e,i)=>({...e,seq:i+1}));
  assert.deepEqual(inspectTripRecovery(broken,[frame('one',[...before,target]),frame('two',[])]),{status:'incomplete'});
});

test('no positive conclusion on missing, duplicate, stale, empty-placeholder or malformed evidence',t=>{
  const {original,act}=fixture(t);
  act('add');
  const one=frame('one',[...before,target],true),two=frame('two',[],true);
  const inspect=(o=original(),frames=[one,two])=>assert.deepEqual(inspectTripRecovery(o,frames),{status:'incomplete'});
  inspect(null);
  inspect({...original(),key(){throw Error('private');}});
  for(const frames of [[],[one],[one,one],[one,two,two],[one,{...two,empty:false}],[one,{...two,group:'other'}],
    [{...one,complete:false},two],[{...one,fresh:false},two],[{...one,ids:['']},two]])inspect(original(),frames);
  for(const edit of [e=>e.shift(),e=>e[1].group='one',e=>e[2].seq=1,e=>e[3].target='different',
    e=>e[3].action='remove',e=>e[2].target=e[0].ids[0],e=>e.push({...e[2],seq:5})]){
    const o=original();
    edit(o.events);
    inspect(o);
  }
});
