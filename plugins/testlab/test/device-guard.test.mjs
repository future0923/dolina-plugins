import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cp,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {stageAdb} from './adb-stub.mjs';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {openDevice,inspect,claimTestData,testAccountTag,reclaimOrphanedSession}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
const {createWriteGuard,validateWriteScope,currentAccountGrant}=await import(pathToFileURL(plugin+'/dist/write-guard.mjs'));
const button={index:3,parentIndex:2,type:'Button',ref:'fresh',identifier:'target',label:'confirm',
  rect:{x:10,y:80,width:80,height:20},enabled:true};
const panel={index:2,type:'Group',identifier:'panel'};
const label={strategy:'label',value:'confirm',role:'Button'};
const app='sample.app',runId='e94039f8-9d53-4ecb-a92d-34126845dcf3',environment='fixture';
const targets={TESTLAB_IOS_UDID:'phone',TESTLAB_ANDROID_SERIAL:'tablet',
  TESTLAB_IOS_APP_ID:app,TESTLAB_ANDROID_APP_ID:app,TESTLAB_IOS_XCTESTRUN:'/fixture-only/driver.xctestrun'};
const accountTag=testAccountTag('sample-account');
const projects=['ios','android'];

async function phone(t,data,{onPress,onBack,...extra}={}) {
  let tree=data,reads=0;
  const calls=[];
  const log=(kind,args)=>calls.push({kind,...args});
  const sdk={
    ensureDaemon:async()=>({started:false}),
    createAgentDeviceClient:()=>({
      apps:{open:async args=>log('launch',args),close:async args=>log('terminate',args)},
      command:{back:async args=>{log('back',args);await onBack?.(args);}},
      sessions:{close:async()=>{}},
      interactions:{
        press:async args=>{log('tap',args);await onPress?.(args);},
        fill:async args=>log('fill',args),
        scroll:async args=>log('scroll',args),
      },
      capture:{
        snapshot:async args=>{
          log('snapshot',args);
          return typeof tree==='function'?tree(++reads,args):tree;
        },
        screenshot:async args=>{log('screenshot',args);await writeFile(args.path,'pixels');},
      }
    }),
  };
  const device=await openDevice({sdk,platform:'ios',serial:'phone',app,...extra});
  t.after(()=>device.close());
  return {device,calls,replace:next=>{tree=next;reads=0;}};
}

function auditSink(t,onAudit){
  const key=Symbol.for('testlab.mobile.evidence'),previous=globalThis[key];
  const events=[];
  let stopped=false;
  globalThis[key]={register:()=>()=>{},note:()=>{},blocked:()=>true,hidden:()=>true,
    assertActive(){if(stopped)throw Error('RUN_STOPPED');},
    auditDevice(event){events.push(event);onAudit?.(event);}
  };
  t.after(()=>{if(previous===undefined)delete globalThis[key];else globalThis[key]=previous;});
  return {events,stop(){stopped=true;}};
}

test('device audit persists ordered dispatch facts even when hidden or past the diagnostic limit',async t=>{
  const {events}=auditSink(t);
  const {device,calls}=await phone(t,n=>{
    if(n===1)throw Error('Android snapshot helper failed: adb timed out');
    return {nodes:[button]};
  },{platform:'android',onPress:()=>assert.equal(events.at(-1).phase,'start')});
  await device.tap('target');
  await device.fill('target','private input');
  await device.back();
  for(let i=0;i<151;i++)await device.scroll();
  await device.terminate();
  await device.launch();
  await device.close();
  await device.close();
  assert.equal(new Set(events.map(e=>e.session)).size,1);
  assert.match(events[0].session,/^[a-f0-9-]{36}$/);
  assert.deepEqual(events.map(e=>e.seq),events.map((_,i)=>i+1));
  assert.deepEqual(events.filter(e=>e.kind!=='scroll').map(e=>e.kind+' '+e.phase),[
    'launch start','launch done','retry done','tap start','tap done','fill start','fill done','back start','back done',
    'terminate start','terminate done','restart start','restart done','processUnknown done','closed done']);
  assert.equal(events.filter(e=>e.kind==='scroll'&&e.phase==='done').length,151);
  assert.ok(events.every(e=>Object.keys(e).sort().join(',')==='kind,phase,seq,session'));
  assert.doesNotMatch(JSON.stringify(events),/private|target|fresh|sample\.app|confirm/);
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('a stop committed during the device intent prevents dispatch and every subsequent read or gesture',async t=>{
  const {stop,events}=auditSink(t,e=>{if(e.kind==='tap'&&e.phase==='start')stop();});
  const {device,calls}=await phone(t,{nodes:[button]});
  await assert.rejects(device.tap('target'),{code:'DEVICE_STOPPED',targetDispatch:'not-started'});
  for(const action of [()=>device.page(),()=>device.scroll(),()=>device.back(),()=>device.launch(),()=>device.terminate()])
    await assert.rejects(action(),/DEVICE_STOPPED/);
  await device.close();
  assert.deepEqual(calls.map(e=>e.kind),['launch','snapshot']);
  assert.deepEqual(events.filter(e=>e.kind==='tap').map(e=>e.phase),['start','blocked']);
  assert.equal(events.at(-1).kind,'closed');
});

test('failed audit persistence prevents this and later dispatches even if the write failure is transient',async t=>{
  let failed=false;
  auditSink(t,e=>{if(!failed&&e.kind==='tap'){failed=true;throw Error('private path');}});
  const {device,calls}=await phone(t,{nodes:[button]});
  await assert.rejects(device.tap('target'),e=>e.code==='DEVICE_AUDIT'&&!/private/.test(e.message));
  await assert.rejects(device.tap('target'),/DEVICE_AUDIT/);
  assert.deepEqual(calls.map(e=>e.kind),['launch','snapshot']);
});

test('audit distinguishes an unanswered press and an explicit refusal without resending',async t=>{
  const {events}=auditSink(t);
  let dispatched='unknown';
  const {device,calls}=await phone(t,{nodes:[button]},{
    platform:'android',onPress:()=>{throw requestCanceled(undefined,dispatched);}
  });
  await assert.rejects(device.tap('target'),{code:'ACTION_UNCERTAIN'});
  dispatched='no';
  await assert.rejects(device.tap('target'),{code:'ACTION_BLOCKED'});
  assert.deepEqual(events.filter(e=>e.kind==='tap').map(e=>e.phase),['start','unknown','start','blocked']);
  assert.equal(calls.filter(c=>c.kind==='tap').length,2);
});

test('audited actions need a current app window and one actionable reference',async t=>{
  auditSink(t);
  const {device,calls,replace}=await phone(t,{nodes:[button]},{platform:'android'});
  for(const extra of [{appId:'different.app'},{androidSnapshot:{foregroundWindowPackage:'different.app'}},
      {nodes:[{...button,rect:undefined}]},{visibility:{partial:true}},
      {nodes:[button,{...button,index:7,identifier:'other',ref:'@fresh'}]}]){
    replace({nodes:[button],...extra});
    await assert.rejects(device.tap('target'),{code:'LOCATOR_UNKNOWN',targetDispatch:'not-started'});
  }
  replace({nodes:[button],viewport:{width:300,height:500},appId:app,
    visibility:{partial:true,reasons:['scroll-hidden-below']}});
  await device.tap('target');
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('a setup hook outside the recorder still obeys the original run permit',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'tl-permit-'));
  const previous=process.env.TESTLAB_ACTION_PERMIT;
  const permit=process.env.TESTLAB_ACTION_PERMIT=join(folder,'active');
  t.after(async()=>{
    if(previous===undefined)delete process.env.TESTLAB_ACTION_PERMIT;
    else process.env.TESTLAB_ACTION_PERMIT=previous;
    await rm(folder,{recursive:true,force:true});
  });
  await writeFile(permit,'');
  const {device,calls}=await phone(t,{nodes:[button]});
  await rm(permit);
  await assert.rejects(device.tap('target'),{code:'DEVICE_STOPPED'});
  assert.deepEqual(calls.map(c=>c.kind),['launch']);
});

test('exact locators reject background controls, offscreen row anchors and coincident cells',async t=>{
  const {device,calls,replace}=await phone(t,{nodes:[button]});
  for(const frame of [{locked:true},{foreground:false},{nodes:[{...button,rect:{...button.rect,x:NaN}}]}]){
    replace({nodes:[button],...frame});
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
    await assert.rejects(device.returnTo('target',{back:1}),/LOCATOR_COVERED/);
  }
  const locator={strategy:'id',value:'target',sameRowAs:'row-anchor'};
  replace({nodes:[rowPanel,{...rowAnchor,rect:{...rowAnchor.rect,x:500}},button],viewport:{width:350,height:500}});
  assert.equal((await device.state(locator)).observation.reason,'anchor');
  await assert.rejects(device.tap(locator),/LOCATOR_COVERED/);
  replace({nodes:[rowPanel,rowAnchor,{...rowPanel,index:6},{...button,parentIndex:6}]});
  assert.equal((await device.state(locator)).status,'missing');
  assert.ok(!calls.some(c=>['tap','back'].includes(c.kind)));
});

test('iOS launch allows for a cold first snapshot and honors explicit deadlines',async t=>{
  const {device}=await phone(t,{nodes:[button]});
  const durations=[];
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{durations.push(ms);return timeout(ms);});
  await device.waitFor('target');
  assert.ok(durations.at(-1)>40000);
  await device.waitFor('target');
  assert.ok(durations.at(-1)<=15000);
  await device.launch();
  await device.waitFor('target',{timeoutMs:600});
  assert.ok(durations.at(-1)<=600);
  await device.launch();
  await device.waitFor('target');
  assert.ok(durations.at(-1)>40000);
});

test('iOS recovers a transient viewport after navigation without replaying actions',async t=>{
  const viewport=()=>{throw Error('regular iOS snapshot presentation requires a valid viewport');};
  const {device,calls,replace}=await phone(t,{nodes:[button]});
  await device.tap('target');
  replace(n=>n===1?viewport():{nodes:[button]});
  assert.equal((await device.state('target')).status,'ready');
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  const reads=calls.filter(c=>c.kind==='snapshot');
  assert.equal(reads.length,3);
  assert.equal(reads[1].signal,reads[2].signal);
  replace(viewport);
  await assert.rejects(device.waitFor('target',{timeoutMs:60}),/WAIT_TIMEOUT/);
  replace(()=>{throw Error('driver unavailable');});
  await assert.rejects(device.page(),/driver unavailable/);
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,5);
});

test('disabled iOS controls remain visible even when not hittable, with explicit occlusion taking precedence',async t=>{
  const disabled={...button,enabled:false,hittable:false};
  const {device,calls,replace}=await phone(t,{nodes:[disabled]});
  assert.deepEqual(await device.state('target'),{status:'disabled',enabled:false,matches:1});
  assert.equal(await device.isVisible('target'),true);
  assert.equal((await device.waitFor('target',{timeoutMs:500})).enabled,false);
  assert.equal(inspect({nodes:[disabled]})[0].enabled,false);
  assert.equal((await device.act('tap','target',undefined,false)).outcome,'stale');
  for(const tree of [
    {nodes:[{...disabled,interactionBlocked:'covered'}]},
    {nodes:[{...disabled,coveredBy:{type:'Sheet'}}]},
    {nodes:[{...panel,interactionBlocked:'covered'},disabled]},
    {nodes:[{...panel,visible:false},disabled]},
    {nodes:[disabled,{type:'Alert',index:6}]},
    {nodes:[disabled],viewport:{width:50,height:50}},
    {nodes:[disabled],keyboard:{frame:{x:0,y:75,width:200,height:80}}},
  ]){
    replace(tree);
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

const owner={...button,role:'UIButton',hittable:true,pid:27};
const caption={index:4,parentIndex:3,type:'StaticText',role:'UIButtonLabel',kind:'text',ref:'caption',
  label:owner.label,rect:{x:25,y:82,width:50,height:14},enabled:true,hittable:true,pid:27};

test('flattened accessibility bounds cannot prove visibility or dispatch through the title',async t=>{
  const rect={x:0,y:284.36,width:430,height:496};
  const frame={nodes:[{...panel,rect},{...owner,rect},
    {...caption,rect:{x:342,y:449.36,width:64,height:20}}]};
  const {device,calls,replace}=await phone(t,frame);
  const title={...label,role:'StaticText'};
  for(const selector of ['target',title]){
    const state=await device.state(selector);
    assert.equal(state.status,'unknown');
    assert.equal(state.observation.reason,'uncertain-button-bounds');
    assert.equal(state.matches,1);
    await assert.rejects(device.tap(selector),e=>e.code==='LOCATOR_UNKNOWN'&&e.targetDispatch==='not-started');
    await assert.rejects(device.isVisible(selector),/LOCATOR_UNKNOWN/);
    await assert.rejects(device.returnTo(selector),/LOCATOR_UNKNOWN/);
    assert.equal((await device.act('tap',selector,undefined,false)).outcome,'stale');
  }
  assert.ok(inspect(frame).every(e=>!e.enabled || e.locator.value==='panel'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
  // The same accessibility label can be centered on a genuine large button.
  replace({nodes:[frame.nodes[0],frame.nodes[1],{...caption,rect:{x:180,y:522,width:64,height:20}}]});
  assert.equal((await device.state('target')).status,'ready');
  await device.tap('target');
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@caption']);
});

test('explicit ancestor clipping blocks actions without assuming all accessibility parents clip',async t=>{
  const rect={x:0,y:0,width:300,height:20};
  const {device,calls,replace}=await phone(t,{nodes:[{...panel,rect},button]});
  assert.equal((await device.state('target')).status,'ready');
  for(const props of [{clipsToBounds:true},{clipChildren:true},{rect:{...rect,height:0}}]){
    replace({nodes:[{index:1,rect,...props},{...panel,parentIndex:1},button]});
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('tap an iOS button through its sole, matching, contained title with a fresh ref and one action',async t=>{
  const {device,calls}=await phone(t,i=>({nodes:[owner,{...caption,ref:'caption'+i}]}));
  await device.tap('target');
  await device.tap(label);
  await assert.rejects(device.tap({strategy:'label',value:'confirm'}),/AMBIGUOUS/);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@caption1','@caption2']);
  const android=await phone(t,{nodes:[owner,caption]},{platform:'android',serial:'tablet'});
  await android.device.tap('target');
  assert.deepEqual(android.calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@fresh']);
});

test('never redirect to a child with a separate action, uncertain identity or unsafe bounds',async t=>{
  const {device,calls,replace}=await phone(t,{nodes:[]});
  for(const child of [
    {label:'other'}, {type:'Button'}, {role:'Link'}, {identifier:'other'}, {clickable:true}, {actions:['other']},
    {enabled:false}, {hittable:false}, {interactionBlocked:'covered'}, {visible:false}, {pid:28},
    {rect:{...caption.rect,x:86}}, {rect:undefined}, {editable:true}
  ]){
    replace({nodes:[owner,{...caption,...child}]});
    await device.tap('target');
  }
  for(const nodes of [
    [owner,caption,{...caption,index:5,ref:'caption2'}],
    [owner,caption,{...button,index:5,parentIndex:4,identifier:'another',ref:'another'}],
    [{...owner,type:'Cell'},caption],
  ]){
    replace({nodes});
    await device.tap('target');
  }
  assert.ok(calls.filter(c=>c.kind==='tap').every(c=>c.ref==='@fresh'));
  replace({nodes:[{...owner,hittable:false},caption]});
  await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
});

test('driver refusals surface safe causes without replaying a mutation or leaking device text',async t=>{
  const details={dispatched:'no',reason:'covered_by_interactive_descendants',hint:'private-label'};
  const {device,calls}=await phone(t,{nodes:[owner,caption]},{onPress:()=>{
    throw Object.assign(Error('private-label'),{code:'COMMAND_FAILED',details});
  }});
  await assert.rejects(device.tap('target'),e=>/ACTION_BLOCKED.*子元素/.test(e.message)&&!e.message.includes('private'));
  const refusal=await device.act('tap','target',undefined,false);
  assert.equal(refusal.outcome,'unknown');
  assert.match(refusal.reason,/ACTION_BLOCKED.*子元素/);
  assert.doesNotMatch(JSON.stringify(refusal),/private/);
  details.dispatched='unknown';
  await assert.rejects(device.tap('target'),e=>/ACTION_UNCERTAIN/.test(e.message)&&!e.message.includes('private'));
  details.reason='private-label';
  await assert.rejects(device.tap('target'),e=>/ACTION_UNCERTAIN/.test(e.message)&&!e.message.includes('private'));
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),Array(4).fill('@caption'));
});

test('resolve all alternatives in one capture, constrain to an ancestor and refuse obscured actions',async t=>{
  const other={...button,index:4,ref:'other',parentIndex:1,identifier:'other'};
  const {device,calls,replace}=await phone(t,{nodes:[panel,button,other]});
  await assert.rejects(device.tap(['target',label]),/LOCATOR_AMBIGUOUS/);
  await device.tap(['target',{...label,within:'panel'}]);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@fresh']);
  for(const tree of [
    {nodes:[{...button,interactionBlocked:'covered'}]},
    {nodes:[{...button,hittable:false}]},
    {nodes:[button],keyboard:{frame:{x:0,y:75,width:200,height:80}}},
    {nodes:[button,{type:'Alert',index:10,ref:'dialog'}]},
    {nodes:[button],viewport:{width:60,height:60}}
  ]){
    replace(tree);
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
    assert.equal((await device.act('tap','target',undefined,false)).outcome,'stale');
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('wait for stable conditions and stop bounded scroll without replaying a failed action',async t=>{
  const timing={timeoutMs:1200,intervalMs:15};
  const {device,calls,replace}=await phone(t,n=>({nodes:[{...button,ref:'r'+n,enabled:n>1}]}));
  await device.waitUntil(tree=>tree.nodes[0].enabled,{...timing,stableMs:25});
  assert.ok(calls.filter(c=>c.kind==='snapshot').length>=4);
  const value=await device.waitFor('target',{...timing,stableMs:20});
  assert.ok(value.enabled);
  replace(n=>({nodes:n<3?[{...panel,label:'item '+n,ref:'p'}]:[button]}));
  assert.equal((await device.scrollTo('target',{...timing,maxScrolls:2})).identifier,'target');
  assert.equal(calls.filter(c=>c.kind==='scroll').length,2);
  replace({nodes:[panel]});
  await assert.rejects(device.scrollTo('target',timing),/SCROLL_STOPPED/);
  await assert.rejects(device.waitFor('secret-value',{timeoutMs:75,intervalMs:10}),
    e=>!e.message.includes('secret-value') && /LOCATOR_MISSING|WAIT_TIMEOUT/.test(e.message));
  replace({nodes:[button],truncated:true});
  assert.equal((await device.state('target')).status,'unknown');
  assert.equal(await device.isVisible('target'),false);
  await assert.rejects(device.waitUntil(()=>true,{timeoutMs:50,intervalMs:10}),/WAIT_TIMEOUT/);
  replace({nodes:[button]});
  await assert.rejects(device.waitUntil(()=>new Promise(()=>{}),{timeoutMs:50,intervalMs:10}),/WAIT_TIMEOUT/);
});

test('login and verification screens can be read, captured and inspected like any page',async t=>{
  let buffer, count=0;
  const {device,calls,replace}=await phone(t,{nodes:[button]},{
    fallback:{webview:async()=>true,ocr:async({image})=>{count++;buffer=image;return 1;}}
  });
  assert.equal(await device.readFallback('ocr'),1);
  assert.equal(await device.readFallback('webview'),true);
  assert.ok(buffer.every(v=>v===0));
  const sensitive={nodes:[{...button,label:'person@example.invalid',password:true}]};
  replace(sensitive);
  const state=await device.state('target');
  assert.deepEqual(state,{matches:1,status:'ready',enabled:true});
  // Typed values still make poor locators and are left out of selectors.
  assert.doesNotMatch(JSON.stringify(inspect(sensitive)),/person|@example/);
  assert.equal(await device.readFallback('ocr'),1);
  assert.ok((await device.screenshot()).length);
  assert.equal(count,2);
  assert.equal(calls.filter(v=>v.kind==='screenshot').length,3);
  const bad=await phone(t,{nodes:[button]},{fallback:{webview:async()=>['raw']}});
  await assert.rejects(bad.device.readFallback('webview'),/INCONCLUSIVE/);
  await assert.rejects(bad.device.readFallback('ocr'),/UNAVAILABLE/);
});

function setRun(t,path) {
  const values={...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:path};
  const old={...process.env};
  Object.assign(process.env,values);
  t.after(()=>{for(const name of Object.keys(values)){if(old[name]===undefined)delete process.env[name];else process.env[name]=old[name];}});
}
async function guardFor(t,scope,registeredDevices) {
  const dir=await mkdtemp(join(tmpdir(),'tl-guard-'));
  const writeScope=scope??validateWriteScope({accountTag,projects},projects);
  const params={dir,storageRoot:dir,writeScope,runId,environment,targets,registeredDevices};
  const guard=await createWriteGuard(params);
  t.after(async()=>{await guard.close();await rm(dir,{recursive:true,force:true});});
  return {dir,guard,params};
}

test('a stale permit cannot keep the worker driving the device after a broken grant',async t=>{
  const {dir,guard}=await guardFor(t);
  setRun(t,guard.path);
  const permit=join(dir,'permit'),previous=process.env.TESTLAB_ACTION_PERMIT;
  await writeFile(permit,'');
  process.env.TESTLAB_ACTION_PERMIT=permit;
  t.after(()=>{if(previous===undefined)delete process.env.TESTLAB_ACTION_PERMIT;else process.env.TESTLAB_ACTION_PERMIT=previous;});
  const {device,calls}=await phone(t,{nodes:[button]});
  const grant=await claimTestData(device,accountTag,0);
  await grant.begin();
  await guard.close();
  for(let i=0;i<100&&grant.active();i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(grant.active(),false);
  const before=calls.length;
  await assert.rejects(device.tap('target'),/DEVICE_STOPPED/);
  await assert.rejects(device.snapshot(),/DEVICE_STOPPED/);
  assert.equal(calls.length,before);
  assert.equal(await readFile(permit,'utf8'),'');
});

for(const cut of ['original','recovery'])test('codec cleanup cannot be replayed after losing the '+cut+' worker',async t=>{
  const {guard,params}=await guardFor(t,undefined,{ios:'registered'});
  const scope=()=>validateWriteScope({accountTag,projects:['ios'],recoverRunId:runId},['ios']);
  const open=async()=>{
    const next=await createWriteGuard({...params,writeScope:scope(),targets:{...targets,TESTLAB_IOS_UDID:'new-serial'}});
    t.after(()=>next.close());
    process.env.TESTLAB_WRITE_SOCKET=next.path;
    process.env.TESTLAB_IOS_UDID='new-serial';
    const {device}=await phone(t,{nodes:[button]},{serial:'new-serial'});
    return {device,next,grant:await claimTestData(device,accountTag,0,'recover')};
  };
  setRun(t,guard.path);
  const {device}=await phone(t,{nodes:[button]});
  const first=await claimTestData(device,accountTag,0);
  const body='\x01'.repeat(262144);
  await first.begin(false,body);
  if(cut==='original')await first.cleanup();
  await guard.close();
  await assert.rejects(createWriteGuard({...params,registeredDevices:{ios:'wrong'},writeScope:scope()}),/WRITE_RECOVERY_MISMATCH/);
  if(cut==='recovery'){
    const {next,grant}=await open();
    assert.equal((await grant.baseline())===body,true);
    await grant.begin();
    await next.close();
  }
  const retry=await open();
  await assert.rejects(retry.grant.begin(),/ROUNDTRIP_REPLAY/);
  await retry.next.close();
  const verified=await open();
  assert.equal((await verified.grant.baseline())===body,true);
  await verified.grant.begin(true);
  await verified.grant.finish(true);
  assert.equal(verified.next.pendingRun(),undefined);
  await verified.device.snapshot();
  await verified.next.close();
});

for(const missing of ['body','row','binding','journal','prefix'])test('damaged recovery material blocks a second mutation: '+missing,async t=>{
  const {dir,guard,params}=await guardFor(t);
  setRun(t,guard.path);
  const {device}=await phone(t,{nodes:[button]});
  const grant=await claimTestData(device,accountTag,0);
  await grant.trip('open');
  await grant.trip({kind:'baseline',group:'g',checks:['a','b','c'],ids:[],empty:true});
  await grant.begin(false,'original');
  await grant.trip({kind:'intent',action:'add',phase:'business',group:'g',target:'x'});
  await grant.trip({kind:'intent',action:'remove',phase:'cleanup',group:'g',target:'x'});
  await guard.close();
  const db=new DatabaseSync(join(dir,'test-data-locks',createHash('sha256').update(accountTag).digest('hex')+'.sqlite'));
  try {
    db.exec({body:"UPDATE recovery_baseline SET body='other'",row:'DELETE FROM recovery_baseline',
      binding:'DELETE FROM recovery_context',journal:'DELETE FROM trip_pending',
      prefix:"UPDATE trip_pending SET body=json_remove(body,'$[2]')"}[missing]);
  }finally{db.close();}
  const scope={accountTag,projects:['ios']};
  await assert.rejects(createWriteGuard({...params,writeScope:validateWriteScope({...scope,recoverRunId:runId},['ios'])}),/WRITE_RECOVERY_BASELINE/);
  await assert.rejects(createWriteGuard({...params,writeScope:validateWriteScope(scope,['ios'])}),/WRITE_RECOVERY_REQUIRED/);
});

test('dialog consent locks the current account on claim and preserves failed restoration across runs',async t=>{
  const {guard,params}=await guardFor(t,currentAccountGrant(projects));
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  await assert.rejects(claimTestData(ios.device,'bad',0),/WRITE_ACCOUNT/);
  await assert.rejects(claimTestData(ios.device,accountTag,1),/WRITE_NOT_AUTHORIZED/);
  const claim=await claimTestData(ios.device,accountTag,0);
  await claim.begin();
  await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_BUSY/);
  await claim.finish(true);
  await assert.rejects(claimTestData(ios.device,testAccountTag('other'),0),/WRITE_NOT_AUTHORIZED/);
  const second=await claimTestData(android.device,accountTag,0);
  await second.begin();
  await second.finish(false);
  assert.deepEqual(guard.failures(),[{platform:'android',pending:runId}]);
  await guard.close();
  await assert.rejects(createWriteGuard(params),/WRITE_SCOPE_REPLAY/);
  const again=await createWriteGuard({...params,writeScope:currentAccountGrant(['android'])});
  try {
    await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_BUSY/);
    assert.match(again.failures()[0].error,/WRITE_RECOVERY_REQUIRED/);
  } finally {await again.close();}
});

test('grant expires, binds to actual device and account, refuses replay and blocks both platforms after failed restoration',async t=>{
  for(const scope of [{accountTag,projects:['api']},{accountTag,projects:['ios','ios']},{accountTag,projects,expiresAt:1},
    {accountTag:'plain',projects},{accountTag,projects:['android']}])
    assert.throws(()=>validateWriteScope(scope,['ios']),/WRITE_SCOPE_INVALID/);
  assert.throws(()=>validateWriteScope({projects:['ios']},['ios']),/identityRunId.*只读身份预检/);
  const {guard,params}=await guardFor(t);
  await assert.rejects(createWriteGuard({...params,writeScope:{...params.writeScope,expiresAt:Date.now()-100}}),/SCOPE_EXPIRED/);
  setRun(t,guard.path);
  delete process.env.TESTLAB_IOS_UDID;
  await assert.rejects(phone(t,{nodes:[button]}),/DEVICE_SCOPE/);
  process.env.TESTLAB_IOS_UDID='phone';
  await assert.rejects(phone(t,{nodes:[button]},{serial:'other'}),/DEVICE_SCOPE/);
  await assert.rejects(phone(t,{nodes:[button]},{app:'other'}),/DEVICE_SCOPE/);
  const ios=await phone(t,{nodes:[button]});
  await ios.device.tap('target');
  assert.ok(ios.calls.every(c=>c.iosXctestrunFile===targets.TESTLAB_IOS_XCTESTRUN));
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  assert.ok(android.calls.every(c=>!c.iosXctestrunFile));
  for(const [tag,retry] of [[testAccountTag('wrong'),0],[accountTag,1]])
    await assert.rejects(claimTestData(ios.device,tag,retry),/WRITE_NOT_AUTHORIZED/);
  const active=await claimTestData(ios.device,accountTag,0);
  await active.begin();
  assert.equal(guard.blocked(),true);
  await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_NOT_AUTHORIZED/);
  await active.finish(false);
  assert.equal(guard.blocked(),true);
  await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_NOT_AUTHORIZED/);
});

for(const scenario of ['ambiguous readback','unknown owner','identity changed'])test(scenario+' never authorizes cleanup and keeps the original grant blocked', {timeout:30000},async t=>{
  const {dir,guard}=await guardFor(t);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'),'junction');
  await writeFile(join(dir,'sample.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
test('unreadable',async({lab})=>{
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  let writes=0,cleanup=0,ownershipChecks=0,identity='sample-account';
  const scenario=process.env.SCENARIO;
  try {
    await assert.rejects(lab.withTestData({device,account:async()=>identity,label:'item',
      capture:async()=>0,verify:async()=>scenario==='ambiguous readback'?undefined:false,
      owns:async()=>{ownershipChecks++;if(scenario==='identity changed')identity='other';return scenario==='identity changed';},
      restore:async()=>{cleanup++;}},
      async()=>{writes++;}),/恢复未确认/);
    assert.deepEqual({writes,cleanup},{writes:1,cleanup:0});
    assert.equal(ownershipChecks,scenario==='ambiguous readback'?0:1);
  } finally {await device.close();}
});
`);
  await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
    cwd:dir,env:{...process.env,...targets,SCENARIO:scenario,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:guard.path}
  }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
  assert.equal(guard.blocked(),true);
});

test('identity lost after baseline never reports a pending mutation or invokes cleanup',async t=>{
  const {dir,guard}=await guardFor(t);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'),'junction');
  await writeFile(join(dir,'sample.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
test('identity check interrupted',async({lab},info)=>{
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  let captured=false;
  try {
    await assert.rejects(lab.withTestData({device,label:'baseline',
      account:async()=>{if(captured)throw Error('request canceled');return 'sample-account';},
      capture:async()=>{captured=true;return [];},verify:async()=>assert.fail(),restore:async()=>assert.fail()},
      async()=>assert.fail()),/WRITE_ACCOUNT/);
    const events=info.attachments.filter(a=>a.name==='observe').map(a=>JSON.parse(a.body));
    assert.ok(events.some(e=>e.kind==='incident'&&e.phase==='identity'));
    assert.ok(!events.some(e=>e.kind==='restore'));
  } finally {await device.close();}
});
`);
  await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
    cwd:dir,env:{...process.env,...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:guard.path}
  }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
  assert.equal(guard.pendingRun(),undefined);
});

for(const dialog of [false,true])test((dialog?'dialog':'session')+' real Playwright worker writes test data once, restores after failure, and does not attach identity or raw state', {timeout:30000},async t=>{
  const {dir,guard}=await guardFor(t,dialog?currentAccountGrant(['ios']):undefined);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'sample.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}},
  capture:{snapshot:async()=>({nodes:[{index:0,ref:'x',type:'Button',label:'private label',identifier:'target',enabled:true}]})}
})};
test('write',async({lab},info)=>{
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  let value=5, writes=0, reads=0, visits=0, prepares=0, logins=0, leaves=0;
  const prepare={label:'session',read:async()=>{prepares++;return logins?'ready':'missing';},
    recover:async()=>{logins++;}};
  const plan={device,currentAccount:async()=>++reads===1?undefined:'sample-account',
    account:async()=>{visits++;return 'sample-account';},label:'fixture',capture:async()=>value,
    restore:async baseline=>{value=baseline;}, verify:async baseline=>value===baseline};
  try{
    await lab.state('ready',device,'target');
    await lab.sensitive(()=>lab.state('private hidden state',device,'target'));
    await assert.rejects(lab.withTestData({...plan,restore:undefined},async()=>{writes++;}),/数据保护方案/);
    const failedRead=async account=>lab.withTestData({...plan,currentAccount:undefined,account},async()=>{writes++;});
    await assert.rejects(failedRead(async()=>{throw Object.assign(Error('private label'),{code:'ETIMEDOUT'});}),/WRITE_ACCOUNT/);
    await assert.rejects(failedRead(async()=>device.waitFor('private label not found',{timeoutMs:80})),/WRITE_ACCOUNT/);
    await assert.rejects(failedRead(async()=>''),/WRITE_ACCOUNT/);
    for(const code of ['DIALOG_BLOCKED','READ_CANCELLED','ACTION_BLOCKED','ACTION_UNCERTAIN']){
      await assert.rejects(failedRead(async()=>{throw Object.assign(Error('private label'),{code});}),/WRITE_ACCOUNT/);
    }
    const causes=info.attachments.filter(a=>a.name==='observe').map(a=>JSON.parse(a.body)).filter(a=>a.kind==='incident');
    assert.deepEqual(causes.map(a=>a.value),['timeout','locator-missing','identity-missing',
      'dialog-blocked','read-cancelled','action-blocked','action-uncertain']);
    const leave=async()=>{leaves++;throw Object.assign(Error('private label'),{code:'ETIMEDOUT'});};
    const navigation={leave,ready:t=>t.nodes[0].identifier==='target',timeoutMs:400};
    await assert.rejects(lab.withTestData({...plan,currentAccount:undefined,account:async()=>'sample-account',
      accountNavigation:{...navigation,timeoutMs:70,ready:()=>false}},async()=>{writes++;}),/ACCOUNT_NAVIGATION/);
    assert.equal(writes,0);
    assert.equal(leaves,1);
    await assert.rejects(lab.withTestData({...plan,prepare,accountNavigation:navigation},async()=>{
      const sink=globalThis[Symbol.for('testlab.mobile.evidence')];
      await sink.note('private label',10042,false,'snapshot');
      await lab.sensitive(()=>sink.note('private label',10421,false,'back'));
      writes++;value=10;throw Error('expected');
    }),/expected/);
    assert.equal(leaves,2);
    assert.equal(value,5);
    await assert.rejects(lab.withTestData({...plan,prepare},async()=>{writes++;}),/WRITE_NOT_AUTHORIZED/);
    assert.deepEqual({prepares,logins},{prepares:2,logins:1});
    assert.equal(writes,1);
    assert.equal(reads,6);
    assert.equal(visits,1);
    const evidence=info.attachments.map(item=>item.body?.toString()).join('');
    assert.match(evidence,/verified/);
    assert.match(evidence,/只读补采 1 次后完成/);
    assert.doesNotMatch(evidence,/返回回执超时/);
    assert.match(evidence,/ready/);
    assert.doesNotMatch(evidence,/sample-account|private label|target|hidden state/);
  }finally{await device.close();}
});
`);
  const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
    cwd:dir,env:{...process.env,...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:guard.path}
  }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
  assert.match(result.stdout,/1 passed/);
  assert.equal(guard.blocked(),false);
});

test('expired while reading baseline, never starts writes or allows grant reuse',async t=>{
  const {guard,params}=await guardFor(t);
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const grant=await claimTestData(ios.device,accountTag,0);
  await assert.rejects(createWriteGuard({...params,runId:'other'}),/SCOPE_REPLAY/);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(301000);
  await assert.rejects(grant.begin(),/NOT_AUTHORIZED/);
  assert.equal(guard.blocked(),true);
});

test('serializes shared accounts and retains the block across runs until a separate verification on the original target', {timeout:30000},async t=>{
  const {dir,guard,params}=await guardFor(t);
  const nextId='aa28576c-90fb-4657-840c-42d63d642ec0';
  const reserve=(verifyRunId,changes={})=>createWriteGuard({...params,runId:nextId,
    writeScope:validateWriteScope({accountTag,projects:['ios'],verifyRunId},projects),...changes});
  await assert.rejects(reserve(),/ACCOUNT_BUSY/);
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const active=await claimTestData(ios.device,accountTag,0);
  await active.begin();
  // Worker exited before it could complete the read-back.
  await guard.close();
  await assert.rejects(reserve(),/RECOVERY_REQUIRED/);
  await assert.rejects(reserve(runId,{environment:'different'}),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(nextId),/RECOVERY_MISMATCH/);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'verify.spec.ts'),[
    "import {test,openDevice} from './kit/index';",
    "import assert from 'node:assert/strict';",
    "test('separate recovery',async({lab})=>{",
    "const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({",
    "  apps:{open:async()=>{}},sessions:{close:async()=>{}}})};",
    "const device=await openDevice({sdk,platform:'ios',app:'sample.app'});",
    "const plan={device,account:async()=>'sample-account',label:'fixture',capture:async()=>0,",
    "  restore:async()=>{},verify:async()=>process.env.RECOVERED==='yes'};",
    "try {",
    "  await assert.rejects(lab.withTestData(plan,async()=>assert.fail()),/NOT_AUTHORIZED/);",
    "  if(process.env.RECOVERED==='yes')await lab.verifyTestData(plan);",
    "  else await assert.rejects(lab.verifyTestData(plan),/恢复未确认/);",
    "  await assert.rejects(lab.withTestData(plan,async()=>assert.fail()),/NOT_AUTHORIZED/);",
    "}finally{await device.close();}",
    "});"
  ].join('\n'));
  for(const recovered of ['no','yes']){
    const recovery=await reserve(runId);
    try {
      await assert.rejects(claimTestData(ios.device,accountTag,0,'verify'),/WRITE_NOT_AUTHORIZED/);
      const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
        cwd:dir,env:{...process.env,TESTLAB_RUN_ID:nextId,TESTLAB_WRITE_SOCKET:recovery.path,RECOVERED:recovered}
      }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
      assert.match(result.stdout,/1 passed/);
      assert.equal(recovery.blocked(),recovered!=='yes');
    }finally{await recovery.close();}
    if(recovered==='no')await assert.rejects(reserve(),/RECOVERY_REQUIRED/);
  }
  await assert.rejects(reserve(runId),/RECOVERY_MISMATCH/);
  const clean=await reserve();
  await clean.close();
});

test('a normal test process killed after its captured baseline is stored recovers in new processes', {timeout:45000},async t=>{
  const {dir,guard,params}=await guardFor(t);
  const state=join(dir,'test-data.json');
  await writeFile(state,'{"value":5}');
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:15000}");
  await writeFile(join(dir,'recover.spec.ts'),`
import {test,openDevice} from './kit/index';
import {readFile,writeFile} from 'node:fs/promises';
const file=process.env.TEST_STATE;
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
const codec={encode:value=>JSON.stringify(value),decode:text=>JSON.parse(text)};
const initial=args=>process.env.PHASE==='write'?args[0]:args[1];
test('baseline survives a killed worker',async({lab})=>{
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  const plan={device,account:async()=>'sample-account',label:'fixture',
    baseline:process.env.PHASE==='missing'?undefined:codec,
    capture:async()=>JSON.parse(await readFile(file,'utf8')),
    owns:async (...args)=>{
      const before=initial(args),current=JSON.parse(await readFile(file,'utf8'));
      return JSON.stringify(before)==='{"value":5}' && JSON.stringify(current)==='{"value":10}';
    },
    restore:async (...args)=>writeFile(file,JSON.stringify(initial(args))),
    verify:async (...args)=>JSON.stringify(JSON.parse(await readFile(file,'utf8')))===JSON.stringify(initial(args))};
  try{
    if(process.env.PHASE==='write'){
      await lab.withTestData(plan,async()=>{
        await writeFile(file,'{"value":10}');
        process.kill(process.pid,'SIGKILL');
      });
    }else if(process.env.PHASE==='verify'){
      await lab.verifyTestData(plan);
    }else{
      await lab.recoverTestData(plan);
    }
  }finally{await device.close();}
});
`);
  const runPlaywright=async(id,socket,phase)=>{
    const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
      cwd:dir,env:{...process.env,...targets,TESTLAB_RUN_ID:id,TESTLAB_ENV:environment,
        TESTLAB_WRITE_SOCKET:socket,TEST_STATE:state,PHASE:phase}
    }).catch(error=>error);
    return result;
  };
  const killed=await runPlaywright(runId,guard.path,'write');
  assert.ok(killed.code!==0);
  assert.equal(JSON.parse(await readFile(state,'utf8')).value,10);
  await guard.close();
  const strangerId='51e4b19d-cb89-4274-a2dd-01860d059633';
  await assert.rejects(createWriteGuard({...params,runId:strangerId,
    writeScope:validateWriteScope({accountTag,projects:['ios']},['ios'])}),/RECOVERY_REQUIRED/);

  const recoveryId='0cfaa25e-f8d7-4218-9e25-3d46ec8ab7fa';
  const scope=mode=>validateWriteScope({accountTag,projects:['ios'],[mode+'RunId']:runId},['ios']);
  let verifier=await createWriteGuard({...params,dir:await mkdtemp(join(dir,'verify-')),runId:recoveryId,writeScope:scope('verify')});
  try{
    const check=await runPlaywright(recoveryId,verifier.path,'verify');
    assert.ok(check.code!==0);
    assert.match(check.stdout+check.stderr,/恢复未确认/);
    assert.equal(JSON.parse(await readFile(state,'utf8')).value,10);
    assert.equal(verifier.blocked(),true);
  }finally{await verifier.close();}

  const missingId='b7a74f30-9d55-426f-9e44-a949cbca0d6f';
  let missing=await createWriteGuard({...params,dir:await mkdtemp(join(dir,'missing-')),runId:missingId,writeScope:scope('recover')});
  try{
    const check=await runPlaywright(missingId,missing.path,'missing');
    assert.ok(check.code!==0);
    assert.match(check.stdout+check.stderr,/WRITE_RECOVERY_BASELINE/);
    assert.equal(JSON.parse(await readFile(state,'utf8')).value,10);
    assert.equal(missing.blocked(),true);
  }finally{await missing.close();}

  const recoverId='5534cd66-328c-4ab5-90e7-103b3b13fd73';
  let recovery=await createWriteGuard({...params,dir:await mkdtemp(join(dir,'recover-')),runId:recoverId,writeScope:scope('recover')});
  try{
    const result=await runPlaywright(recoverId,recovery.path,'recover');
    assert.equal(result.code??0,0,result.stdout+' '+result.stderr);
    assert.equal(JSON.parse(await readFile(state,'utf8')).value,5);
    assert.equal(recovery.blocked(),false);
  }finally{await recovery.close();}
  const file=join(dir,'test-data-locks',createHash('sha256').update(accountTag).digest('hex')+'.sqlite');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE name IN ('pending','recovery_baseline')").all();
    for(const {name} of tables)assert.equal(db.prepare(`SELECT count(*) AS count FROM ${name}`).get().count,0);
  }finally{db.close();}
});

for(const mode of ['type','size','nul','surrogate','throws','undefined'])test(`an invalid encoded baseline (${mode}) is rejected before mutation or a pending marker`, {timeout:30000},async t=>{
  const {dir,guard}=await guardFor(t);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'recover.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
test('invalid baseline',async({lab})=>{
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  let writes=0;
  const invalid=({type:{},size:'x'.repeat(262145),nul:'x\\0y',surrogate:'\\ud800'})[process.env.INVALID]??'x';
  const decode=value=>{
    if(process.env.INVALID==='throws')throw Error('decode');
    if(process.env.INVALID!=='undefined')return value;
  };
  try {
    await assert.rejects(lab.withTestData({device,account:async()=>'sample-account',label:'fixture',
      capture:async()=>5,baseline:{encode:()=>invalid,decode},verify:async()=>true,
      restore:async()=>assert.fail()},async()=>{writes++;}),/WRITE_RECOVERY_BASELINE/);
    assert.equal(writes,0);
  }finally{await device.close();}
});
`);
  const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
    cwd:dir,env:{...process.env,...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,
      TESTLAB_WRITE_SOCKET:guard.path,INVALID:mode}
  }).catch(error=>error);
  assert.equal(result.code??0,0,result.stdout+' '+result.stderr);
  assert.equal(guard.pendingRun(),undefined);
  await guard.close();
  const file=join(dir,'test-data-locks',createHash('sha256').update(accountTag).digest('hex')+'.sqlite');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const tables=db.prepare("SELECT name FROM sqlite_master WHERE name IN ('pending','recovery_baseline')").all();
    for(const {name} of tables)assert.equal(db.prepare(`SELECT count(*) AS count FROM ${name}`).get().count,0);
  }finally{db.close();}
});

test('report image keeps small originals and converts an oversized, valid PNG from the same frame',async t=>{
  const source=plugin+'/templates/project/kit/device.mjs';
  const {reportImage}=await import(pathToFileURL(source));
  const max=2*1024*1024,small=Buffer.alloc(max);
  assert.equal(await reportImage(small),small);
  // Generate a real 768x1024 RGB image with no DEFLATE compression.
  const {crc32,deflateSync}=await import('node:zlib');
  function chunk(type,bytes){
    const result=Buffer.alloc(bytes.length+12);
    result.writeUInt32BE(bytes.length);
    result.write(type,4);
    bytes.copy(result,8);
    result.writeUInt32BE(crc32(result.subarray(4,-4)),result.length-4);
    return result;
  }
  const header=Buffer.alloc(13),width=768,height=1024;
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  const pixels=Buffer.alloc((width*3+1)*height,128);
  for(let y=0;y<height;y++)pixels[y*(width*3+1)]=0;
  const frame=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels,{level:0})),chunk('IEND',Buffer.alloc(0))]);
  assert.ok(frame.length>max);
  if(process.platform!=='darwin')return assert.equal(await reportImage(frame),undefined);
  const {readdir}=await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'tl-test-image-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const original=process.env.TMPDIR;
  let image;
  try {
    process.env.TMPDIR=dir;
    image=await reportImage(frame);
    const invalid=Buffer.alloc(max+1);
    frame.copy(invalid,0,0,8);
    assert.equal(await reportImage(invalid),undefined);
    assert.deepEqual(await readdir(dir),[]);
  }finally{if(original===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=original;}
  assert.ok(image?.length&&image.length<=max);
  assert.equal(image.subarray(0,3).toString('hex'),'ffd8ff');
  assert.equal(frame.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const path=join(dir,'report.jpg');
  await writeFile(path,image);
  const {stdout}=await promisify(execFile)('/usr/bin/sips',['-g','pixelWidth','-g','pixelHeight',path]);
  assert.match(stdout,/pixelWidth: 768/);
  assert.match(stdout,/pixelHeight: 1024/);
});

test('only orphaned Test Lab sessions are reclaimed when a device is held',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'tl-reclaim-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const state=join(temp,'tl-held');
  const {mkdir}=await import('node:fs/promises');
  await mkdir(state);
  await writeFile(join(state,'daemon.json'),JSON.stringify({pid:4242}));
  const session='testlab-'+'0'.repeat(8)+'-0000-0000-0000-'+'0'.repeat(12);
  const held=(owner)=>Object.assign(Error('held'),{code:'DEVICE_IN_USE',details:{owner}});
  const calls=[];
  const sdk={
    stopDaemon:async c=>{
      calls.push(['stop',c.daemon.pid,c.stateDir]);
      return {stopped:true,mode:'graceful',cleanupConfidence:'known',providerReleases:{status:'completed',pending:[]},
        claimsOrphaned:[],claimsSuperseded:[],claimsUnattributable:[]};
    },
  };
  const orphan=async()=>({ppid:1,command:'node .../agent-device/dist/src/internal/daemon.js'});
  const alive=async()=>({ppid:777,command:'node .../agent-device/dist/src/internal/daemon.js'});
  // A live owner, another tool's session, or a directory outside temp stays untouched.
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:state}),{inspect:alive,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,held({session:'manual',stateDir:state}),{inspect:orphan,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:temp}),{inspect:orphan,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,Object.assign(Error('x'),{code:'COMMAND_FAILED'}),{inspect:orphan,temp}),false);
  assert.equal(calls.length,0);
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:state}),{inspect:orphan,temp}),true);
  const real=(await import('node:fs/promises')).realpath;
  const dir=calls[0][2];
  assert.deepEqual(calls.map(c=>c[0]),['stop']);
  assert.equal(calls[0][1],4242);
  assert.equal(dir.endsWith('tl-held'),true);
  await assert.rejects(real(state));
});

test('authorized recovery only cleans original Android test data and unlocks after a fresh read', {timeout:45000}, async t=>{
  const {dir,guard,params}=await guardFor(t);
  setRun(t,guard.path);
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  const initial=await claimTestData(android.device,accountTag,0);
  await initial.begin();
  await initial.finish(false);
  await guard.close();
  const scope={projects:['android'],accountTag,recoverRunId:runId};
  const nextId='aa28576c-90fb-4657-840c-42d63d642ec0';
  const reserve=(input=scope,changes={})=>createWriteGuard({...params,runId:nextId,
    writeScope:validateWriteScope(input,input.projects),...changes});
  for(const invalid of [{...scope,verifyRunId:runId},{...scope,projects},{...scope,recoverRunId:'bad'}])
    assert.throws(()=>validateWriteScope(invalid,projects),/WRITE_SCOPE_INVALID/);
  for(const wrong of [{...scope,recoverRunId:nextId},{...scope,projects:['ios']},{...scope,accountTag:testAccountTag('other')}])
    await assert.rejects(reserve(wrong),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(scope,{environment:'other'}),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(scope,{targets:{...targets,TESTLAB_ANDROID_APP_ID:'other'}}),/RECOVERY_MISMATCH/);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'recover.spec.ts'),`
    import {test,openDevice} from './kit/index';
    import assert from 'node:assert/strict';
    test('cleanup',async({lab},info)=>{
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
      const device=await openDevice({sdk,platform:'android',app:'sample.app'});
      let deletes=0,reads=0,identity='sample-account';
      const mode=process.env.SCENARIO;
      let remaining=mode==='clean'?0:1;
      const plan={device,account:async()=>identity,label:'fixture',
        verify:async()=>{
          reads++;
          if(mode==='unreadable')throw Error('offline');
          return remaining===0;
        },
        owns:async()=>{if(mode==='switched')identity='other';return mode!=='unrelated';},
        restore:async()=>{
          deletes++;
          if(mode!=='stale')remaining=0;
          if(mode==='timeout')throw Error('reply lost');
        }};
      try {
        await assert.rejects(lab.verifyTestData(plan),/NOT_AUTHORIZED/);
        await assert.rejects(lab.withTestData({...plan,capture:async()=>1},async()=>assert.fail()),/NOT_AUTHORIZED/);
        if(['clean','timeout','ok'].includes(mode))await lab.recoverTestData(plan);
        else await assert.rejects(lab.recoverTestData(plan),/恢复未确认|offline|WRITE_ACCOUNT/);
        assert.equal(deletes,['stale','timeout','ok'].includes(mode)?1:0);
        assert.equal(reads,1+deletes);
        await assert.rejects(lab.recoverTestData(plan),/NOT_AUTHORIZED/);
        assert.doesNotMatch(info.attachments.map(a=>a.body?.toString()).join(''),/sample-account/);
      }finally{await device.close();}
    });`);
  const ordinary={projects:['android'],accountTag};
  for(const scenario of ['unrelated','unreadable','switched','stale','ok','clean','timeout']){
    const recovery=await reserve();
    try {
      const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
        cwd:dir,env:{...process.env,TESTLAB_RUN_ID:nextId,TESTLAB_WRITE_SOCKET:recovery.path,SCENARIO:scenario}
      }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
      assert.match(result.stdout,/1 passed/);
      assert.equal(recovery.blocked(),!['clean','timeout','ok'].includes(scenario));
    }finally{await recovery.close();}
    if(!['clean','timeout','ok'].includes(scenario)){
      await assert.rejects(reserve(ordinary),/RECOVERY_REQUIRED/);
      continue;
    }
    await assert.rejects(reserve(),/RECOVERY_MISMATCH/);
    const fresh=await reserve(ordinary,{runId});
    try{
      if(scenario!=='timeout'){
        const active=await claimTestData(android.device,accountTag,0);
        await active.begin();
        await active.finish(false);
      }
    } finally {await fresh.close();}
  }
});

test('account and data locks survive an interrupted peer without freezing independent writes',async t=>{
  const {assignAccounts,independentWrites,reserveApi}=await import(pathToFileURL(plugin+'/dist/write-guard.mjs'));
  const dir=await mkdtemp(join(tmpdir(),'tl-multiple-'));
  const accountTags={ios:accountTag,android:testAccountTag('other')};
  const dataTags={ios:testAccountTag('one'),android:testAccountTag('two')};
  const shared={ios:dataTags.ios,android:dataTags.ios};
  const reserve=(scope,id=runId)=>createWriteGuard({runId:id,dir,storageRoot:dir,environment,targets,
    writeScope:validateWriteScope(scope,scope.projects)});
  const pair={projects,accountTags,dataTags};
  for(const invalid of [{...pair,accountTag},{...pair,accountTags:{ios:accountTag}},
    {...pair,dataTags:{android:'bad'}},{...pair,verifyRunId:runId}])
    assert.throws(()=>validateWriteScope(invalid,projects),/WRITE_SCOPE_INVALID/);
  assert.equal(independentWrites(validateWriteScope(pair,projects)),true);
  assert.equal(independentWrites(validateWriteScope({...pair,dataTags:shared},projects)),false);
  const guard=await reserve(pair);
  assert.throws(()=>reserveApi(dir,{accountTag}),/WRITE_ACCOUNT_BUSY/);
  assert.throws(()=>reserveApi(dir,{dataTag:dataTags.android}),/WRITE_ACCOUNT_BUSY/);
  const release=reserveApi(dir,{accountTag:testAccountTag('third')});
  release();
  t.after(async()=>{await guard.close();await rm(dir,{recursive:true,force:true});});
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  await assert.rejects(claimTestData(ios.device,accountTags.android,0),/NOT_AUTHORIZED/);
  const a=await claimTestData(ios.device,accountTags.ios,0);
  const b=await claimTestData(android.device,accountTags.android,0);
  await Promise.all([a.begin(),b.begin()]);
  await a.finish(false);
  await b.finish(true);
  assert.deepEqual(guard.failures(),[{platform:'ios',pending:runId}]);
  await guard.close();
  const pool=projects.map(name=>({name,accountTag:accountTags[name],dataTag:dataTags[name]}));
  const selected=assignAccounts(dir,{projects,accountPool:projects},pool);
  assert.deepEqual(selected.aliases,{ios:'android',android:'android'});
  const next=await reserve(pair);
  assert.deepEqual(next.unavailable,['ios']);
  await next.close();
  const one={projects:['android'],accountTag:accountTags.android,dataTags:{android:dataTags.ios}};
  await assert.rejects(reserve(one),/WRITE_RECOVERY_REQUIRED/);
  const recover={projects:['ios'],accountTag,dataTags:{ios:dataTags.ios},recoverRunId:runId};
  await assert.rejects(reserve({...recover,dataTags:{ios:dataTags.android}}),/WRITE_RECOVERY_MISMATCH/);
  const verify=await reserve(recover);
  try {
    process.env.TESTLAB_WRITE_SOCKET=verify.path;
    const claim=await claimTestData(ios.device,accountTag,0,'recover');
    await claim.begin();await claim.finish(true);
    assert.deepEqual(verify.failures(),[]);
  } finally {await verify.close();}
  const clean=await reserve(one);
  await clean.close();
});

test('reuse a settled page, navigate only once and stop on a known alternate state',async t=>{
  const {stateIn}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const loaded={nodes:[button,{...button,index:9,identifier:'action',ref:'action'},
    {...button,index:10,identifier:'action',ref:'other',rect:{...button.rect,y:250}}]};
  const {device,calls,replace}=await phone(t,loaded);
  const ready=tree=>stateIn(tree,'target').status==='ready';
  const from=tree=>stateIn(tree,'initial').status==='ready';
  const initial={nodes:[{...button,identifier:'initial'}]};
  let actions=0;
  const route={from,navigate:async()=>{actions++;replace(loaded);},timeoutMs:500,intervalMs:10};
  assert.equal(await device.ensurePage(ready,route),loaded);
  assert.equal(actions,0);
  assert.equal(calls.filter(v=>v.kind==='snapshot').length,1);
  await device.tap({strategy:'id',value:'action',sameRowAs:'target'});
  assert.equal(calls.filter(c=>c.kind==='tap').at(-1).ref,'@action');
  replace(i=>i===1?{...initial,postGestureOutcome:'loading'}:initial);
  assert.equal(await device.ensurePage(ready,route),loaded);
  assert.equal(actions,1);
  replace({...initial,nodes:[...initial.nodes,{...button,identifier:'blocked'}]});
  await assert.rejects(device.ensurePage(ready,{...route,stopWhen:t=>stateIn(t,'blocked').status==='ready'}),/WAIT_BLOCKED/);
  assert.equal(actions,1);
  replace({...loaded,nodes:[...loaded.nodes,{...button,index:11}]});
  await assert.rejects(device.tap({strategy:'id',value:'action',sameRowAs:'target'}),/AMBIGUOUS/);
});

test('write preflight does not consume the lease and distinguishes mode, identity and expiration',async t=>{
  const {preflightTestData}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const {guard}=await guardFor(t);
  setRun(t,guard.path);
  const {device}=await phone(t,{nodes:[button]});
  await assert.rejects(preflightTestData(device,0,'recover'),/WRITE_TARGET/);
  await preflightTestData(device,0);
  await assert.rejects(claimTestData(device,testAccountTag('different'),0),/WRITE_ACCOUNT/);
  const claim=await claimTestData(device,accountTag,0);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(301000);
  await assert.rejects(claim.begin(),/WRITE_SCOPE_EXPIRED/);
  // The finally block must not replace the original denial with a socket error.
  await assert.rejects(claim.finish(false),/WRITE_SCOPE_EXPIRED/);
  assert.equal(guard.pendingRun(),undefined);
});

test('independent debug grants cannot cross projects, replay or bypass pending recovery',async t=>{
  const {splitWriteScope,reserveApi}=await import(pathToFileURL(plugin+'/dist/write-guard.mjs'));
  const dir=await mkdtemp(join(tmpdir(),'tl-split-'));
  const accountTags={ios:accountTag,android:testAccountTag('other')};
  const dataTags={ios:testAccountTag('one'),android:testAccountTag('two')};
  const issue=scope=>validateWriteScope({projects,accountTags,dataTags,...scope},projects);
  assert.throws(()=>splitWriteScope(issue({dataTags:{ios:dataTags.ios,android:dataTags.ios}})),/WRITE_SCOPE_INVALID/);
  const parent=issue();
  const scopes=splitWriteScope(parent);
  const reserve=writeScope=>createWriteGuard({runId,dir,storageRoot:dir,environment,targets,writeScope});
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await assert.rejects(reserve(parent),/WRITE_SCOPE_REPLAY/);
  assert.equal(scopes.get('ios').expiresAt,parent.expiresAt);
  const guard=await reserve(scopes.get('ios'));
  setRun(t,guard.path);
  try{
    assert.deepEqual(guard.failures(),[{platform:'ios',pending:undefined}]);
    const ios=await phone(t,{nodes:[button]});
    const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
    await assert.rejects(claimTestData(android.device,accountTags.android,0),/NOT_AUTHORIZED/);
    const claim=await claimTestData(ios.device,accountTags.ios,0);
    await claim.begin();await claim.finish(false);
    assert.deepEqual(guard.failures(),[{platform:'ios',pending:runId}]);
  }finally{await guard.close();}
  await assert.rejects(reserve(scopes.get('ios')),/WRITE_SCOPE_REPLAY/);
  assert.throws(()=>reserveApi(dir,{accountTag}),/WRITE_RECOVERY_REQUIRED/);
  assert.throws(()=>reserveApi(dir,{dataTag:dataTags.ios}),/WRITE_RECOVERY_REQUIRED/);
  const peer=await reserve(scopes.get('android'));
  await peer.close();
});

const rowEdit={strategy:'label',value:'edit_item',role:'Button',sameRowAs:'row-anchor',wordSeparators:true};
const rowPanel={...panel,type:'Cell'};
const rowAnchor={...button,index:4,ref:'anchor',type:'StaticText',identifier:'row-anchor',label:'row title'};
const edit={...button,label:'edit item'};
const editTree={nodes:[rowPanel,rowAnchor,edit]};

test('separator candidates are explicit, exact-first and scoped to one row and role',async t=>{
  const {device,replace}=await phone(t,editTree);
  const {wordSeparators,...exact}=rowEdit;
  assert.equal((await device.state(exact)).status,'missing');
  assert.equal((await device.state(rowEdit)).matchedBy,'word-separators');
  for(const value of ['edit Item','edit items','edit item 2','delete item','item edit','edit__item']){
    replace({nodes:[rowPanel,rowAnchor,{...edit,label:value}]});
    assert.equal((await device.state(rowEdit)).status,'missing');
  }
  for(const change of [{type:'StaticText'},{editable:true},{password:true}]){
    replace({nodes:[rowPanel,rowAnchor,{...edit,...change}]});
    assert.equal((await device.state(rowEdit)).status,'missing');
  }
  replace({nodes:[...editTree.nodes,{...edit,index:5,ref:'other',label:' edit  item '}]});
  assert.equal((await device.state(rowEdit)).status,'ambiguous');
  replace({nodes:[...editTree.nodes,{...rowAnchor,index:5,ref:'other'}]});
  assert.equal((await device.state(rowEdit)).status,'ambiguous');
  // Coincident rectangles in separate cells do not prove ownership.
  replace({nodes:[...editTree.nodes,{...rowPanel,index:6},{...edit,parentIndex:6,index:7,ref:'other'}]});
  assert.equal((await device.state(rowEdit)).matches,1);
  replace({nodes:[rowPanel,rowAnchor,{...rowPanel,index:6},{...edit,parentIndex:6}]});
  assert.equal((await device.state(rowEdit)).status,'missing');
  for(const [change,expected] of [[{interactionBlocked:'covered'},'covered'],[{enabled:false},'disabled']]){
    replace({nodes:[...editTree.nodes,{...edit,index:5,ref:'exact',label:'edit_item',...change}]});
    const state=await device.state(rowEdit);
    assert.equal(state.status,expected);
    assert.equal(state.matchedBy,'exact');
    assert.equal(state.matches,1);
  }
  replace({...editTree,truncated:true});
  assert.equal((await device.state(rowEdit)).status,'unknown');
  replace({nodes:[{...button,resourceId:'a_b:id/edit item',identifier:undefined}]});
  const id={strategy:'id',role:'Button',wordSeparators:true};
  assert.equal((await device.state({...id,value:'a_b:id/edit_item'})).status,'ready');
  assert.equal((await device.state({...id,value:'a b:id/edit_item'})).status,'missing');
  assert.equal((await device.state({...id,value:'edit_item'})).status,'missing');
  await assert.rejects(device.state({...rowEdit,strategy:'text'}),/INVALID_LOCATOR/);
  await assert.rejects(device.state({...rowEdit,role:undefined}),/INVALID_LOCATOR/);
});

test('verified press rechecks the current object and never replays uncertain dispatch',async t=>{
  const done={nodes:[{...button,identifier:'destination'}]};
  let lost=false;
  const {device,replace,calls}=await phone(t,editTree,{onPress:()=>{
    replace(done);
    if(lost)throw Error('reply lost');
  }});
  const check={before:tree=>tree.nodes.some(n=>n.identifier==='row-anchor'),
    after:tree=>tree.nodes.some(n=>n.identifier==='destination'),intervalMs:10,timeoutMs:500};
  const taps=()=>calls.filter(c=>c.kind==='tap');
  await assert.rejects(device.tap(rowEdit),/VERIFICATION_REQUIRED/);
  await assert.rejects(device.tapVerified(rowEdit,{...check,before:()=>false}),/TARGET_CHANGED/);
  await assert.rejects(device.tapVerified({...rowEdit,sameRowAs:undefined},check),/VERIFICATION_REQUIRED/);
  assert.equal(taps().length,0);
  assert.equal((await device.state(rowEdit)).status,'ready');
  replace({nodes:[rowPanel,rowAnchor,{...edit,ref:'rebound'}]});
  assert.equal(await device.tapVerified(rowEdit,check),done);
  assert.deepEqual(taps().map(c=>c.ref),['@rebound']);
  replace(editTree);
  lost=true;
  await assert.rejects(device.tapVerified(rowEdit,check),err=>err.code==='ACTION_UNCERTAIN'&&err.effect==='observed');
  assert.equal(taps().length,2);
  replace(editTree);
  lost=false;
  await assert.rejects(device.tapVerified(rowEdit,{...check,after:()=>false,timeoutMs:80}),
    err=>err.code==='ACTION_UNCERTAIN'&&err.effect==='unverified');
  assert.equal(taps().length,3);
});

test('bounded observation classifies late captures separately and holds the driver until settled',async t=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const {device,calls,replace}=await phone(t,()=>pending);
  const timeout=setTimeout(()=>release(editTree),1000);
  try{
    await assert.rejects(device.waitFor('target',{timeoutMs:50}),err=>err.code==='WAIT_TIMEOUT'&&err.phase==='snapshot');
    await assert.rejects(device.tap('target'),/DEVICE_BUSY/);
    assert.equal(calls.filter(c=>c.kind==='tap').length,0);
  }finally{
    clearTimeout(timeout);
    release(editTree);
  }
  await new Promise(resolve=>setImmediate(resolve));
  replace({...editTree,postGestureOutcome:'loading'});
  await assert.rejects(device.waitPage(()=>true,{intervalMs:10,timeoutMs:50}),err=>
    err.code==='WAIT_TIMEOUT'&&err.observation?.state==='loading');
  replace(editTree);
  assert.equal((await device.state('target')).status,'ready');
});

test('a stalled second read distinguishes a keyboard from an offscreen or unresponsive target',async t=>{
  for(const [props,extra,blocker] of [
    [{},{keyboard:{frame:{x:0,y:72,width:100,height:40}}},'keyboard'],
    [{},{viewport:{width:200,height:32}},'viewport'],
    [{hittable:false},{},'hit'],
    [{},{nodes:[panel,button,{type:'Alert',index:6}]},'modal']
  ]){
    const frame={nodes:[panel,{...button,...props}],...extra};
    let release;
    const slow=new Promise(resolve=>{release=resolve});
    const {device,calls}=await phone(t,n=>n===1?frame:slow,{platform:'android',serial:'tablet'});
    try{
      await assert.rejects(device.waitFor('target',{timeoutMs:180,intervalMs:10}),e=>
        e.code==='WAIT_TIMEOUT'&&e.waitProgress?.completed===1&&e.waitProgress.blocker===blocker&&
        e.waitProgress.pendingMs>0&&e.message.includes('第 2 次观察')&&!e.message.includes('confirm'));
      assert.equal(calls.filter(c=>c.kind==='tap').length,0);
    }finally{release(frame);}
  }
});

test('late capture retains completed checks without leaking the screen or retrying a gesture',async t=>{
  let release;
  const slow=new Promise(resolve=>{release=resolve});
  const frame={nodes:[{type:'android.webkit.WebView',label:'private-text'}]};
  const {device,calls}=await phone(t,n=>n===1?frame:slow);
  try {
    await assert.rejects(device.waitPage(()=>false,{timeoutMs:160,intervalMs:10}),err=>
      err.code==='WAIT_TIMEOUT'&&err.phase==='snapshot'&&err.waitProgress?.completed===1&&
      err.waitProgress.last==='unmet'&&err.waitProgress.matched===0&&
      err.message.includes('已完成 1 次观察')&&err.message.includes('条件未满足')&&
      err.message.includes('WebView')&&!err.message.includes('private-text'));
    assert.equal(calls.filter(c=>c.kind==='tap').length,0);
  }finally{release(frame);}
});

test('only the next wait can compare a tap with the visible scene, without another press or page dump',async t=>{
  const row={...panel,clickable:true};
  const frame={nodes:[row,{...button,clickable:false,label:'private-place'},{index:4,type:'WebView'}]};
  const {device,calls,replace}=await phone(t,frame);
  const timing={timeoutMs:75,intervalMs:100};
  await device.tap('target');
  await assert.rejects(device.waitPage(()=>false,timing),err=>
    err.message.includes('点击前后原生画面一致')&&err.message.includes('上层有可点击控件')&&
    err.message.includes('WebView')&&!JSON.stringify(err).includes('private-place'));
  await assert.rejects(device.waitUntil(()=>false,timing),err=>!err.message.includes('点击前后'));
  await device.tap('target');
  replace({nodes:[button]});
  await assert.rejects(device.waitUntil(()=>false,timing),err=>err.message.includes('点击前后原生画面有变化'));
  await device.tap('target');
  await device.page();
  await assert.rejects(device.waitUntil(()=>false,timing),err=>!err.message.includes('点击前后'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,3);
});

test('a change elsewhere does not hide the tapped label still at the same location',async t=>{
  const target={...button,label:'private-name'};
  const other={index:8,ref:'t',type:'StaticText',label:'one'};
  const {device,calls,replace}=await phone(t,{nodes:[target,other]});
  const timing={timeoutMs:75,intervalMs:100};
  const check=async (node,expected)=>{
    replace({nodes:[target,other]});
    await device.tap('target');
    replace({nodes:[{...other,label:'two'},node]});
    await assert.rejects(device.waitPage(()=>false,timing),err=>
      err.code==='WAIT_TIMEOUT'&&!err.message.includes('private-name')&&
      err.message.includes('原位置仍可见同名同类控件')===expected);
  };
  await check({...target,ref:'new'},true);
  await check({...target,label:'another'},false);
  await check({...target,visible:false},false);
  await check({...target,rect:{...target.rect,x:70}},false);
  assert.equal(calls.filter(c=>c.kind==='tap').length,4);
});

test('tap distinguishes an expired lookup from an unverified effect, with no replay',async t=>{
  let release;
  const stuck=new Promise(resolve=>{release=resolve});
  const frame={nodes:[button,{type:'WebView',index:9}]};
  const {device,calls,replace}=await phone(t,()=>stuck);
  const timer=setTimeout(()=>release(frame),500);
  try{
    await assert.rejects(device.tap('target',{timeoutMs:75}),err=>
      err.code==='WAIT_TIMEOUT'&&err.targetDispatch==='not-started'&&
      err.message.includes('目标点击尚未发送')&&err.message.includes('75 ms'));
    assert.equal(calls.filter(c=>c.kind==='tap').length,0);
    await assert.rejects(device.tap('target'),/DEVICE_BUSY/);
  }finally{clearTimeout(timer);release(frame);}
  await new Promise(resolve=>setImmediate(resolve));
  replace(frame);
  await assert.rejects(device.tapVerified('target',{before:()=>true,after:()=>false,timeoutMs:100,intervalMs:20}),err=>
    err.code==='ACTION_UNCERTAIN'&&err.effect==='unverified'&&!err.targetDispatch&&
    err.message.includes('原位置仍可见同名同类控件')&&err.message.includes('命中 0 次'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  await assert.rejects(device.tap('target',{timeoutMs:120001}),/INVALID_WAIT/);
  replace(editTree);
  await assert.rejects(device.tap(rowEdit,{before:()=>true,timeoutMs:100}),/VERIFICATION_REQUIRED/);
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  replace(frame);
  await assert.rejects(device.tapVerified('target',{before:()=>true,after:()=>{
    throw Object.assign(Error('private-text'),{code:'WAIT_TIMEOUT'});
  }}),err=>err.code==='ACTION_UNCERTAIN'&&!err.message.includes('private-text'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,2);
});

test('wait diagnostics distinguish unstable matches and incomplete observations',async t=>{
  const {device,replace}=await phone(t,editTree);
  await assert.rejects(device.waitPage(()=>true,{timeoutMs:70,stableMs:70,intervalMs:100}),err=>
    err.waitProgress?.last==='stabilizing'&&err.waitProgress.matched===1);
  replace({...editTree,truncated:true});
  await assert.rejects(device.waitPage(()=>true,{timeoutMs:70,intervalMs:100}),err=>
    err.waitProgress?.last==='incomplete'&&err.waitProgress.matched===0);
});

test('ensurePage shares one deadline across navigation and the second observation',async t=>{
  const {device,calls,replace}=await phone(t,editTree);
  const done={nodes:[button]};
  await assert.rejects(device.ensurePage(tree=>tree===done,{
    from:()=>true,timeoutMs:50,intervalMs:10,
    navigate:async()=>{await new Promise(resolve=>setTimeout(resolve,90));replace(done);}
  }),err=>err.code==='WAIT_TIMEOUT');
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,1);
});

test('verified readback inspects an alert without executing automatic dialog actions',async t=>{
  const alert={index:10,type:'Alert',label:'Notice',bundleId:app};
  const dialog={nodes:[alert,{...button,label:'Close',identifier:'dismiss',parentIndex:10}]};
  const {device,calls,replace}=await phone(t,editTree,{
    dialogs:[{app,title:'Notice',kind:'notice',button:'Close'}],
    onPress:()=>{replace(dialog);throw Error('lost');},
  });
  await assert.rejects(device.tapVerified(rowEdit,{
    before:tree=>tree===editTree,after:tree=>tree.nodes[0].type==='Alert',timeoutMs:500
  }),err=>err.code==='ACTION_UNCERTAIN'&&err.effect==='observed');
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('scroll stops on cycles and web container evidence survives missing page checks',async t=>{
  const {device,calls,replace}=await phone(t,n=>({nodes:[{...button,label:n%2?'first':'second'}]}));
  await assert.rejects(device.scrollTo('missing',{maxScrolls:5,timeoutMs:1000,intervalMs:10}),/SCROLL_STOPPED/);
  assert.equal(calls.filter(c=>c.kind==='scroll').length,2);
  const container={nodes:[{type:'android.webkit.WebView',index:1,ref:'view'}]};
  replace(container);
  await assert.rejects(device.waitFor('input',{timeoutMs:80,intervalMs:10}),err=>
    err.observation?.webViews===1&&/WebView/.test(err.message));
  await assert.rejects(device.readFallback('webview'),/FALLBACK_UNAVAILABLE/);
  replace(n=>n<3?container:{nodes:[button]});
  assert.equal((await device.waitFor('target',{timeoutMs:500,intervalMs:10})).ref,'fresh');
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('a missing locator stays missing when no new sample is due, a stalled second read is a timeout',async t=>{
  const {device,calls,replace}=await phone(t,editTree);
  for(let i=0;i<5;i++){
    await assert.rejects(device.waitFor('absent',{timeoutMs:40,intervalMs:250}),err=>err.code==='LOCATOR_MISSING');
  }
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,5);
  replace(n=>n===1?editTree:new Promise(resolve=>setTimeout(()=>resolve(editTree),160)));
  await assert.rejects(device.waitFor('absent',{timeoutMs:80,intervalMs:10}),err=>
    err.code==='WAIT_TIMEOUT'&&err.phase==='snapshot');
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,7);
});

for(const platform of ['android','ios'])test(platform+' separator candidates need a complete frame, bound target and structural ownership',async t=>{
  const {device,replace,calls}=await phone(t,editTree,{platform});
  const check={before:()=>true,after:()=>true,timeoutMs:70,intervalMs:10};
  const other={...rowPanel,type:'Group',index:6,identifier:'other-panel'};
  const split={nodes:[panel,rowAnchor,other,{...edit,parentIndex:6}]};
  for(const tree of [
    {...editTree,visibility:{partial:true}},
    {...editTree,foreground:false},
    {...editTree,locked:true},
    {nodes:[...editTree.nodes,{...edit,index:5,label:'edit_item',ref:undefined,enabled:false}]},
    split,
  ]){
    replace(tree);
    assert.equal((await device.state(rowEdit)).status,'unknown');
    await assert.rejects(device.tapVerified(rowEdit,check),/LOCATOR_UNKNOWN|WAIT_TIMEOUT/);
    await assert.rejects(device.returnTo(rowEdit,{navigate:()=>assert.fail('unexpected navigation')}),/LOCATOR_UNKNOWN/);
  }
  for(const duplicate of [rowAnchor,edit]){
    replace({nodes:[...editTree.nodes,{...duplicate,index:5,ref:undefined}]});
    assert.equal((await device.state(rowEdit)).status,'ambiguous');
    await assert.rejects(device.tapVerified(rowEdit,check),/LOCATOR_AMBIGUOUS/);
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
  // A plain group has no row semantics. An explicit object container can
  // supply ownership. Preserve exact matching without the opt-in.
  replace({nodes:[panel,rowAnchor,edit]});
  await device.tapVerified({...rowEdit,within:'panel'},check);
  await device.tap({strategy:'label',value:'edit item',sameRowAs:'row-anchor'});
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@fresh','@fresh']);
});

const rowSegment={
  start:{strategy:'label',value:'First',role:'StaticText'},
  end:{strategy:'label',value:'Second',role:'StaticText'}
};
const segmentButton={strategy:'label',value:'Remove',role:'Button',rowSegment};
function cards(){
  const item=(type,index,label,x,width)=>({type,index,label,ref:'card'+index,parentIndex:2,
    enabled:true,rect:{x,y:787,width,height:20}});
  return {nodes:[{index:2,type:'Cell'},item('StaticText',3,'First',25,105),item('Button',4,'Remove',168,30),
    item('StaticText',5,'Second',232,105),item('Button',6,'Remove',375,30)]};
}

test('rowSegment binds one complete sibling button between visible labels and rechecks on the action frame',async t=>{
  const {device,replace,calls}=await phone(t,cards());
  const {stateIn}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  assert.equal(stateIn(cards(),segmentButton).status,'ready');
  const next=cards();
  next.nodes[2].ref='current';
  next.nodes.reverse();
  replace(next);
  await device.tap(segmentButton);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@current']);
  const lost=cards();
  lost.nodes.splice(3,2);
  replace(lost);
  assert.equal((await device.state(segmentButton)).status,'unknown');
  await assert.rejects(device.returnTo(segmentButton,{navigate:()=>assert.fail('unsafe navigation')}),/LOCATOR_UNKNOWN/);
  await assert.rejects(device.tapVerified(segmentButton,{before:()=>true,after:()=>true,timeoutMs:60,intervalMs:10}),/LOCATOR_UNKNOWN|WAIT_TIMEOUT/);
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('rowSegment accepts a fully observed positive target on a scrollable page only with local evidence',async t=>{
  const {stateIn}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const page=()=>({...cards(),viewport:{width:430,height:932},
    nodes:cards().nodes.map(n=>({...n,hittable:true})),
    visibility:{partial:true,visibleNodeCount:5,totalNodeCount:30,reasons:['offscreen-nodes','scroll-hidden-below']}});
  const {device,calls}=await phone(t,page());
  assert.equal(stateIn(page(),segmentButton).status,'ready');
  await device.tap(segmentButton);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@card4']);
  for(const change of [
    t=>t.visibility.reasons=[],t=>t.visibility.reasons.push('unknown'),t=>t.truncated=true,
    t=>delete t.viewport,t=>t.nodes[1].hittable=false,t=>delete t.nodes[2].hittable,
    t=>t.nodes[3].interactionBlocked='covered',t=>t.nodes.splice(2,1),
    t=>t.nodes[2].rect.x=100,t=>t.nodes[1].rect.y=950,t=>t.nodes[1].textClipped=true
  ]){
    const tree=page();change(tree);
    const state=stateIn(tree,segmentButton);
    assert.equal(state.status,'unknown',String(change));
    assert.ok(state.observation?.reason);
  }
});

test('rowSegment refuses incomplete, overlapping, unbound and ambiguous geometry without a global fallback',async()=>{
  const {stateIn}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  for(const mutate of [
    (n,t)=>t.visibility={partial:true},(n,t)=>t.truncated=true,(n,t)=>t.foreground=false,(n,t)=>t.locked=true,
    (n,t)=>t.postGestureOutcome='loading',(n,t)=>t.viewport={width:300,height:900},
    n=>n.splice(1,1),n=>n.splice(2,1),n=>n[3].visible=false,n=>n[1].textClipped=true,
    n=>n[2].parentIndex=3,n=>n[3].parentIndex=7,n=>n.shift(),n=>n[0].visible=false,
    n=>delete n[3].ref,n=>delete n[2].ref,n=>n[1].ref='@card4',n=>n[4].ref=n[2].ref,
    n=>n[1].rect.x=270,n=>n[2].rect.x=120,n=>n[2].rect.x=210,n=>n[2].rect.y+=18,
    n=>n[3].rect.y+=20,n=>n[2].rect.width=0,n=>n[1].rect.y=NaN,n=>delete n[2].rect,
    n=>n[2].enabled=false,n=>n[2].hittable=false,n=>n[3].coveredBy=4,
    n=>n.push({...n[1],index:7,ref:undefined}),n=>n.push({...n[2],index:7,ref:undefined}),
    n=>n.push({...n[3],index:7,ref:'another'}),n=>n.push({...n[2],index:7,ref:'another'}),
  ]){
    const tree=cards();
    mutate(tree.nodes,tree);
    assert.notEqual(stateIn(tree,segmentButton).status,'ready',String(mutate));
  }
  for(const invalid of [
    [segmentButton,'target'],[segmentButton],{...segmentButton,wordSeparators:true},
    {...segmentButton,within:'panel'},{...segmentButton,sameRowAs:'first'},
    {...segmentButton,rowSegment:undefined},{...segmentButton,rowSegment:{start:rowSegment.start}},
    {...segmentButton,rowSegment:{...rowSegment,start:{...rowSegment.start,wordSeparators:true}}},
    {...label,within:segmentButton}
  ])assert.throws(()=>stateIn(cards(),invalid),/INVALID_LOCATOR/);
});

test('Android reserves time for one cancelled read, never replays the tap or races the unsettled read',async t=>{
  const real=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>real(ms>7000&&ms<=10000?15:ms));
  let active=false;
  const {device,calls,replace}=await phone(t,async(n,{signal})=>{
    assert.equal(active,false);
    if(n>1)return {nodes:[button]};
    active=true;
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    await new Promise(resolve=>setTimeout(resolve,10));
    active=false;
    signal.throwIfAborted();
  },{platform:'android'});
  const keep=setTimeout(()=>{},1000);
  try{
    await device.tap('target');
    assert.deepEqual(calls.filter(c=>c.kind!=='launch').map(c=>c.kind),['snapshot','snapshot','tap']);
    replace(async()=>{await new Promise(resolve=>setTimeout(resolve,30));return {nodes:[button]};});
    await device.waitFor('target');
    assert.equal(calls.filter(c=>c.kind==='snapshot').length,3);
    replace(()=>{throw Error('device offline');});
    await assert.rejects(device.tap('target'),/device offline/);
    assert.equal(calls.filter(c=>c.kind==='snapshot').length,4);
    assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  }finally{clearTimeout(keep);}
});

test('Android distinguishes no page from a failed condition and respects short deadlines',async t=>{
  const {device,calls,replace}=await phone(t,()=>new Promise(resolve=>setTimeout(()=>resolve({nodes:[button]}),130)),{platform:'android'});
  await assert.rejects(device.tap('target',{timeoutMs:60}),e=>e.targetDispatch==='not-started'&&e.message.includes('首次读屏未完成'));
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,1);
  await new Promise(resolve=>setTimeout(resolve,100));
  replace({nodes:[button]});
  await assert.rejects(device.waitUntil(()=>false,{timeoutMs:60,intervalMs:20}),/实际分支/);
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('Android read timing separates SDK, measured helper samples, local checks and a pending request',async t=>{
  const frame={nodes:[button],androidSnapshot:{backend:'android-helper',elapsedMs:1,foregroundWindowPackage:'private-app',
    presentationFailure:{phase:'complexity',workUnits:'private-state'}}};
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const {device,replace,calls}=await phone(t,n=>n===1?frame:wait,{platform:'android'});
  const guard=setTimeout(()=>release(frame),2000);
  try{
    await assert.rejects(device.waitPage(async()=>{
      await new Promise(resolve=>setTimeout(resolve,20));
      return false;
    },{timeoutMs:180,intervalMs:20}),e=>{
      const stats=e.readTiming;
      assert.equal(e.waitProgress.completed,1);
      assert.equal(stats.requests,2);
      assert.equal(stats.frames,1);
      assert.equal(stats.helperMs,1);
      assert.equal(stats.helperSamples,1);
      assert.ok(stats.conditionMs>=10&&stats.intervalMs>=10&&stats.pendingRequestMs>0);
      assert.ok(stats.longestMs>=stats.pendingRequestMs&&stats.requestMs>=stats.longestMs);
      assert.equal(stats.presentationFailure,'complexity');
      assert.match(e.message,/agent-device 2 次/);
      assert.doesNotMatch(e.message+JSON.stringify(stats),/private|confirm|adb/i);
      return true;
    });
    await assert.rejects(device.tap('target'),/DEVICE_BUSY/);
  }finally{clearTimeout(guard);release(frame);}
  await new Promise(resolve=>setImmediate(resolve));
  replace({nodes:[button],androidSnapshot:{backend:'android-helper',elapsedMs:-50,presentationFailure:{phase:'private'}}});
  await assert.rejects(device.waitPage(()=>new Promise(()=>{}),{timeoutMs:75}),e=>
    e.phase==='condition'&&e.readTiming.frames===1&&e.readTiming.conditionMs>0&&!e.readTiming.pendingRequestMs&&
    !e.readTiming.helperSamples&&!e.message.includes('private'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('Android known helper timeouts permit one read retry, keep explicit causes and never repeat gestures',async t=>{
  const adb=()=>{throw Error('Android snapshot helper failed: adb timed out after 30000ms private-id')};
  const access=()=>{throw Object.assign(Error('private-id'),{details:{androidCaptureFailureReason:'accessibility-timeout'}})};
  const {device,calls,replace}=await phone(t,adb,{platform:'android'});
  await assert.rejects(device.tap('target'),e=>e.targetDispatch==='not-started'&&e.phase==='adb'&&
    e.message.startsWith('Android snapshot helper failed: adb timed out')&&!e.message.includes('private-id')&&
    e.readTiming.requests===2&&e.readTiming.retry==='adb'&&e.readTiming.failure==='adb'&&!e.readTiming.pendingRequestMs);
  replace(access);
  await assert.rejects(device.tap('target',{timeoutMs:500}),e=>e.targetDispatch==='not-started'&&
    e.message.startsWith('Android snapshot helper failed: accessibility timed out')&&!e.message.includes('private-id')&&
    e.readTiming.requests===1&&e.readTiming.failure==='accessibility'&&!e.readTiming.retry);
  replace(n=>n===1?access():{nodes:[button]});
  await device.tap('target');
  replace(n=>n===1?{nodes:[button]}:adb());
  await assert.rejects(device.tapVerified('target',{before:()=>true,after:()=>true}),e=>
    e.code==='ACTION_UNCERTAIN'&&e.targetDispatch===undefined&&e.readTiming.requests===3&&e.readTiming.frames===1&&
    e.readTiming.retry==='adb'&&e.readTiming.failure==='adb'&&!e.message.includes('private-id'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,2);
});

test('Android independent reads do not share metrics or infer ADB latency from helper time',async t=>{
  const {device}=await phone(t,n=>({nodes:[button],androidSnapshot:{backend:'android-helper',elapsedMs:n}}),{platform:'android'});
  const errors=await Promise.all([1,2].map(()=>device.waitUntil(()=>false,{timeoutMs:80,intervalMs:100}).catch(e=>e)));
  assert.deepEqual(errors.map(e=>e.readTiming.helperMs).sort(),[1,2]);
  for(const error of errors){
    assert.equal(error.readTiming.requests,1);
    assert.equal(error.readTiming.frames,1);
    assert.doesNotMatch(error.message,/adb/i);
  }
});

test('a recovered Android read leaves one bounded, numeric timing note with no SDK identifiers',async t=>{
  const key=Symbol.for('testlab.mobile.evidence'),notes=[];
  const previous=globalThis[key];
  globalThis[key]={register:()=>()=>{},note:(...args)=>notes.push(args)};
  try{
    const {device}=await phone(t,n=>{
      if(n===1)throw Error('Android snapshot helper failed: adb timed out after 30000ms private-id');
      return {nodes:[button],androidSnapshot:{backend:'android-helper',elapsedMs:1,foregroundWindowPackage:'private-app'}};
    },{platform:'android'});
    await device.tap('target');
    assert.equal(notes.length,1);
    assert.equal(notes[0][2],false);
    assert.match(notes[0][0],/agent-device 2 次.*手机采集 1 帧.*只读补采 1 次 adb/);
    assert.doesNotMatch(JSON.stringify(notes),/private|confirm|target/);
  }finally{
    if(previous===undefined)delete globalThis[key];else globalThis[key]=previous;
  }
});

// agent-device 0.22.4 wraps its AbortSignal reason in AppError.cause.
// The same code and message also occur on a disconnect or explicit cancel.
function requestCanceled(cause,dispatched='unknown'){
  return Object.assign(Error('request canceled',{cause}),{code:'COMMAND_FAILED',
    details:{reason:'request_canceled',dispatched,hint:'private-hint',requestId:'private-id'}});
}

test('Android SDK cancellation retries only the local soft snapshot, with no gesture replay',async t=>{
  const real=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>real(ms>7000&&ms<=10000?10:ms));
  const keep=setTimeout(()=>{},1000);
  try{
    const abort=async signal=>{
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return signal.reason;
    };
    const {device,calls,replace}=await phone(t,async(n,{signal})=>{
      if(n===1)throw requestCanceled(await abort(signal));
      return {nodes:[button]};
    },{platform:'android'});
    await device.tap('target');
    assert.deepEqual(calls.slice(1).map(c=>c.kind),['snapshot','snapshot','tap']);
    replace(async(n,{signal})=>{throw requestCanceled(n===1?await abort(signal):undefined);});
    await assert.rejects(device.tap('target'),e=>e.code==='READ_CANCELLED'&&e.phase==='snapshot'&&
      e.targetDispatch==='not-started'&&e.readTiming.retry==='cancelled'&&e.readTiming.failure==='cancelled'&&
      e.readTiming.requests===2&&e.readTiming.frames===0&&!e.readTiming.pendingRequestMs&&
      /目标点击尚未发送.*agent-device 2 次/.test(e.message)&&!/private|adb|accessibility|超时/i.test(e.message));
    replace(async(n,{signal})=>{
      if(n===1)await abort(signal);
      throw requestCanceled(new Error('other request'));
    });
    await assert.rejects(device.tap('target'),e=>e.code==='READ_CANCELLED'&&!e.readTiming.retry&&e.readTiming.requests===1);
    assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  }finally{clearTimeout(keep);}
});

test('Android SDK cancellation before a soft cutoff is not a timeout and does not authorize another read',async t=>{
  const {device,calls,replace}=await phone(t,()=>{throw requestCanceled();},{platform:'android'});
  await assert.rejects(device.tap('target'),e=>e.code==='READ_CANCELLED'&&e.waitProgress.completed===0&&
    e.targetDispatch==='not-started'&&e.readTiming.requests===1&&!e.readTiming.retry&&!/超时|private/.test(e.message));
  replace(()=>{throw Error('request canceled');});
  await assert.rejects(device.snapshot(),e=>e.code==='READ_CANCELLED'&&e.readTiming.failure==='cancelled'&&!e.readTiming.retry);
  replace({nodes:[button]});
  const other=requestCanceled();
  await assert.rejects(device.waitPage(()=>{throw other;}),e=>e===other&&!e.readTiming);
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,3);
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('Android SDK gesture cancellation requires verification and never counts as a failed snapshot',async t=>{
  let dispatch='unknown';
  const {device,calls}=await phone(t,{nodes:[button]},
    {platform:'android',onPress:()=>{throw requestCanceled(undefined,dispatch);}});
  await assert.rejects(device.tap('target'),e=>e.code==='ACTION_UNCERTAIN'&&!e.targetDispatch&&
    e.phase==='gesture'&&e.readTiming.frames===1&&!e.readTiming.failure&&!e.readTiming.retry&&
    /操作请求已取消.*先回读/.test(e.message)&&!/private|读屏失败/.test(e.message));
  await assert.rejects(device.tapVerified('target',{before:()=>true,after:()=>true}),e=>
    e.code==='ACTION_UNCERTAIN'&&e.effect==='observed'&&!e.readTiming.failure&&e.readTiming.frames===2);
  dispatch='no';
  await assert.rejects(device.tap('target'),e=>e.code==='ACTION_BLOCKED'&&e.phase==='gesture'&&
    e.targetDispatch==='not-started'&&!e.readTiming.failure&&!e.readTiming.retry);
  assert.deepEqual(calls.slice(1).map(c=>c.kind),['snapshot','tap','snapshot','tap','snapshot','snapshot','tap']);
});

test('Android SDK read cancellation after a tap keeps the effect unknown',async t=>{
  const {device,calls}=await phone(t,n=>{
    if(n===1)return {nodes:[button]};
    throw requestCanceled();
  },{platform:'android'});
  await assert.rejects(device.tapVerified('target',{before:()=>true,after:()=>true}),e=>
    e.code==='ACTION_UNCERTAIN'&&e.effect==='unverified'&&!e.targetDispatch&&e.readTiming.failure==='cancelled'&&
    !e.readTiming.retry&&e.readTiming.requests===2&&e.readTiming.frames===1&&!/private|尚未发送/.test(e.message));
  assert.deepEqual(calls.slice(1).map(c=>c.kind),['snapshot','tap','snapshot']);
});

test('Android SDK dialog cancellation during target lookup stays a gesture failure',async t=>{
  const alert={index:10,type:'Alert',label:'Notice',bundleId:app};
  const tree={nodes:[alert,{...button,label:'Close',identifier:'dismiss',parentIndex:10}]};
  const {device,calls}=await phone(t,tree,{platform:'android',
    dialogs:[{app,title:'Notice',kind:'notice',button:'Close'}],
    onPress:()=>{throw requestCanceled();},
  });
  await assert.rejects(device.tap('target'),e=>e.code==='ACTION_UNCERTAIN'&&e.phase==='gesture'&&
    e.readTiming.frames===1&&!e.readTiming.failure&&!e.readTiming.retry&&/弹窗操作请求已取消/.test(e.message));
  assert.deepEqual(calls.slice(1).map(c=>c.kind),['snapshot','tap']);
});


test('Android returnTo reconciles only its own lost back receipt on two fresh matching frames',async t=>{
  const timer=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>timer(ms===30000?5:ms));
  const keep=setTimeout(()=>{},9000);
  t.after(()=>clearTimeout(keep));
  const source={nodes:[panel]},ready={nodes:[button],appId:app};
  const {device,calls,replace}=await phone(t,n=>n===1?source:ready,{platform:'android',onBack:async({signal})=>{
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    throw requestCanceled(signal.reason);
  }});
  const opts={back:4,navigate:()=>assert.fail('unconfirmed back must not navigate'),restart:true};
  assert.equal(await device.returnTo('target',opts),'back');
  assert.deepEqual(calls.slice(1).map(c=>c.kind),['snapshot','back','snapshot','snapshot']);
  for(const bad of [source,{...ready,truncated:true},{...ready,foreground:false},{...ready,appId:'other'},
    {nodes:[button,{...button,ref:'dupe'}]},{nodes:[{...button,coveredBy:'overlay'}]},
    {nodes:[button,{type:'Alert',index:8,label:'private'}]}]){
    calls.length=0;
    replace(n=>n===1?source:n===2?ready:bad);
    await assert.rejects(device.returnTo('target',opts),e=>e.code==='ACTION_UNCERTAIN'&&
      e.phase==='gesture'&&e.effect==='unverified'&&!/private/.test(e.message));
    assert.deepEqual(calls.map(c=>c.kind),['snapshot','back','snapshot','snapshot']);
  }
});

test('Android returnTo stops on independent cancellation or a known unsent back',async t=>{
  for(const state of ['unknown','no']){
    const {device,calls}=await phone(t,{nodes:[panel]},{platform:'android',
      onBack:()=>{throw requestCanceled(new Error('external'),state);}});
    await assert.rejects(device.returnTo('target',{back:3,restart:true}),{code:state==='no'?'ACTION_BLOCKED':'ACTION_UNCERTAIN'});
    assert.deepEqual(calls.map(c=>c.kind),['launch','snapshot','back']);
  }
});

test('viewport evidence permits inspection of scrolled rows without proving absence or a tap',async t=>{
  const {canInspectViewport}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const frame={nodes:[button],foreground:true,viewport:{width:320,height:600},
    visibility:{partial:true,reasons:['offscreen-nodes','scroll-hidden-below']}};
  assert.equal(canInspectViewport(frame),true);
  for(const override of [{viewport:undefined},{truncated:true},{foreground:false},{locked:true},
    {postGestureOutcome:'loading'},{nodes:[]},{nodes:[{type:'Alert'}]},
    ...[[],['unknown'],['scroll-hidden-above','redacted']].map(reasons=>({visibility:{partial:true,reasons}}))])
    assert.equal(canInspectViewport({...frame,...override}),false);
  const {device,calls}=await phone(t,frame,{platform:'android',serial:'tablet'});
  await assert.rejects(device.waitPage(()=>false,{timeoutMs:100,intervalMs:150}),err=>
    err.waitProgress?.scrollOnly===1&&err.waitProgress.matched===0&&
    err.message.includes('屏外内容')&&!err.message.includes('confirm'));
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

test('unchanged misses switch cadence, reset on page change and still accept late matches',async t=>{
  const facts=[];
  auditSink(t);
  globalThis[Symbol.for('testlab.mobile.evidence')].waitSample=f=>facts.push(f);
  const {device,calls}=await phone(t,n=>({nodes:[{...button,ref:'new'+n,selected:n>5}]}));
  let checks=0;
  const start=performance.now();
  const result=await device.waitPage(()=>++checks===7,{timeoutMs:10000});
  assert.ok(performance.now()-start>=2100);
  assert.equal(result.nodes[0].selected,true);
  assert.deepEqual(facts,[{route:'native',frames:4,phase:'sampling'}]);
  assert.ok(!calls.some(x=>['tap','back','screenshot','scroll'].includes(x.kind)));
});

test('wait evidence distinguishes screen states, resets partial streaks and never serializes contents',async t=>{
  const facts=[];
  auditSink(t);
  globalThis[Symbol.for('testlab.mobile.evidence')].waitSample=f=>facts.push(f);
  const {device,replace}=await phone(t,{nodes:[button]});
  const view={viewport:{width:300,height:800},visibility:{partial:true,reasons:['scroll-hidden-below']}};
  for(const [route,frame] of [
    ['viewport',{nodes:[button],...view}],
    ['webview',{nodes:[{...button,type:'android.webkit.WebView'}]}],
    ['dialog',{nodes:[{...button,type:'Alert'}]}],
    ['partial',{nodes:[button],visibility:{partial:true,reasons:['unknown']}}],
    ['native',{nodes:[button]}]
  ]){
    replace(frame);
    facts.length=0;
    await assert.rejects(device.waitPage(()=>false,{timeoutMs:280,intervalMs:30,observeOnly:true}),e=>
      e.code==='WAIT_TIMEOUT'&&e.waitProgress?.sameFrames>=4&&e.waitProgress?.route===route&&
      !e.message.includes(button.label));
    assert.deepEqual(facts.map(x=>x.phase),['sampling','timeout']);
    assert.ok(facts.every(x=>x.route===route));
    assert.doesNotMatch(JSON.stringify(facts),/confirm|fresh|target/);
  }
  for(const frame of [n=>({nodes:[{...button,label:String(n)}]}),n=>({nodes:[button],...(n%2?view:{})}),
    ()=>({nodes:[button],postGestureOutcome:'loading'}),()=>({nodes:[button],truncated:true})]){
    replace(frame);
    facts.length=0;
    await assert.rejects(device.waitPage(()=>false,{timeoutMs:200,intervalMs:25}),e=>
      e.code==='WAIT_TIMEOUT'&&!e.waitProgress?.route);
    assert.deepEqual(facts,[]);
  }
});

function probes({front=true,reaches=true,network='connected'}={}){
  const calls=[];
  return {calls,state:{
    androidForeground:async()=>{calls.push('foreground');return typeof front==='function'?front():front;},
    androidBringToFront:async()=>{calls.push('bring');front=reaches;return reaches;},
    androidNetwork:async()=>{calls.push('network');return network;}
  }};
}

test('Android attaches to the foreground app without ownership so close leaves it running',async t=>{
  const {calls:shell,state}=probes();
  const {device,calls}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:state});
  const opens=calls.filter(c=>c.kind==='launch');
  assert.equal(opens.length,1);
  assert.equal(opens[0].app,undefined);
  assert.equal(opens[0].serial,'tablet');
  await device.launch();
  assert.equal(calls.filter(c=>c.kind==='launch').length,1,'a second launch only verifies the foreground');
  await device.close();
  assert.equal(calls.some(c=>c.kind==='terminate'),false);
  assert.deepEqual(shell.filter(c=>c!=='network'),['foreground','foreground']);
});

test('Android brings a background app forward like the launcher before attaching',async t=>{
  const {calls:shell,state}=probes({front:false});
  const {calls}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:state});
  assert.deepEqual(shell.slice(0,2),['foreground','bring']);
  assert.equal(calls.find(c=>c.kind==='launch').app,undefined);
});

test('Android keeps the driver-owned launch when foreground is unknown, unreachable, restarted or a custom activity',async t=>{
  for(const [name,options,expectedApp] of [
    ['unknown',{state:probes({front:()=>undefined}).state},app],
    ['unreachable',{state:probes({front:false,reaches:false}).state},app],
    ['activity',{state:probes().state,activity:'.Main'},app],
  ]){
    const {calls}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:options.state,
      ...(options.activity&&{activity:options.activity})});
    assert.equal(calls.find(c=>c.kind==='launch').app,expectedApp,name);
  }
  const {device,calls}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:probes().state});
  await device.terminate();
  await device.launch();
  const owned=calls.filter(c=>c.kind==='launch').at(-1);
  assert.equal(owned.app,app);
});

test('an offline Android device is recorded at open and close without blocking the run',async t=>{
  const key=Symbol.for('testlab.mobile.evidence'),previous=globalThis[key];
  const facts=[];
  globalThis[key]={register:()=>()=>{},note:()=>{},blocked:()=>false,hidden:()=>false,
    deviceNetwork:async(value,phase)=>facts.push([value,phase])};
  t.after(()=>{if(previous===undefined)delete globalThis[key];else globalThis[key]=previous;});
  const {device}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:probes({network:'offline'}).state});
  assert.equal(await device.network(),'offline');
  await device.close();
  assert.deepEqual(facts,[['offline','open'],['offline','check'],['offline','close']]);
  const online=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:probes().state});
  assert.equal(await online.device.network(),'connected');
  assert.equal(facts.length,3);
});

// The service starts the real driver from a module path and marks it. The kit
// must then probe adb, otherwise every managed run would own and end the app.
test('a service-marked driver module enables adb probes and an unmarked one does not',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'testlab-managed-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const log=join(dir,'adb.log'),calls=join(dir,'calls.json');
  stageAdb(join(dir,'sdk'),'tablet',app,log);
  const driver=join(dir,'driver.mjs');
  await writeFile(driver,`import {appendFileSync} from 'node:fs';
const log=(kind,args)=>appendFileSync(${JSON.stringify(calls)},JSON.stringify({kind,app:args?.app})+'\\n');
export const ensureDaemon=async()=>({started:false});
export const createAgentDeviceClient=()=>({
  apps:{open:async a=>log('launch',a),close:async a=>log('terminate',a)},
  sessions:{close:async()=>{}},command:{back:async()=>{}},
  interactions:{press:async()=>{},fill:async()=>{},scroll:async()=>{}},
  capture:{snapshot:async()=>({nodes:[${JSON.stringify(button)}]}),screenshot:async()=>{}}});
`);
  const saved=Object.fromEntries(['TESTLAB_DEVICE_SDK','TESTLAB_ANDROID_PROBES','ANDROID_HOME','ANDROID_SDK_ROOT'].map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(saved))v===undefined?delete process.env[k]:process.env[k]=v;});
  process.env.TESTLAB_DEVICE_SDK=pathToFileURL(driver).href;
  process.env.ANDROID_HOME=join(dir,'sdk');
  delete process.env.ANDROID_SDK_ROOT;
  const {readFile}=await import('node:fs/promises');
  const read=async file=>(await readFile(file,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean);
  for(const marked of [true,false]){
    if(marked)process.env.TESTLAB_ANDROID_PROBES='adb';else delete process.env.TESTLAB_ANDROID_PROBES;
    await rm(log,{force:true});await rm(calls,{force:true});
    const device=await openDevice({platform:'android',serial:'tablet',app,screenshots:false});
    await device.close();
    const opens=(await read(calls)).map(line=>JSON.parse(line));
    const adb=await read(log);
    if(marked){
      assert.ok(adb.some(line=>line.includes('dumpsys activity activities')),adb.join('|'));
      assert.deepEqual(opens.map(o=>o.kind),['launch']);
      assert.equal(opens[0].app,undefined,'attaches without owning the app');
    }else{
      assert.deepEqual(adb,[]);
      assert.equal(opens.find(o=>o.kind==='launch')?.app,app);
    }
  }
});

test('injected drivers never reach adb probes and iOS reports no network state',async t=>{
  const {device,calls}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  assert.equal(calls.find(c=>c.kind==='launch').app,app);
  assert.equal(await device.network(),undefined);
  const ios=await phone(t,{nodes:[button]});
  assert.equal(await ios.device.network(),undefined);
});

test('a wait that times out on Android probes the network and records a mid-run outage',async t=>{
  const key=Symbol.for('testlab.mobile.evidence'),previous=globalThis[key];
  const facts=[];
  globalThis[key]={register:()=>()=>{},note:()=>{},blocked:()=>false,hidden:()=>false,
    deviceNetwork:async(value,phase)=>{facts.push([value,phase]);}};
  t.after(()=>{if(previous===undefined)delete globalThis[key];else globalThis[key]=previous;});
  let network='connected';
  const shells=probes();
  const state={...shells.state,androidNetwork:async()=>{shells.calls.push('network');return network;}};
  const {device}=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet',androidState:state});
  const missing={strategy:'label',value:'never-there',role:'Button'};
  const count=()=>shells.calls.filter(c=>c==='network').length;
  const atOpen=count();
  // Connected device: a wait timeout is not reported as an outage.
  await assert.rejects(device.waitFor(missing,{timeoutMs:150,intervalMs:50,stableMs:0}),/LOCATOR_MISSING|WAIT_TIMEOUT/);
  assert.equal(count(),atOpen+1);
  // A quick second timeout reuses the probe instead of calling adb again.
  network='offline';
  await assert.rejects(device.waitFor(missing,{timeoutMs:150,intervalMs:50,stableMs:0}));
  assert.equal(count(),atOpen+1);
  // Outage during the run: the next eligible timeout records it as an environment fact.
  await new Promise(resolve=>setTimeout(resolve,3100));
  await assert.rejects(device.waitFor(missing,{timeoutMs:150,intervalMs:50,stableMs:0}));
  assert.equal(count(),atOpen+2);
  assert.deepEqual(facts,[['offline','check']]);
  await device.close();
});
