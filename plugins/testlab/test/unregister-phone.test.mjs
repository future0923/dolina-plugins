import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const {Runs}=await import(pathToFileURL(join(dist,'runs.mjs')));
const {deviceAction,deviceOptions,unregisterPhone,unregisterDevice,fleet}=await import(pathToFileURL(join(dist,'fleet.mjs')));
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

const simulators=[
  {platform:'ios',kind:'simulator',id:'fixture',name:'iPhone 17',state:'Shutdown'},
  {platform:'android',kind:'emulator',id:'fixture',name:'Pixel 7',state:'device',serial:'emulator-5554'}
];
for(const device of simulators) {
  const {platform,id,kind,serial}=device;
  const key=platform+':'+id;
  const ready=async()=>true;
  test(platform+' simulator removal only detaches this project and grants no ownership',async t=>{
    const [a,b]=fixture(t);
    try {
      for (const s of [a,b]) {
        s.inventory=async()=>({devices:[device],issues:[]});
        await deviceAction(s,{platform,id,action:'register'},true);
      }
      a.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run('old','request','{}','passed',1,'start','end');
      a.workspaceInventory={cached:true};
      a.inventory=async options=>{
        assert.deepEqual(options,{simulatorPlatforms:[platform]});
        return {devices:[device],issues:[]};
      };
      assert.deepEqual(await unregisterDevice(a,device,true,{ready}),{platform,id});
      assert.equal(a.workspaceInventory,undefined);
      assert.equal(lookup(a,platform),undefined);
      assert.ok(lookup(b,platform));
      assert.equal(a.db.prepare('SELECT state FROM runs WHERE id=?').get('old').state,'passed');
      await assert.rejects(unregisterDevice(a,device,true,{ready}),/未找到/);
      a.inventory=b.inventory;
      await deviceAction(a,{platform,id,action:'register'},true);
      assert.equal(a.db.prepare('SELECT managed FROM devices WHERE key=?').get(key).managed,0);
      if(platform==='ios') {
        const [card]=(await fleet(a,await a.inventory())).devices;
        assert.ok(!card.canReset&&!card.canDelete);
      }
    } finally {a.db.close();b.db.close();}
  });

  test(platform+' simulator checks gesture, identity, readiness, queue and both lock identities',async t=>{
    const [s,other]=fixture(t);
    try {
      s.inventory=async()=>({devices:[device],issues:[]});
      await deviceAction(s,{platform,id,action:'register'},true);
      const remove=()=>unregisterDevice(s,device,true,{ready});
      for(const gesture of [false,undefined,'true'])
        await assert.rejects(unregisterDevice(s,{...device,gesture:true},gesture),/确认/);
      await assert.rejects(unregisterDevice(s,{platform,id},true),/未找到/);
      await assert.rejects(unregisterDevice(s,{platform,id,kind:kind==='simulator'?'emulator':'simulator'},true),/无效/);
      for (const target of new Set([id,serial??id])) {
        const targetKey=platform+':'+target;
        const release=lockDevice(other,platform,target);
        try {await assert.rejects(remove(),/占用/);} finally {release();}
        s.network={key:targetKey};
        await assert.rejects(remove(),/停止/);
        s.network=null;
        for(const slots of [s.active,s.waiting]) {
          slots.set('job',{deviceIds:[targetKey]});
          await assert.rejects(remove(),/任务/);
          slots.clear();
        }
      }
      s.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run('pending','request',JSON.stringify({projects:[platform],[platform+'Device']:id}),'queued',process.pid,'start',null);
      await assert.rejects(remove(),/排队/);
      s.db.prepare("UPDATE runs SET ended='done',state='passed'").run();
      s.inventory=async()=>({devices:[],issues:[{platform}]});
      await assert.rejects(remove(),/状态/);
      s.inventory=async()=>({devices:[{...device,state:platform==='ios'?'Booted':'device'}],issues:[]});
      await assert.rejects(unregisterDevice(s,device,true,{ready:async()=>false}),/启动/);
      assert.ok(lookup(s,platform));
      s.simulatorStarts.clear();
      await remove();
    } finally {s.db.close();other.db.close();}
  });
}

test('detaching a managed simulator preserves ownership for existing registrations and later registration',async t=>{
  const [a,b]=fixture(t);
  try {
    const ios=simulators[0];
    const android={platform:'android',id:'TestLab_'+'a'.repeat(32),kind:'emulator',name:'Pixel 7',state:'offline'};
    const live={devices:[ios],issues:[]};
    a.inventory=b.inventory=async()=>live;
    await deviceAction(b,{...ios,action:'register'},true);
    for(const d of [ios,android]) {
      const key=d.platform+':'+d.id;
      a.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,1)').run(key,JSON.stringify(d));
      await unregisterDevice(a,d,true);
      assert.equal(a.db.prepare('SELECT key FROM devices WHERE key=?').get(key),undefined);
    }
    const [card]=(await fleet(b,live)).devices;
    assert.ok(card.canReset&&card.canDelete);
    mkdirSync(join(a.dir,'avd'));
    const ini=join(a.dir,'avd',android.id+'.ini');
    writeFileSync(ini,'target=android-36');
    assert.ok((await fleet(a,live)).candidates.some(d=>d.id===android.id));
    assert.ok((await deviceOptions(a)).options.some(d=>d.id===android.id));
    assert.ok(!(await deviceOptions(b)).options.some(d=>d.id===android.id));
    for(const d of [ios,android]) {
      await deviceAction(a,{...d,action:'register'},true);
      assert.equal(a.db.prepare('SELECT managed FROM devices WHERE key=?').get(d.platform+':'+d.id).managed,1);
    }
    assert.equal(readFileSync(ini,'utf8'),'target=android-36');
  } finally {a.db.close();b.db.close();}
});
