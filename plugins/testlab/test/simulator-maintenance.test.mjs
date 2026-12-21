import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {lockDevice} from '../packages/plugin/dist/device-lock.mjs';
import {fleet,deviceAction,deleteSimulator} from '../packages/plugin/dist/fleet.mjs';
import {mutation} from '../packages/plugin/dist/writer.mjs';

function fixture(t, managed = 1) {
  const root = mkdtempSync(join(tmpdir(),'lab-maintenance-'));
  const id = randomUUID(), key = 'ios:'+id;
  const live = {platform:'ios',kind:'simulator',name:'Test Lab · Example',id,state:'Shutdown'};
  const [a,b] = ['creator','borrower'].map((name,i) => {
    const project = join(root,name);
    mkdirSync(project);
    const s = new Runs(project,join(root,'profile'));
    mutation(s.db,'register').run(key, JSON.stringify(live),i ? 0 : managed);
    mutation(s.db,'install').run('old.app',key);
    mutation(s.db,'preview').run('old',Date.now(),key);
    return s;
  });
  t.after(()=>{a.db.close(); b.db.close(); rmSync(root,{recursive:true,force:true});});
  const log = [];
  const deps = {scan:async()=>({devices:[live]}), ready:async()=>true, execute:async(op, serial)=>{
    assert.equal(serial,id);
    log.push(op);
  }};
  const row = s=>s.db.prepare('SELECT * FROM devices WHERE key=?').get(key);
  const list = async s=>(await fleet(s,await deps.scan())).devices;
  const reset = ()=>deviceAction(b,{action:'reset',platform:'ios',id},true,deps);
  const remove = ()=>deleteSimulator(b,id,true,deps);
  return {a,b,live,id,key,log,deps,row,list,reset,remove};
}

test('shutdown simulator reset from a second project retains ownership and clears both caches',async t=>{
  const {a,b,list,row,reset,log} = fixture(t);
  const [card] = await list(b);
  assert.equal(card.state,'offline');
  assert.ok(card.canReset && card.canDelete && card.managed);
  await reset();
  assert.deepEqual(log,['erase','boot']);
  await list(a);
  for (const s of [a,b]) {
    assert.equal(row(s).preview,null);
    assert.equal(row(s).build,null);
    assert.equal(row(s).captured,null);
  }
  assert.equal(row(a).managed,1);
  assert.equal(row(b).managed,0);
});

test('only the dedicated UI action deletes, including in the offline owner project',async t=>{
  const {a,b,id,deps,live,row,list,remove,log} = fixture(t);
  live.state='Booted';
  await assert.rejects(deleteSimulator(b,id,false,deps),/确认/);
  await assert.rejects(deviceAction(b,{action:'delete',platform:'ios',id},true,deps),/确认/);
  await remove();
  assert.deepEqual(log,['shutdown','delete']);
  assert.equal(row(b),undefined);
  assert.deepEqual(await list(a),[]);
  assert.equal(row(a),undefined);
  assert.equal(a.db.prepare('SELECT count(*) n FROM runs').get().n,0);
});

test('lookalikes, physical iPhones, starting and missing simulators cannot be erased',async t=>{
  const other = fixture(t,0);
  const [card] = await other.list(other.b);
  assert.ok(!card.canDelete && !card.canReset);
  await assert.rejects(other.reset(),/仅可操作/);
  await assert.rejects(other.remove(),/仅可操作/);
  const {live,remove,reset,deps,log} = fixture(t);
  live.state='Booting';
  await assert.rejects(remove(),/仅可操作/);
  live.kind='device';
  await assert.rejects(reset(),/不存在/);
  deps.scan=async()=>({devices:[]});
  await assert.rejects(remove(),/不存在/);
  assert.deepEqual([...log,...other.log],[]);
});

test('another project lock or queued use blocks maintenance even after confirmation',async t=>{
  const {a,b,id,list,remove,reset,log} = fixture(t);
  const release = lockDevice(a,'ios',id);
  try {
    const [card] = await list(b);
    assert.equal(card.state,'busy');
    assert.ok(!card.canDelete && !card.canReset);
    await assert.rejects(remove(),/占用/);
    await assert.rejects(reset(),/占用/);
  } finally { release(); }
  mutation(a.db,'start').run(randomUUID(),randomUUID(),JSON.stringify({projects:['ios'],iosDevice:id}),'queued',process.pid,new Date().toISOString());
  await assert.rejects(remove(),/排队/);
  assert.deepEqual(log,[]);
});

test('simctl failure retains registration, retry succeeds from shutdown',async t=>{
  const {a,b,row,list,remove,deps} = fixture(t);
  const execute = deps.execute;
  deps.execute = async()=>{throw Error('simctl failed');};
  await assert.rejects(remove(),/simctl failed/);
  assert.ok(row(a) && row(b));
  assert.equal((await list(b))[0].canDelete,true);
  deps.execute = execute;
  await remove();
  assert.deepEqual(await list(a),[]);
});

test('failed reboot still invalidates metadata and permits retry',async t=>{
  const {a,b,row,list,live,reset,deps} = fixture(t);
  live.state='Booted';
  deps.execute=async op=>{if(op==='boot')throw Error('boot');};
  await assert.rejects(reset(),/数据已清空/);
  live.state='Shutdown';
  assert.ok((await list(a))[0].canReset);
  assert.equal(row(a).build,null);
  assert.equal(row(b).build,null);
});
