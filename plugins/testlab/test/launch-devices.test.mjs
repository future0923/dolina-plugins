import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate as tick} from 'node:timers/promises';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=name=>import(pathToFileURL(join(dist,name+'.mjs')));
const {Runs}=await load('runs');
const {catalog}=await load('catalog');
const {appCheck,discoverDevices}=await load('readiness');
const {readWorkspace}=await load('workspace');
const app='com.example.phone';
const phone=(id,state='device')=>({platform:'android',kind:'device',state,id,name:'Model'});
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tl-launch-device-')),project=join(root,'project');
  mkdirSync(project);
  writeFileSync(join(project,'playwright.config.ts'),'');
  writeFileSync(join(project,'case.spec.ts'),'// fixture');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'case',title:'Case',projects:['android','ios'],grep:'fixture'}]));
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{force:true,recursive:true});});
  const [{catalogKey}]=catalog(service).catalog;
  const options=(platform,refresh)=>readWorkspace(service,{section:'launchOptions',platform,refresh,catalogKey},true);
  const finish=async platform=>{
    for(let i=0;i<100;i++){
      await tick();
      const r=await options(platform,false);
      if(!r.checking)return r;
    }
    throw Error('device scan did not return');
  };
  const historical=id=>{
    const params={androidDevice:id,appId:app,catalogKey,environment:'fixture',projects:['android']};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run('history','request',JSON.stringify(params),'passed',1,'start','end');
    service.append('history',{kind:'device.target',platform:'android',device:id,appId:app,state:'installed'});
  };
  service.probeInstallation=async()=>({state:'installed'});
  service.inventory=()=>assert.fail('unexpected scan');
  return {service,options,finish,historical};
}

test('fresh dialog finds a first phone independently of a stalled companion and stale dashboard',async t=>{
  const {service,options,finish}=fixture(t);
  service.workspaceInventory={at:Date.now(),value:Promise.resolve({devices:[]})};
  const early=await options('all',false);
  assert.equal(early.split,true);
  assert.equal(early.checking,true);
  assert.deepEqual(early.targets,[]);
  let release;
  const ios=new Promise(resolve=>{release=resolve;});
  const scans=[];
  service.inventory=async ({platforms:[platform]})=>{
    scans.push(platform);
    return platform==='ios'?ios:{devices:[phone('new-phone')]};
  };
  assert.equal((await options('ios',true)).checking,true);
  assert.equal((await options('android',true)).checking,true);
  const [target]=(await finish('android')).targets;
  assert.equal(target.device,'new-phone');
  assert.equal(target.selected,false);
  assert.ok(target.unavailable);
  assert.equal((await options('ios',false)).checking,true);
  release({devices:[]});
  assert.deepEqual((await finish('ios')).targets,[]);
  assert.deepEqual(scans,['ios','android']);
});

test('opening picker checks changed inventory, authorization and installation without retargeting the case',async t=>{
  const {service,options,finish,historical}=fixture(t);
  historical('original');
  let devices=[phone('original')],installed=true;
  const probes=[];
  service.inventory=async()=>({devices});
  service.probeInstallation=async (d,appId)=>{
    probes.push(d.id);
    assert.equal(appId,app);
    return {state:installed?'installed':'missing'};
  };
  async function inspect() {
    await options('android',true);
    const r=await finish('android');
    assert.equal(r.environment,'fixture');
    return Object.fromEntries(r.targets.map(d=>[d.device,d]));
  }
  assert.equal((await inspect()).original.selected,true);
  devices=[phone('other'),phone('new','unauthorized')];
  const changed=await inspect();
  assert.equal(changed.original.unavailable,'离线');
  assert.equal(changed.other.selected,false);
  assert.equal(changed.other.unavailable,undefined);
  assert.equal(changed.new.unavailable,'设备未授权');
  assert.deepEqual(probes,['original','other']);
  assert.equal(service.db.prepare('SELECT 1 FROM devices WHERE key=?').get('android:new'),undefined);
  installed=false;
  devices=[phone('new')];
  assert.equal((await inspect()).new.unavailable,'应用未安装');
  installed=true;
  const next=await inspect();
  assert.equal(next.new.unavailable,undefined);
  assert.equal(next.new.selected,false);
  assert.deepEqual(probes,['original','other','new','new']);
});

test('app_check discovers only the requested OS and does not probe an unauthorized device',async t=>{
  const {service}=fixture(t);
  const rows=[phone('new-phone'),phone('locked','unauthorized')];
  service.inventory=async opts=>{
    assert.deepEqual(opts,{platforms:['android']});
    return {devices:rows};
  };
  service.probeInstallation=async d=>{assert.equal(d.id,'new-phone');return {state:'installed'};};
  const r=await appCheck(service,{platform:'android',app},'agent');
  assert.deepEqual(r.devices.map(d=>[d.device,d.state]),[['new-phone','installed'],['locked','unauthorized']]);
  service.inventory=async()=>{service.switching=true;return {devices:[phone('late')]};};
  await assert.rejects(discoverDevices(service,'android'),/工作副本已切换/);
  assert.equal(service.db.prepare('SELECT 1 FROM devices WHERE key=?').get('android:late'),undefined);
});

test('USB-only phone is diagnostic until ADB reports an authorized target',async t=>{
  const {service,options,finish,historical}=fixture(t);
  historical('prior');
  const advisory='检查 USB 调试';
  let devices=[];
  service.inventory=async()=>({devices});
  service.usbPhoneHints=async live=>live.length?[]:[{name:'USB phone',id:'usb-only',hint:advisory}];
  await options('android',true);
  const [blocked]=(await finish('android')).targets;
  assert.equal(blocked.unavailable,advisory);
  assert.equal(blocked.appId,undefined);
  assert.equal(blocked.selected,false);
  assert.equal(service.db.prepare('SELECT count(*) n FROM devices').get().n,0);
  devices=[phone('attached')];
  await options('android',true);
  const {targets}=await finish('android');
  assert.equal(targets.length,1);
  assert.equal(targets[0].device,'attached');
  assert.equal(targets[0].unavailable,undefined);
});

test('offline AVD is discovered by name and live transport does not create a second option',async t=>{
  const {service,options,finish,historical}=fixture(t);
  historical('Pixel');
  service.studioAvdHome=join(service.dir,'avds');
  mkdirSync(service.studioAvdHome);
  writeFileSync(join(service.studioAvdHome,'Pixel.ini'),'');
  service.inventory=async()=>({devices:[]});
  await options('android',true);
  const [offline]=(await finish('android')).targets;
  assert.equal(offline.unavailable,'离线');
  assert.equal(offline.physical,false);
  service.inventory=async()=>({devices:[{...phone('Pixel'),kind:'emulator',serial:'emulator-5554'}]});
  await options('android',true);
  const {targets}=await finish('android');
  assert.equal(targets.length,1);
  assert.equal(targets[0].device,'Pixel');
  assert.equal(targets[0].selected,true);
});

test('open Android picker reacts to ADB changes and idle watch reads do not repeat app probes',async t=>{
  const {service,finish,historical}=fixture(t);
  historical('phone');
  let notify,scans=0,probes=0,devices=[phone('phone')];
  service.watchAndroid=fn=>{notify=fn;return ()=>{};};
  service.inventory=async()=>{scans++;return {devices};};
  service.probeInstallation=async()=>{probes++;return {state:'installed'};};
  const [{catalogKey}]=catalog(service).catalog;
  const watch=refresh=>readWorkspace(service,{section:'launchOptions',catalogKey,platform:'android',watch:true,refresh},true);
  assert.equal((await watch(true)).checking,true);
  assert.equal((await finish('android')).targets[0].selected,true);
  for(let i=0;i<5;i++)assert.equal((await watch(false)).unchanged,true);
  assert.deepEqual([scans,probes],[1,1]);
  devices=[phone('other')];
  notify();
  assert.equal((await watch(false)).checking,true);
  const {targets}=await finish('android');
  assert.equal(targets.find(d=>d.device==='phone').unavailable,'离线');
  assert.equal(targets.find(d=>d.device==='other').selected,false);
  assert.deepEqual([scans,probes],[2,2]);
});

test('USB diagnostics and app availability are probed concurrently',async t=>{
  const {service,options,finish,historical}=fixture(t);
  historical('phone');
  let release,inspecting=false;
  service.inventory=async()=>({devices:[phone('phone')]});
  service.usbPhoneHints=()=>new Promise(resolve=>{release=resolve;});
  service.probeInstallation=async()=>{inspecting=true;return {state:'installed'};};
  await options('android',true);
  await tick();
  assert.equal(inspecting,true);
  release([]);
  assert.equal((await finish('android')).targets[0].selected,true);
});
