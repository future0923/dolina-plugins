import {stageDeviceStub} from './device-stub.mjs';
import {pathToFileURL} from 'node:url';
import {realpathSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Runs} from '../packages/plugin/dist/runs.mjs';
const template = new URL('../packages/plugin/templates/project/', import.meta.url);

async function waitUntil(predicate) {
  for (let i=0;i<250;i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('fixture did not reach expected state');
}

async function fixture(t) {
  const saved = process.env;
  process.env = {...saved};
  for (const key of Object.keys(process.env)) if (/^TESTLAB_/.test(key)) delete process.env[key];
  Object.assign(process.env,{TESTLAB_IOS_UDID:'fixture-ios',TESTLAB_ANDROID_SERIAL:'fixture-android'});
  const root = mkdtempSync(join(tmpdir(),'testlab-device-run-'));
  const project = join(root,'suite'), data = join(root,'data');
  const cli = join(project,'node_modules','@playwright','test');
  mkdirSync(cli,{recursive:true});
  for (const file of ['package.json','testlab.config.ts','testlab.environments.json']) {
    copyFileSync(new URL(file,template),join(project,file));
  }
  writeFileSync(join(project,'playwright.config.ts'),'export default {}');
  writeFileSync(join(cli,'cli.js'),`
    const fs = require('node:fs');
    (async () => {
      const sdk=process.env.TESTLAB_DEVICE_SDK;
      fs.writeFileSync(process.env.TESTLAB_RUN_ID,sdk || 'api');
      fs.writeFileSync(process.env.TESTLAB_RUN_ID+'.targets',JSON.stringify([process.env.TESTLAB_IOS_UDID,process.env.TESTLAB_ANDROID_SERIAL]));
      if (fs.existsSync('wait')) setInterval(()=>{},1000);
      else fs.writeSync(3,JSON.stringify({kind:'run.end',status:'passed'})+'\\n');
    })();
  `);
  const service = new Runs(project,data);
  service.capacity=2;
  const done = async runId => (await service.status({runId,waitFor:'completion',waitMs:6000})).state;
  t.after(async()=>{
    for (const id of [...service.waiting.keys(),...service.active.keys()]) {
      service.cancel(id);
      await done(id);
    }
    service.db.close();
    process.env = saved;
    rmSync(root,{recursive:true,force:true});
  });
  const entry = stageDeviceStub(data);
  return {service,project,entry,done,
    start:(projects=['ios'])=>service.start({requestId:randomUUID(),projects,environment:'test'}).runId};
}

test('the runner only passes the managed SDK to mobile jobs and fails closed if missing',async t=>{
  const f=await fixture(t);
  process.env.TESTLAB_DEVICE_SDK='unsafe';
  const mobile=f.start(['ios','android']);
  assert.equal(await f.done(mobile),'passed');
  assert.equal(readFileSync(join(f.project,mobile),'utf8'),pathToFileURL(realpathSync(f.entry)).href);
  rmSync(f.entry);
  const id=f.start();
  assert.equal(await f.done(id),'error');
  assert.match(f.service.report(id).errors.join(' '),/agent_device_prepare/);
  assert.equal(existsSync(join(f.project,id)),false);
  const api=f.start(['api']);
  assert.equal(await f.done(api),'passed');
  assert.equal(readFileSync(join(f.project,api),'utf8'),'api');
});

test('cancelling a run releases the device for the next queued case',async t=>{
  const f=await fixture(t);
  const wait=join(f.project,'wait');
  writeFileSync(wait,'');
  const first=f.start();
  await waitUntil(()=>existsSync(join(f.project,first)));
  const next=f.start();
  assert.equal(f.service.row(next).state,'queued');
  rmSync(wait);
  f.service.cancel(first);
  assert.equal(await f.done(first),'cancelled');
  assert.equal(await f.done(next),'passed');
});

function register(service, platform, id, kind) {
  const model={platform,id,kind};
  service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,0)').run(platform+':'+id,JSON.stringify(model));
  return model;
}

test('desktop runs resolve registered simulators, use the live adb serial and respect explicit targets',async t=>{
  const f=await fixture(t);
  delete process.env.TESTLAB_IOS_UDID;
  delete process.env.TESTLAB_ANDROID_SERIAL;
  const ios=register(f.service,'ios','booted','simulator');
  const android=register(f.service,'android','registered-avd','emulator');
  const phone=register(f.service,'android','physical','device');
  const scans=[];
  f.service.inventory=async()=>({devices:[{...ios,state:'Booted'},{...android,serial:'emulator-5678',state:'device'}]});
  f.service.ensureAndroidScreen=async serial=>assert.equal(serial,'emulator-5678');
  f.service.onlineSimulators=async platforms=>{
    scans.push(platforms);
    return [phone,{...ios,id:'unregistered'},ios,{...android,serial:'emulator-5678'}];
  };
  const targets=id=>JSON.parse(readFileSync(join(f.project,id+'.targets'),'utf8'));
  const id=f.start(['ios','android']);
  assert.equal(await f.done(id),'passed');
  assert.deepEqual(targets(id),['booted','emulator-5678']);
  assert.deepEqual(f.service.report(id).run.targets,{
    ios:{device:'booted',deviceKind:'simulator',state:'ready',revisionVerified:false},
    android:{device:'registered-avd',deviceKind:'emulator',state:'ready',revisionVerified:false},
  });
  assert.equal(process.env.TESTLAB_IOS_UDID,undefined);
  assert.equal(process.env.TESTLAB_ANDROID_SERIAL,undefined);
  assert.deepEqual(f.service.runTargets(['ios','android'],42).pending,[]);
  process.env.TESTLAB_IOS_UDID='explicit';
  const next=f.start(['ios','android']);
  assert.equal(await f.done(next),'passed');
  assert.deepEqual(targets(next),['explicit','emulator-5678']);
  assert.equal(f.service.report(next).run.targets.ios,undefined);
  assert.equal(await f.done(f.start(['api'])),'passed');
  assert.deepEqual(scans,[['ios','android'],['android']]);
});

test('desktop runs never guess among missing or ambiguous targets and can cancel during discovery',async t=>{
  const f=await fixture(t);
  delete process.env.TESTLAB_IOS_UDID;
  const a=register(f.service,'ios','a','simulator');
  const b=register(f.service,'ios','b','simulator');
  for (const live of [[],[a,b]]) {
    f.service.onlineSimulators=async()=>live;
    const id=f.start();
    assert.equal(await f.done(id),'error');
    assert.match(f.service.report(id).errors.join(' '),/模拟器/);
    assert.equal(existsSync(join(f.project,id)),false);
  }
  const pending=Promise.withResolvers();
  f.service.onlineSimulators=()=>pending.promise;
  const id=f.start();
  f.service.cancel(id);
  pending.resolve([a]);
  await delay(10);
  assert.equal(await f.done(id),'cancelled');
  assert.equal(existsSync(join(f.project,id)),false);
});

test('offline target blocks a known app before loading the SDK or spawning Playwright',async t=>{
  const f=await fixture(t);
  rmSync(f.entry);
  delete process.env.TESTLAB_IOS_UDID;
  const args={requestId:randomUUID(),projects:['ios'],environment:'device',appId:'org.example.app'};
  const {runId}=f.service.start(args);
  assert.equal(await f.done(runId),'error');
  const report=f.service.report(runId);
  assert.equal(report.run.outcome,'blocked');
  assert.match(report.errors.join(),/DEVICE_OFFLINE/);
  assert.equal(report.cases.length,0);
  assert.equal(existsSync(join(f.project,runId)),false);
  assert.equal(f.service.start(args).runId,runId);
  assert.throws(()=>f.service.start({...args,appId:'other.app'}),/CONFLICT/);
});

test('desktop preflight pauses before enqueue and skipping leaves the proxy idle for this run only',async t=>{
  const {service,done}=await fixture(t);
  const writes=[];
  service.network={key:'ios:fixture-ios',serial:'fixture-ios',platform:'ios',fingerprint:'mock',epoch:0,
    child:{stdin:{write:v=>writes.push(v)}}};
  const click=(extra={})=>service.start({projects:['ios'],environment:'test',requestId:randomUUID(),...extra},
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,true);
  assert.equal(click().networkCheck.device.id,'fixture-ios');
  assert.equal(service.db.prepare('SELECT count(*) AS n FROM runs').get().n,0);
  assert.equal(await done(click({skipCapture:true}).runId),'passed');
  assert.equal(await done(click({projects:['api']}).runId),'passed');
  assert.deepEqual(writes,[]);
  service.network.connected=true;
  assert.equal(await done(click().runId),'passed');
  assert.deepEqual(writes,['1\n','0\n']);
  service.network=null;
});
