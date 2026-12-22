import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const {Runs}=await import(pathToFileURL(join(dist,'runs.mjs')));
const {deviceAction,unregisterPhone,fleet}=await import(pathToFileURL(join(dist,'fleet.mjs')));
const {lockDevice}=await import(pathToFileURL(join(dist,'device-lock.mjs')));

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'testlab-phone-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return ['a','b'].map(name=>{
    const project=join(root,name);
    mkdirSync(project);
    const service=new Runs(project,join(root,'data'));
    service.inventory=async()=>({devices:[],issues:[]});
    return service;
  });
}
const phone={id:'fixture',kind:'device',name:'Test phone',state:'device'};
const lookup=(s,platform)=>s.db.prepare('SELECT key FROM devices WHERE key=?').get(platform+':fixture');
for (const platform of ['android','ios']) {
  test(platform+' removal is per project, works offline and supports registering again',async t=>{
    const services=fixture(t);
    const [a,b]=services;
    try {
      const device={...phone,platform};
      const other=platform==='ios'?'android':'ios';
      const live={devices:[device,{...phone,platform:other}],issues:[]};
      const register={action:'register',platform,id:phone.id};
      for(const s of services) {
        s.inventory=async()=>live;
        await deviceAction(s,register,true);
      }
      await deviceAction(a,{...register,platform:other},true);
      a.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run('history','request','{}','passed',1,'start','end');
      a.workspaceInventory={last:live};
      a.inventory=()=>assert.fail('removal must not access a phone');
      assert.deepEqual(unregisterPhone(a,device,true),{id:phone.id,platform});
      assert.equal(a.workspaceInventory,undefined);
      assert.equal(lookup(a,platform),undefined);
      assert.ok(lookup(a,other));
      assert.ok(lookup(b,platform));
      assert.equal(a.db.prepare('SELECT state FROM runs WHERE id=?').get('history').state,'passed');
      assert.throws(()=>unregisterPhone(a,device,true),/未找到/);
      const after=await fleet(a,live);
      assert.ok(after.candidates.some(d=>d.id===phone.id&&d.platform===platform));
      a.inventory=async()=>live;
      await deviceAction(a,register,true);
      assert.ok(lookup(a,platform));
    } finally {for(const s of services)s.db.close();}
  });
}

test('rejects forged confirmation, wrong device kinds, active capture, queues and locks',async t=>{
  const [s,other]=fixture(t);
  try {
    const device={...phone,platform:'android',gesture:true};
    s.inventory=async()=>({devices:[device],issues:[]});
    await deviceAction(s,{...device,action:'register'},true);
    for(const gesture of [undefined,false,'true'])assert.throws(()=>unregisterPhone(s,device,gesture),/确认/);
    const key='android:fixture';
    s.network={key};
    assert.throws(()=>unregisterPhone(s,device,true),/停止/);
    s.network=null;
    for(const jobs of [s.waiting,s.active]) {
      jobs.set('job',{deviceIds:[key]});
      assert.throws(()=>unregisterPhone(s,device,true),/任务/);
      jobs.clear();
    }
    const unlock=lockDevice(other,'android',phone.id);
    try {assert.throws(()=>unregisterPhone(s,device,true),/占用/);} finally {unlock();}
    for(const changed of [{kind:'simulator'},{kind:'emulator'},{platform:'ios'},{id:'other'}]){
      s.db.prepare('UPDATE devices SET model=? WHERE key=?').run(JSON.stringify({...device,...changed}),key);
      assert.throws(()=>unregisterPhone(s,device,true),/未找到/);
      assert.ok(lookup(s,'android'));
    }
  } finally {s.db.close();other.db.close();}
});
