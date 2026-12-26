import {test} from 'node:test';
import assert from 'node:assert/strict';
import subprocess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

// Keep the actual service, inventory, Android identity checks and SQLite reads.
// Substitute platform commands before the modules capture promisified execFile.
const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const sdk=mkdtempSync(join(tmpdir(),'tl-test-sdk-'));
const original=subprocess.execFile, home=process.env.ANDROID_HOME;
let commands,workspace,Runs;
try {
  process.env.ANDROID_HOME=sdk;
  subprocess.execFile=Object.assign(()=>assert.fail('unexpected command'),{
    [promisify.custom]:(...args)=>commands(...args),
  });
  syncBuiltinESMExports();
  ({Runs}=await import(pathToFileURL(join(dist,'runs.mjs'))));
  ({workspace}=await import(pathToFileURL(join(dist,'workspace.mjs'))));
} finally {
  subprocess.execFile=original;
  syncBuiltinESMExports();
  if(home===undefined)delete process.env.ANDROID_HOME;
  else process.env.ANDROID_HOME=home;
  rmSync(sdk,{recursive:true,force:true});
}

const emu={platform:'android',kind:'emulator',id:'Test_AVD',name:'Android'};
const ios={platform:'ios',kind:'simulator',id:'ios-sim',name:'iPhone',state:'Shutdown'};
function fixture(t,device=emu) {
  const root=mkdtempSync(join(tmpdir(),'tl-fleet-test-'));
  const service=new Runs(root,join(root,'storage'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  service.db.prepare('INSERT INTO devices(key,model,managed,preview,captured) VALUES(?,?,?,?,?)')
    .run(device.platform+':'+device.id,JSON.stringify(device),1,'cached',Date.now());
  const probe={scans:0,captures:0};
  commands=async (_,args,{signal})=>{
    if(args[0]==='devices'){
      probe.scans++;
      return {stdout:'List of devices attached\nemulator-5554 device model:Android\n'};
    }
    if(args[0]==='devicectl'){
      writeFileSync(args.at(-1),JSON.stringify({result:{devices:[]}}));
      return {stdout:'',stderr:''};
    }
    if(args[0]==='simctl'&&args[1]==='list') {
      if(probe.ios)return probe.ios(signal);
      return {stdout:JSON.stringify({devices:{'runtime.iOS-18':[{...ios,udid:ios.id}]}})};
    }
    if(args.at(-1)==='ro.boot.qemu.avd_name')return {stdout:emu.id};
    if(args.at(-1)==='sys.boot_completed')return {stdout:'1'};
    if(args[3]==='screencap'){
      probe.captures++;
      return probe.capture(signal);
    }
    throw Error('unexpected external command');
  };
  const read=(section='deviceStatus',refresh=false)=>workspace(service,{section,refresh});
  const refresh=async()=>{
    assert.deepEqual(await read('deviceStatus',true),{pending:true});
    return service.workspaceInventory;
  };
  return {service,probe,read,refresh};
}

test('a delayed poll collects the original completed scan once, without restarting at 30 seconds',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {probe,read,refresh}=fixture(t);
  await (await refresh()).pending;
  t.mock.timers.tick(30_001);
  const poll=await read();
  assert.equal(probe.scans,1);
  assert.equal(poll.devices[0].state,'idle');
  assert.equal(poll.fleetTiming.ageMs,30_001);
  assert.equal(poll.fleetTiming.stale,true);
  assert.equal((await read('open')).hasDevices,false);
  await (await refresh()).pending;
  assert.equal((await read()).fleetTiming.stale,false);
  assert.equal(probe.scans,2);
});

test('one shared refresh keeps recent cards visible, aborts a slow platform, and ignores late answers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {probe,read,refresh,service}=fixture(t);
  await (await refresh()).pending;
  const first=await read();
  const delayed=Promise.withResolvers();
  let iosSignal;
  probe.ios=signal=>{iosSignal=signal;return delayed.promise;};
  const scan=await refresh();
  assert.equal(await refresh(),scan);
  assert.deepEqual(await read(),{pending:true});
  assert.deepEqual((await read('open')).devices,first.devices);
  assert.equal(iosSignal.aborted,false);
  t.mock.timers.tick(3501);
  await scan.pending;
  assert.equal(iosSignal.aborted,true);
  const current=await read();
  assert.equal(probe.scans,2);
  assert.equal(current.devices[0].state,'idle');
  assert.deepEqual(current.issues.map(i=>i.platform),['ios']);
  assert.equal(current.fleetTiming.stages.simctl.timeouts,1);
  assert.equal(current.fleetTiming.stages.adb.timeouts,0);
  assert.equal(current.fleetTiming.stages.avdName.count,1);
  assert.doesNotMatch(JSON.stringify(current.fleetTiming),/emulator-|ios-sim|Test_AVD|cached/);
  delayed.resolve({stdout:JSON.stringify({devices:{'runtime.iOS-18':[{name:'Late',udid:'late'}]}})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!(await scan.value).devices.some(d=>d.id==='late'));
  assert.ok(!(await read()).candidates.some(d=>d.id==='late'));
  service.storageRevision=(service.storageRevision??0)+1;
  assert.equal((await read('open')).hasDevices,false);
});

test('an unresponsive simulator preview does not stall status or replace a cached frame',async t=>{
  const {service,probe,read,refresh}=fixture(t);
  service.db.exec('UPDATE devices SET captured=1');
  const late=Promise.withResolvers();
  let active;
  probe.capture=signal=>{active=signal;return late.promise;};
  const start=performance.now();
  await (await refresh()).pending;
  const poll=await read();
  assert.ok(performance.now()-start<5000);
  assert.equal(active.aborted,true);
  assert.equal(poll.fleetTiming.stages.preview.timeouts,1);
  assert.ok(poll.fleetTiming.stages.preview.maxMs>=1100);
  assert.equal(poll.devices[0].preview,'cached');
  assert.equal(poll.devices[0].captured,1);
  assert.equal(poll.devices[0].state,'idle');
  assert.equal(probe.captures,1);
  late.resolve({stdout:Buffer.from('late frame')});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(service.db.prepare('SELECT preview FROM devices').get().preview,'cached');
});

test('a locked project does not block the fleet or authorize iOS maintenance',async t=>{
  const {service,read,refresh}=fixture(t,ios);
  const dir=join(dirname(service.dir),'busy');
  mkdirSync(dir);
  const other=new DatabaseSync(join(dir,'runs.sqlite'));
  try {
    other.exec('PRAGMA journal_mode=DELETE; CREATE TABLE other(id); BEGIN EXCLUSIVE');
    const start=performance.now();
    await (await refresh()).pending;
    const limited=await read();
    assert.ok(performance.now()-start<2000);
    assert.equal(limited.fleetTiming.stages.registrations.failed,1);
    assert.equal(limited.devices[0].canDelete,false);
    assert.equal(limited.devices[0].canReset,false);
    other.exec('ROLLBACK');
    await (await refresh()).pending;
    assert.equal((await read()).devices[0].canReset,true);
  } finally {other.close();}
});

test('the last probe only receives the remaining shared scan budget',async t=>{
  const {service,probe,read,refresh}=fixture(t);
  service.db.exec('UPDATE devices SET captured=1');
  t.mock.timers.enable({apis:['setTimeout']});
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  probe.ios=async()=>{elapsed=9800;return {stdout:'{"devices":{}}'};};
  const started=Promise.withResolvers();
  probe.capture=signal=>{
    started.resolve(signal);
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  const scan=await refresh();
  const signal=await started.promise;
  t.mock.timers.tick(199);
  assert.equal(signal.aborted,false);
  elapsed=10_000;
  t.mock.timers.tick(1);
  assert.equal(signal.aborted,true);
  await scan.pending;
  const {fleetTiming}=await read();
  assert.equal(fleetTiming.durationMs,10_000);
  assert.equal(fleetTiming.stages.preview.maxMs,200);
});
