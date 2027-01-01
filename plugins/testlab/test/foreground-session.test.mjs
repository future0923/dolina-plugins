import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {stageAdb} from './adb-stub.mjs';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {openDevice}=await import(pathToFileURL(join(pkg,'templates/project/kit/device.mjs')));
const serial='tablet',app='fixture.foreground',evidence=Symbol.for('testlab.mobile.evidence');
const zero={sessionFrames:0,reusedFrames:0,instrumentFrames:0};

// Load this fixture through the managed module path. A directly injected SDK
// does not share a service lease. Even the independent audit uses a local stub.
let dir,client;
export const createAgentDeviceClient=()=>{client.created++;return client;};
before(async()=>{
  dir=await mkdtemp(join(tmpdir(),'testlab-foreground-'));
  stageAdb(dir,serial,app);
});
after(async()=>{if(dir)await rm(dir,{recursive:true,force:true});});

function fixture(t){
  const env={ANDROID_HOME:dir,ANDROID_SDK_ROOT:dir,TESTLAB_DEVICE_SDK:import.meta.url,
    TESTLAB_ANDROID_PROBES:'adb',TESTLAB_DEVICE_STATE_DIR:dir,TESTLAB_NAVIGATION:'android',
    TESTLAB_RUN_ID:crypto.randomUUID(),TESTLAB_ANDROID_SERIAL:serial,TESTLAB_ANDROID_APP_ID:app,
    TESTLAB_IOS_UDID:'phone',TESTLAB_IOS_APP_ID:app,TESTLAB_TRIP_AUDIT:undefined,
    TESTLAB_QA_NO_STAT:undefined,TESTLAB_ACTION_PERMIT:undefined};
  const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  const apply=values=>{
    for(const [key,value] of Object.entries(values)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  };
  apply(env);
  const previous=globalThis[evidence],devices=[],opens=[];
  const f={opens,closes:0,front:true,identity:'42 10000 ticks 65000',meta:{},bind:async()=>({appBundleId:app})};
  globalThis[evidence]={register:()=>()=>{},note:()=>{},auditDevice:()=>{}};
  const androidState={
    androidForeground:async()=>{f.onForeground?.();return f.front;},
    androidProcess:async()=>f.identity,
    androidNetwork:async()=>'connected'
  };
  client={
    created:0,
    apps:{open:async args=>{opens.push(args);if(args.app)return f.bind();}},
    sessions:{close:async()=>{f.closes++;if(f.closeError)throw Error('close failed');}},
    capture:{snapshot:async()=>({nodes:[],androidSnapshot:f.meta})}
  };
  f.open=async(extra={})=>{
    const device=await openDevice({platform:'android',app,androidState,screenshots:false,...extra});
    devices.push(device);
    return device;
  };
  t.after(async()=>{
    await Promise.allSettled(devices.map(d=>d.close()));
    if(previous===undefined)delete globalThis[evidence];else globalThis[evidence]=previous;
    apply(saved);
  });
  return f;
}

test('explicit foreground binding retains the SDK session and counts observed helper frames only',async t=>{
  const f=fixture(t),d=await f.open();
  f.meta={backend:'android-helper',helperTransport:'instrumentation'};
  await d.snapshot();
  assert.deepEqual(await d.androidCaptureCounts(),zero);
  await d.bindAndroidForeground();
  assert.equal(client.created,1);
  assert.equal(f.opens.length,2);
  assert.equal(f.opens[0].app,undefined);
  assert.equal(f.opens[1].serial,serial);
  assert.equal(f.opens[1].app,app);
  assert.equal(f.opens[1].relaunch,false);
  assert.equal(f.opens[1].snapshot,false);
  await d.snapshot();
  f.meta={backend:'android-helper',helperTransport:'persistent-session',helperSessionReused:false};
  await d.snapshot();
  f.meta.helperSessionReused=true;
  await d.snapshot();
  f.meta={backend:'other',helperTransport:'persistent-session',helperSessionReused:true};
  await d.snapshot();
  assert.deepEqual(await d.androidCaptureCounts(),{sessionFrames:2,reusedFrames:1,instrumentFrames:1});
  await assert.rejects(d.bindAndroidForeground());
  assert.equal(f.opens.length,2);
  await d.close();
  assert.equal(f.closes,1);
  const next=await f.open();
  assert.deepEqual(await next.androidCaptureCounts(),zero);
  await next.close();
});

for(const [name,prepare,config] of [
  ['unmanaged driver',()=>delete process.env.TESTLAB_ANDROID_PROBES],
  ['standalone SDK',null,{sdk:{createAgentDeviceClient,ensureDaemon:async()=>({started:false})}}],
  ['strict trip',()=>{process.env.TESTLAB_TRIP_AUDIT='1';}],
  ['attach-only exploration',null,{androidAttachOnly:true}],
  ['owned launch',null,{relaunch:true}],
  ['iOS',null,{platform:'ios'}]
])test('foreground binding rejects '+name,async t=>{
  const f=fixture(t);
  prepare?.();
  const d=await f.open(config);
  await assert.rejects(d.bindAndroidForeground());
  assert.equal(f.opens.length,1);
  await d.close();
});

for(const key of ['TESTLAB_RUN_ID','TESTLAB_ANDROID_APP_ID','TESTLAB_ANDROID_SERIAL','TESTLAB_DEVICE_STATE_DIR']){
  test('foreground binding rejects changed '+key,async t=>{
    const f=fixture(t),d=await f.open();
    const original=process.env[key];
    process.env[key]='different';
    try{await assert.rejects(d.bindAndroidForeground());}
    finally{process.env[key]=original;}
    assert.equal(f.opens.length,1);
    await d.close();
  });
}

test('binding requires a current foreground and process before dispatch',async t=>{
  const f=fixture(t),d=await f.open();
  f.front=false;
  await assert.rejects(d.bindAndroidForeground());
  f.front=true;
  f.identity=undefined;
  await assert.rejects(d.bindAndroidForeground());
  assert.equal(f.opens.length,1);
  await d.close();
});

test('a reassignment during the foreground check prevents the pending bind',async t=>{
  const f=fixture(t),d=await f.open();
  const original=process.env.TESTLAB_RUN_ID;
  f.onForeground=()=>{process.env.TESTLAB_RUN_ID=crypto.randomUUID();};
  try{await assert.rejects(d.bindAndroidForeground());}
  finally{process.env.TESTLAB_RUN_ID=original;delete f.onForeground;}
  assert.equal(f.opens.length,1);
  await d.close();
});

test('binding is exclusive and a lost reply never permits another dispatch',async t=>{
  const f=fixture(t),d=await f.open();
  const started=Promise.withResolvers(),reply=Promise.withResolvers();
  f.bind=()=>{started.resolve();return reply.promise;};
  const work=d.bindAndroidForeground();
  await Promise.race([started.promise,work]);
  try{
    await assert.rejects(d.bindAndroidForeground(),/DEVICE_BUSY/);
    await assert.rejects(d.snapshot(),/DEVICE_BUSY/);
  }finally{reply.reject(Error('lost reply'));}
  await assert.rejects(work);
  await assert.rejects(d.snapshot(),/DEVICE_SCOPE/);
  await assert.rejects(d.launch(),/DEVICE_SCOPE/);
  assert.deepEqual(await d.androidCaptureCounts(),zero);
  await assert.rejects(d.bindAndroidForeground());
  assert.equal(f.opens.length,2);
  await d.close();
  assert.equal(f.closes,1);
});

for(const change of ['wrong reply','background','new process']){
  test('binding validates '+change+' after dispatch and cannot rebind',async t=>{
    const f=fixture(t),d=await f.open();
    f.bind=async()=>{
      if(change==='background')f.front=false;
      if(change==='new process')f.identity='42 10000 ticks 66000';
      return {appBundleId:change==='wrong reply'?'foreign.app':app};
    };
    await assert.rejects(d.bindAndroidForeground());
    f.front=true;
    f.identity='42 10000 ticks 65000';
    await assert.rejects(d.bindAndroidForeground());
    assert.equal(f.opens.length,2);
    await d.close();
    assert.equal(f.closes,1);
  });
}

for(const change of ['process','foreground','SDK close']){
  test('failed '+change+' check on close still releases the single-driver lease',async t=>{
    const f=fixture(t),d=await f.open();
    await d.bindAndroidForeground();
    if(change==='process')f.identity='42 10000 ticks 66000';
    if(change==='foreground')f.front=false;
    if(change==='SDK close')f.closeError=true;
    await assert.rejects(d.close());
    assert.equal(f.closes,1);
    f.front=true;
    f.closeError=false;
    const next=await f.open();
    await next.close();
    assert.equal(f.closes,2);
  });
}

test('normal managed regressions have neither trip audit nor a navigation grant',async t=>{
  const f=fixture(t);
  delete globalThis[evidence].auditDevice;
  delete process.env.TESTLAB_NAVIGATION;
  const d=await f.open();
  await d.bindAndroidForeground();
  await assert.rejects(d.launch(),/DEVICE_SCOPE/);
  await assert.rejects(d.terminate(),/DEVICE_SCOPE/);
  assert.equal(f.opens.length,2);
  await d.close();
  assert.equal(f.closes,1);
});

test('post-bind verification and close failures both survive cleanup',async t=>{
  const f=fixture(t),d=await f.open();
  await d.bindAndroidForeground();
  f.front=false;
  f.closeError=true;
  await assert.rejects(d.close(),e=>e instanceof AggregateError&&e.errors.length===2);
  await assert.rejects(d.close());
  assert.equal(f.closes,1);
});

test('uncertain bind checks the process at close and cannot be replayed on a new device in this run',async t=>{
  const f=fixture(t);
  delete globalThis[evidence].auditDevice;
  delete process.env.TESTLAB_NAVIGATION;
  const d=await f.open();
  f.bind=async()=>{throw Error('lost reply');};
  await assert.rejects(d.bindAndroidForeground(),/lost reply/);
  f.identity='42 10000 ticks 67000';
  await assert.rejects(d.close(),/DEVICE_PROCESS_UNKNOWN/);
  assert.equal(f.closes,1);
  const next=await f.open();
  await next.snapshot();
  await assert.rejects(next.bindAndroidForeground(),/DEVICE_BUSY/);
  assert.equal(f.opens.filter(o=>o.app).length,1);
  await next.close();
});
