import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

const load=name=>import(pathToFileURL(resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist',name+'.mjs')));
const {Runs}=await load('runs');
const {syncDevices,studioAvds}=await load('device-catalog');
const {devicePreview,deviceAction,fleet,unregisterPhone,unregisterDevice}=await load('fleet');
const {lockDevice}=await load('device-lock');
const {stableAndroid}=await load('android-fleet');
const phone={platform:'android',kind:'device',name:'Example',id:'test-phone',state:'device'};
const scan=(...devices)=>({devices,issues:[]});
function setup(t) {
  const base=mkdtempSync(join(tmpdir(),'tl-catalog-'));
  const profile=join(base,'profile');
  const services=[];
  function open(name,folder=profile) {
    const dir=join(base,name);
    mkdirSync(dir,{recursive:true});
    const service=new Runs(dir,folder);
    service.inventory=async()=>scan();
    services.push(service);
    return service;
  }
  t.after(()=>{
    for(const s of services)s.db.close();
    rmSync(base,{recursive:true,force:true});
  });
  return {base,profile,open,a:open('first'),b:open('second')};
}
const key=d=>d.platform+':'+d.id;
const row=(s,d)=>s.db.prepare('SELECT * FROM devices WHERE key=?').get(key(d));
function legacy(s,d,managed=0) {
  s.db.prepare('INSERT INTO devices(key,model,managed,build,preview,captured) VALUES(?,?,?,?,?,?)')
    .run(key(d),JSON.stringify(d),managed,'private.apk','private-image',123);
}

test('legacy devices and new online phones are shared only inside this profile without copying session fields',async t=>{
  const {a,b,base,open,profile}=setup(t);
  const ios={platform:'ios',kind:'device',id:'fixture',name:'Private Name',marketingName:'iPhone 17',state:'device'};
  legacy(a,{...ios,appId:'private.example',token:'confidential',serial:'private-serial'});
  const other=open('other',join(base,'other-profile'));
  syncDevices(b);
  assert.deepEqual({...row(b,ios),model:JSON.parse(row(b,ios).model)},{
    key:key(ios),model:{platform:'ios',id:'fixture',name:'iPhone 17',marketingName:'iPhone 17',kind:'device',automatic:true},
    managed:0,build:null,preview:null,captured:null});
  assert.equal(row(a,ios).preview,'private-image');
  syncDevices(other);
  assert.equal(row(other,ios),undefined);
  const initial=await fleet(a,scan(phone),{platform:'android'});
  assert.deepEqual(initial.devices.map(d=>d.state),['idle']);
  const disconnected=await fleet(b,scan(),{platform:'android'});
  assert.deepEqual(disconnected.devices.map(d=>[d.id,d.state]),[[phone.id,'offline']]);
  const content=readFileSync(join(profile,'device-catalog.sqlite')).toString();
  assert.doesNotMatch(content,/Private Name|confidential|private-|private\.|\.apk/);
});

test('untrusted USB states stay ephemeral and update without changing device identity',async t=>{
  const {a,b}=setup(t);
  for(const state of ['unauthorized','no permissions']) {
    const input={...phone,state};
    const list=await fleet(a,scan(input),{platform:'android'});
    assert.equal(list.devices[0].state,state.replace(' ','-'));
    assert.ok(list.devices[0].note);
    assert.equal(list.devices[0].canStart,false);
    assert.ok(!list.candidates.some(d=>d.id===phone.id));
    assert.ok(!row(a,phone));
    syncDevices(b);
    assert.ok(!row(b,phone));
    a.inventory=async()=>scan(input);
    await assert.rejects(deviceAction(a,{...input,action:'register'},true),/调试|权限/);
  }
  const ready=await fleet(a,scan(phone),{platform:'android'});
  assert.equal(ready.devices[0].state,'idle');
  const revoked=await fleet(a,scan({...phone,state:'unauthorized'}),{platform:'android'});
  assert.deepEqual(revoked.devices.map(d=>d.state),['unauthorized']);
});

test('platform-specific reads, busy state, preview suppression and hidden preferences remain independent',async t=>{
  const {a,b}=setup(t);
  const sim={platform:'ios',id:'test-ios',kind:'simulator',state:'Shutdown',name:'Example'};
  const list=await fleet(a,scan(phone,sim),{platform:'android'});
  assert.deepEqual(list.devices.map(d=>d.platform),['android']);
  assert.ok(!row(a,sim));
  const scanPhone=async options=>{
    assert.deepEqual(options,{platforms:['android']});
    return scan(phone);
  };
  const release=lockDevice(b,'android',phone.id);
  try {
    assert.equal((await fleet(a,scan(phone))).devices[0].state,'busy');
    await assert.rejects(devicePreview(a,phone,true,scanPhone,()=>assert.fail('busy phone must not be captured')),/占用/);
  } finally {release();}
  assert.deepEqual(await devicePreview(a,phone,true,scanPhone,async()=>'frame'),{preview:'frame'});
  assert.equal(row(a,phone).preview,null);
  unregisterPhone(a,phone,true);
  for(let i=0;i<2;i++) {
    const hidden=await fleet(a,scan(phone));
    assert.ok(hidden.candidates.some(d=>d.id===phone.id));
    assert.ok(!row(a,phone));
  }
  syncDevices(b);
  assert.ok(row(b,phone));
  a.inventory=async()=>scan(phone);
  await deviceAction(a,{...phone,action:'register'},true);
  assert.ok(row(a,phone));
});

test('Android Studio AVD discovery and startup use the original home and stable AVD identity',async t=>{
  const {a,b,base}=setup(t);
  const home=join(base,'studio home');
  mkdirSync(home);
  a.studioAvdHome=home;
  const id='Studio_Demo';
  const d={kind:'emulator',platform:'android',id};
  for(const file of [id+'.ini','emulator-5554.ini','bad name.ini','readme.txt'])writeFileSync(join(home,file),'target=android-34');
  assert.deepEqual((await studioAvds(a)).ids,[id]);
  assert.deepEqual((await studioAvds(b)).ids,[]);
  const android=()=>fleet(a,scan(),{platform:'android'});
  const [card]=(await android()).devices;
  assert.equal(card.id,id);
  assert.equal(card.canStart,true);
  assert.equal(card.managed,false);
  const release=lockDevice(b,'android',id);
  const start=bootAvd=>deviceAction(a,{...d,action:'start'},true,{bootAvd});
  try {
    assert.equal((await android()).devices[0].canStart,false);
    await assert.rejects(start(()=>assert.fail('locked')),/占用/);
  } finally {release();}
  await assert.rejects(start(()=>{throw Error('fake spawn failure');}),/fake spawn failure/);
  let count=0;
  await start(async(name,location)=>{
    assert.equal(name,id);
    assert.deepEqual(location,{studio:home});
    count++;
  });
  await assert.rejects(start(()=>assert.fail('repeated launch')),/正在启动/);
  b.studioAvdHome=home;
  const peer=await fleet(b,scan(),{platform:'android'});
  assert.equal(peer.devices[0].state,'booting');
  await assert.rejects(deviceAction(b,{...d,action:'start'},true,{bootAvd:()=>assert.fail('concurrent launch')}),/正在启动/);
  assert.equal(count,1);
  assert.equal(readFileSync(join(home,id+'.ini'),'utf8'),'target=android-34');
  for(const port of [5554,5580]) {
    const [live]=await stableAndroid([{...d,id:'emulator-'+port,state:'device'}],[],async()=>({stdout:id}));
    syncDevices(b,[live]);
    assert.equal(b.avdStarts.size,0);
    assert.doesNotMatch(row(b,d).model,/emulator-\d+/);
  }
  assert.equal(b.db.prepare('SELECT count(*) AS n FROM devices').get().n,1);
  assert.equal(b.runTargets(['android']).pending.length,0);
});

test('a managed AVD starts in its owning profile directory while duplicate homes block startup',async t=>{
  const {a,b,base}=setup(t);
  const id='TestLab_'+'1'.repeat(32);
  const d={kind:'emulator',platform:'android',id,name:'Pixel',state:'offline'};
  legacy(a,d,1);
  const home=join(a.dir,'avd');
  mkdirSync(home);
  writeFileSync(join(home,id+'.ini'),'target=android-34');
  const read=async()=> (await fleet(b,scan(),{platform:'android'})).devices[0];
  assert.equal((await read()).canStart,true);
  assert.equal(row(b,d).managed,0);
  const start=bootAvd=>deviceAction(b,{...d,action:'start'},true,{bootAvd});
  b.studioAvdHome=base;
  writeFileSync(join(base,id+'.ini'),'duplicate');
  assert.equal((await read()).canStart,false);
  await assert.rejects(start(()=>assert.fail('ambiguous')),/原始目录/);
  delete b.studioAvdHome;
  await start(async(name,location)=>{
    assert.equal(name,id);
    assert.deepEqual(location,{project:a.dir});
  });
});

test('auto-discovery does not grant erasure rights or force simulator registration after detach',async t=>{
  const {a,b}=setup(t);
  const d={id:randomUUID(),name:'Phone',platform:'ios',kind:'simulator',state:'Shutdown'};
  legacy(a,d,1);
  const scanSim=async()=>scan(d);
  b.inventory=scanSim;
  const [card]=(await fleet(b,scan(d),{platform:'ios'})).devices;
  assert.equal(card.canStart,true);
  assert.ok(!card.managed&&!card.canDelete&&!card.canReset);
  await assert.rejects(deviceAction(b,{...d,action:'reset'},true,{scan:scanSim,execute:()=>assert.fail('erase')}),/仅可操作/);
  await unregisterDevice(b,d,true);
  assert.ok(!(await fleet(b,scan(d),{platform:'ios'})).devices.length);
  assert.equal(row(a,d).managed,1);
});

test('another catalog writer cannot stall discovery or lose a pending live phone',t=>{
  const {a,b,profile}=setup(t);
  syncDevices(a);
  const other=new DatabaseSync(join(profile,'device-catalog.sqlite'));
  try {
    other.exec('BEGIN IMMEDIATE');
    const started=performance.now();
    syncDevices(a,[phone]);
    assert.ok(performance.now()-started<300);
    assert.ok(row(a,phone));
  } finally {other.close();}
  syncDevices(a);
  syncDevices(b);
  assert.ok(row(b,phone));
});

test('a full Xcode inventory does not register shutdown templates or restore old automatic cards',async t=>{
  const {a,b,open}=setup(t);
  const sims=Array.from({length:21},(_,i)=>({
    platform:'ios',kind:'simulator',id:randomUUID(),name:'Phone '+i,state:'Shutdown'
  }));
  const [manual,old,active]=sims;
  legacy(a,manual);
  legacy(a,{...old,automatic:true});
  const ios=devices=>fleet(a,scan(...devices),{platform:'ios'});
  syncDevices(a,[],[{platform:'ios'}],'ios');
  assert.ok(row(a,old),'a failed probe cannot remove a card');
  await fleet(a,scan(phone),{platform:'android'});
  assert.ok(row(a,old));
  const first=await ios(sims);
  assert.deepEqual(first.devices.map(d=>d.id),[manual.id]);
  assert.equal(first.candidates.length,21);
  assert.equal(row(a,old),undefined);
  assert.equal((await fleet(b,scan(...sims),{platform:'ios'})).devices.length,0);
  syncDevices(a,[{...active,state:'Booted'}],[],'ios');
  assert.ok(row(a,active));
  await ios(sims);
  assert.ok(!row(a,active));
  a.inventory=async()=>scan(...sims);
  await deviceAction(a,{...old,action:'register'},true);
  assert.deepEqual((await ios(sims)).devices.map(d=>d.id),[manual.id,old.id]);
  await unregisterDevice(a,old,true);
  syncDevices(a,[{...old,state:'Booted'}],[],'ios');
  assert.ok(!row(a,old));
  const restarted=open('first');
  assert.deepEqual((await fleet(restarted,scan(...sims),{platform:'ios'})).devices.map(d=>d.id),[manual.id]);
});

test('explicitly registering an automatic simulator survives shutdown and preserves metadata',async t=>{
  const {a}=setup(t);
  const sim={platform:'ios',kind:'simulator',id:randomUUID(),name:'Phone',state:'Booted'};
  legacy(a,{...sim,automatic:true});
  a.inventory=async()=>scan(sim);
  await deviceAction(a,{...sim,action:'register'},true);
  syncDevices(a,[{...sim,state:'Shutdown'}],[],'ios');
  assert.ok(!JSON.parse(row(a,sim).model).automatic);
  assert.equal(row(a,sim).build,'private.apk');
  assert.equal(row(a,sim).managed,0);
});

test('a removed phone does not return as a temporary unauthorized device',async t=>{
  const {a}=setup(t);
  syncDevices(a,[phone]);
  unregisterPhone(a,phone,true);
  assert.deepEqual((await fleet(a,scan({...phone,state:'unauthorized'}))).devices,[]);
});

test('deleted Studio AVD disappears after a complete scan without losing a manual AVD or a phone',async t=>{
  const {a,base}=setup(t);
  const home=join(base,'avds');
  mkdirSync(home);
  a.studioAvdHome=home;
  const avd={platform:'android',kind:'emulator',id:'old',name:'old',state:'offline'};
  const keep={...avd,id:'manual'};
  legacy(a,keep);
  writeFileSync(join(home,'old.ini'),'target=android-34');
  await fleet(a,scan(phone),{platform:'android'});
  assert.ok(row(a,avd));
  rmSync(join(home,'old.ini'));
  await fleet(a,{devices:[],issues:[{platform:'android'}]},{platform:'android'});
  assert.ok(row(a,avd));
  for(let i=0;i<3;i++) {
    const result=await fleet(a,scan(phone),{platform:'android'});
    assert.deepEqual(result.devices.map(d=>d.id),[keep.id,phone.id]);
    assert.ok(!row(a,avd));
  }
});
