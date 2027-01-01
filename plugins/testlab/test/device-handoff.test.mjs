import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,symlinkSync,realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {cpSync,readFileSync,existsSync} from 'node:fs';
import {duplexPair} from 'node:stream';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {stageDeviceStub} from './device-stub.mjs';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const moduleAt=file=>import(pathToFileURL(join(pkg,file)));
const {Runs}=await moduleAt('dist/runs.mjs');
const {lockDevice}=await moduleAt('dist/device-lock.mjs');
const {openDevice}=await moduleAt('templates/project/kit/device.mjs');
const explore=await moduleAt('dist/explore.mjs');
const target={platform:'android',device:'one',app:'org.example.demo'};
const iosId='00000000-1234567890ABCDEF';
const android={androidDevice:'one',appId:target.app,projects:['android']};
const clean={stopped:true,mode:'graceful',cleanupConfidence:'known',providerReleases:{status:'completed',pending:[]},
  claimsOrphaned:[],claimsUnattributable:[],claimsSuperseded:[]};
function fixture(t,driver) {
  const root=mkdtempSync(join(tmpdir(),'tl-handoff-')),project=join(root,'suite'),data=join(root,'data');
  mkdirSync(project);
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),"export default {workers:1,projects:[{name:'android'},{name:'ios'}]};");
  writeFileSync(join(project,'testlab.environments.json'),'{}');
  writeFileSync(join(project,'demo.spec.ts'),"import {test} from '@playwright/test';test('handoff',async()=>{});");
  const service=new Runs(project,data);
  const devices=['android','ios'].map((platform,i)=>({id:i?iosId:'one',kind:'device',platform,state:'device'}));
  for(const d of devices)service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,0)').run(d.platform+':'+d.id,JSON.stringify(d));
  service.inventory=async()=>({devices});
  service.probeInstallation=async()=>({state:'installed'});
  service.ensureAndroidScreen=async()=>{};
  service.androidState={androidForeground:async()=>true,androidNetwork:async()=>undefined};
  service.iosDriver=async()=>({state:'matched',path:'/mock/driver.xctestrun'});
  service.verifyIOSSnapshot=async()=>{};
  const entry=stageDeviceStub(data);
  writeFileSync(entry,driver??`
    export const state={calls:[],stop:${JSON.stringify(clean)},page:'original'};
    export const ensureDaemon=async({stateDir})=>{
      state.dirs??=[]; state.dirs.push(stateDir);
      return {started:true,stateDir,daemon:{pid:process.pid}};
    };
    export const stopDaemon=async c=>state.shutdown?state.shutdown(c):state.stop;
    export const createAgentDeviceClient=options=>({
      apps:{open:async target=>{state.onOpen?.(options,target);}},
      sessions:{close:async()=>state.onClose?.()},
      capture:{snapshot:async()=>{
        await state.beforeRead?.();
        return {nodes:[{identifier:'go',ref:'n1',label:state.page}]};
      },screenshot:async()=>{throw Error('SENSITIVE_SCREEN');}},
      command:{appState:async()=>state.appState,back:async()=>{state.calls.push('back');await state.back?.();}},
      interactions:{scroll:async()=>state.calls.push('scroll'),press:async()=>state.calls.push('tap')}
    });
  `);
  const sdk=import(pathToFileURL(entry));
  t.after(async()=>{
    const {state}=await sdk;
    for(const id of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(id);await service.status({runId:id,waitFor:'completion',waitMs:5000});
    }
    const session=explore.exploring(service,'android','one');
    if(session)await explore.manage(service,{sessionId:session.id,action:'end'},'owner').catch(()=>{});
    clearTimeout(service.queueTimer);
    service.db.close();
    for(const dir of state.dirs??[])rmSync(dir,{recursive:true,force:true});
    rmSync(root,{recursive:true,force:true});
  });
  const start=options=>service.start({requestId:crypto.randomUUID(),environment:'fixture',purpose:'debug',...options},undefined,'owner');
  const other={dir:join(data,'other')};
  const claim=()=>lockDevice(other,'android','one')();
  return {service,sdk,start,claim,project,other,entry};
}

async function navigationFixture(t,mode){
  const ctx=fixture(t);
  const {service,entry,project}=ctx;
  cpSync(join(pkg,'templates/project/kit'),join(project,'kit'),{recursive:true});
  // Only the SDK is simulated. The test and reporter run in actual Playwright
  // processes. A file records the effect independently of the acknowledgement.
  writeFileSync(entry,"import {appendFileSync,existsSync} from 'node:fs';\n"+readFileSync(entry,'utf8')
    .replace('await state.beforeRead?.();',`if(existsSync('pause-before-send')){
      appendFileSync('paused','1');
      while(existsSync('pause-before-send'))await new Promise(r=>setTimeout(r,20));
    }`)
    .replace("label:state.page","label:existsSync('changed')?'other':existsSync('actions')?'goal':'original'")
    .replace("async()=>state.calls.push('scroll')",`async({direction})=>{
      appendFileSync('actions',direction+' ');
      if(existsSync('lost')) throw Error('connection lost');
    }`));
  if(mode==='lost')writeFileSync(join(project,'lost'),'');
  writeFileSync(join(project,'demo.spec.ts'),`
    import {test,openDevice} from './kit/index.ts';
    import {existsSync,appendFileSync} from 'node:fs';
    const mode=${JSON.stringify(mode)};
    test('navigation',async({lab})=>{
      const device=await openDevice({platform:'android',app:'org.example.demo',screenshots:false,
        ...(mode==='direct'?{sdk:await import(process.env.TESTLAB_DEVICE_SDK)}:{})});
      const late=device.back;
      let competing=false;
      try {
        await lab.ensure({label:'find marker',timeoutMs:8000,
          read:async(_signal,suggestion)=>{
            appendFileSync('reads',suggestion??'R');
            const tree=await device.snapshot();
            return tree.nodes[0].label==='goal'&&mode!=='unconfirmed'?'ready':'unknown';
          },
          assist:{rule:'same account and object',observed:'marker off screen',options:['down','up'],
            navigation:{device,inspect:tree=>{
              if(mode==='race'&&!competing){
                competing=true;
                const busy=e=>appendFileSync('busy',e.message.startsWith('DEVICE_BUSY')?'B':'?');
                late().catch(busy);
                openDevice({platform:'android',app:'org.example.demo'}).catch(busy);
              }
              const reached=tree.nodes[0].label==='goal';
              return {sameAccount:!(reached&&mode==='account'),sameObject:!existsSync('object'),
                samePage:true,unchanged:!(reached&&mode==='effect'),reached};
            }}}
        });
        await lab.check({label:'original rule',actual:mode!=='product',expected:true});
      } finally {await device.close();}
    });
  `);
  const {serveClient}=await moduleAt('dist/protocol.mjs');
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  t.after(()=>{client.destroy();socket.destroy();});
  let id=0;
  const rpc=async(method,params)=>{
    const read=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await read)[0]).result;
  };
  await rpc('initialize');
  const listing=await rpc('tools/list');
  assert.equal(listing.tools.find(x=>x.name==='run_navigate').annotations.dolina.category,'device');
  const call=(name,args,meta={})=>rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':'owner',...meta}});
  const file=name=>existsSync(join(project,name))?readFileSync(join(project,name),'utf8'):'';
  return {...ctx,call,file};
}

for(const mode of ['lost','product','account','object','effect','changed','unconfirmed','decline','cancel','direct','formal','race','revoked']){
  test('navigation assistance with a real worker · '+mode,{timeout:25000},async t=>{
    const {service,start,call,claim,file,project}=await navigationFixture(t,mode);
    const {runId}=start({...android,assistance:true,...(mode==='formal'&&{purpose:'regression'})});
    const response=await call('run_status',{runId,waitFor:'completion',waitMs:12000});
    const {assistance:item}=JSON.parse(response.content[0].text);
    if(['direct','formal'].includes(mode)){
      assert.equal(item,undefined);
      assert.equal(file('actions'),'');
      assert.equal(file('reads'),'R');
      return;
    }
    assert.equal(item?.action,'scroll',JSON.stringify([item,service.report(runId).errors]));
    assert.throws(claim,/设备已被占用/);
    const args={runId,request:item.request,option:0};
    assert.equal((await call('run_assist',args)).isError,true);
    const slot=service.active.get(runId);
    const previous=slot.host;
    slot.host=2147483647;
    assert.equal((await call('run_navigate',args)).isError,true);
    slot.host=previous;
    const assigned=slot.navigation.get('android');
    slot.navigation.set('android',{key:'android:other'});
    assert.equal((await call('run_navigate',args)).isError,true);
    slot.navigation.set('android',assigned);
    for(const meta of [{'dolina/sourceConversation':'other'},{'dolina/userGesture':true},{'dolina/managedRead':true}])
      assert.equal((await call('run_navigate',args,meta)).isError,true);
    assert.equal((await call('run_navigate',{...args,direction:'up'})).isError,true);
    assert.equal(file('actions'),'');
    if(['changed','object'].includes(mode))writeFileSync(join(project,mode),'');
    if(mode==='revoked')writeFileSync(join(project,'pause-before-send'),'');
    if(mode==='cancel')service.cancel(runId);
    else{
      const answer=mode==='decline'?await call('run_assist',{...args,option:-1}):await call('run_navigate',args);
      assert.equal(JSON.parse(answer.content[0].text).state,'delivered');
    }
    if(mode==='revoked'){
      for(let i=0;i<200&&!file('paused');i++)await delay(10);
      const item=service.assistanceReceipt(runId,args.request,'owner').assistanceReceipt;
      assert.equal(item.state,'armed');
      assert.equal(file('paused'),'1');
      service.cancel(runId);
      rmSync(join(project,'pause-before-send'));
    }
    assert.equal((await call('run_navigate',args)).isError,true);
    await service.status({runId,waitFor:'completion',waitMs:10000});
    const report=service.report(runId);
    const receipt=service.assistanceReceipt(runId,item.request,'owner').assistanceReceipt;
    if(mode==='race')assert.equal(file('busy'),'BB');
    assert.equal(file('actions'),['changed','object','decline','cancel','revoked'].includes(mode)?'':'down ',JSON.stringify(report.errors));
    assert.equal(file('reads'),['lost','product','unconfirmed','race'].includes(mode)?'RR':'R');
    assert.equal(receipt.state,({cancel:'closed',revoked:'unconfirmed',decline:'declined',lost:'verified',product:'verified',race:'verified'})[mode]??'blocked');
    assert.equal(report.run.state==='passed',['lost','race'].includes(mode),JSON.stringify(report.errors));
    if(mode==='product')assert.equal(report.cases[0].result,'failed');
    claim();
  });
}

test('handoff drains a pending gesture and fences late calls, including saved methods',async()=>{
  const entered=Promise.withResolvers(),resume=Promise.withResolvers(),calls=[];
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>calls.push('close')},
    command:{back:async()=>calls.push('back')},interactions:{scroll:async()=>{
      entered.resolve();await resume.promise;calls.push('scroll');
    }},
  })};
  const d=await openDevice({...target,serial:'one',sdk});
  const late=d.back,move=d.scroll();
  await entered.promise;
  const closing=d.close();
  try {await assert.rejects(late(),/DEVICE_CLOSED/);assert.deepEqual(calls,[]);}
  finally {resume.resolve();await Promise.all([move,closing]);}
  await assert.rejects(d.launch(),/DEVICE_CLOSED/);
  assert.deepEqual(calls,['scroll','close']);
});

for(const cleanStop of [true,false])test('repair waits for actual device handoff, clean='+cleanStop,{timeout:30000},async t=>{
  const {service,sdk,start,claim,project,entry}=fixture(t);
  const {caseRepair}=await moduleAt('dist/case-repair.mjs');
  const call=args=>caseRepair(service,args,'owner');
  const {state}=await sdk;
  service.capacity=3;
  const stopping=Promise.withResolvers(),resume=Promise.withResolvers();
  state.shutdown=async()=>{
    stopping.resolve();
    await resume.promise;
    return cleanStop?clean:{...clean,cleanupConfidence:'unknown'};
  };
  cpSync(join(pkg,'templates/project/kit'),join(project,'kit'),{recursive:true});
  mkdirSync(join(project,'helpers'));
  const path=join(project,'helpers','read.ts');
  const old="export function readItem(device){return device.state({strategy:'id',value:'expired'});}";
  writeFileSync(path,old);
  writeFileSync(entry,readFileSync(entry,'utf8').replace("identifier:'go'","identifier:'go',selected:true,checked:true"));
  writeFileSync(join(project,'demo.spec.ts'),`
    import {test,openDevice} from './kit/index.ts';
    import {readItem} from './helpers/read';
    test('saved object',async({lab})=>{
      const device=await openDevice({platform:'android',app:'org.example.demo',screenshots:false});
      try{
        const item=await readItem(device);
        if(item.status==='missing')throw Error('LOCATOR_MISSING');
        await lab.check({label:'selection',actual:item.selected,expected:true});
        await lab.check({label:'saved',actual:item.checked,expected:true});
      }finally{await device.close();}
    });
  `);
  const {runId}=start({...android,assistance:true,requiredChecks:['selection','saved']});
  let run,id;
  try{
    await stopping.promise;
    const source=service.report(runId);
    assert.match(JSON.stringify(source.cases),/LOCATOR_MISSING/);
    const caseId=source.cases[0].caseId;
    service.saveDiagnosis({runId,caseId,category:'test',verified:['控件 id 变化']},'owner');
    ({id}=call({action:'prepare',runId,caseId,helper:'helpers/read.ts#readItem',from:'expired',
      to:'go',identity:'selection',effect:'saved'}));
    run=call({action:'verify',id});
    assert.equal(run.state,'queued');
    assert.equal(service.waiting.has(run.runId),true);
    assert.throws(claim,/设备已被占用/);
    assert.equal(state.dirs.length,1);
    assert.equal(readFileSync(path,'utf8'),old);
  }finally{resume.resolve();}
  await service.status({runId:run.runId,waitFor:'completion',waitMs:15000});
  const result=service.report(run.runId);
  assert.equal(state.dirs.length,cleanStop?2:1);
  if(cleanStop){
    assert.equal(result.run.state,'passed',JSON.stringify(result.cases));
    assert.equal(call({action:'status',id}).state,'verified');
    claim();
  }else{
    assert.equal(result.cases.length,0);
    assert.equal(call({action:'status',id}).state,'invalidated');
    assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
  }
  assert.equal(readFileSync(path,'utf8'),old);
});

for(const fault of ['throw','forced','pending'])test('handoff isolates a failed driver stop across projects · '+fault,async t=>{
  const {service,sdk,start,claim}=fixture(t);
  const {state}=await sdk;
  state.shutdown=async()=>{
    if(fault==='throw')throw Error('private details');
    return fault==='forced'?{...clean,mode:'forced',cleanupConfidence:'unknown'}:
      {...clean,providerReleases:{status:'completed',pending:[{}]}};
  };
  const {runId}=start(android);
  await service.status({runId,waitFor:'completion',waitMs:15000});
  const report=service.report(runId);
  assert.equal(report.cases[0]?.result,'passed',JSON.stringify(report.errors));
  assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
  assert.notEqual(report.run.state,'passed');
  assert.match(report.errors.join(' '),/DEVICE_RELEASE_UNVERIFIED/);
  assert.doesNotMatch(JSON.stringify(report),/private details/);
  lockDevice(service,'ios',iosId)();
});

for(const initial of [true,false])test('Android exploration releases a '+(initial?'foreground':'background')+' app without stopping it',async t=>{
  const {service,sdk,claim}=fixture(t);
  const {state}=await sdk;
  let front=initial,owned=false;
  const log=[];
  const check=(serial,app)=>{
    assert.equal(serial,target.device);
    assert.equal(app,target.app);
  };
  service.androidState={
    androidForeground:async(serial,app)=>{check(serial,app);log.push('foreground');return front;},
    androidBringToFront:async(serial,app)=>{check(serial,app);log.push('bring');return front=true;},
    androidNetwork:async()=>undefined,
  };
  state.onOpen=(_,request)=>{
    assert.equal(request.platform,'android');
    assert.equal(request.serial,target.device);
    assert.equal(request.snapshot,false);
    owned=!!request.app;
    log.push(owned?'launch':'attach');
  };
  // Match agent-device: closing a session launched with an app stops it.
  state.onClose=()=>{log.push('close');if(owned)front=false;};
  state.beforeRead=()=>log.push('snapshot');
  const {sessionId}=await explore.start(service,target,'owner');
  assert.throws(claim,/设备已被占用/);
  await explore.manage(service,{sessionId,action:'end'},'owner');
  claim();
  assert.equal(front,true);
  assert.deepEqual(log,['foreground',...initial?[]:['bring'],'attach','foreground','snapshot','close']);
});

test('Android exploration never falls back to an owned launch on uncertain foreground or attach failure',async t=>{
  const {service,sdk,claim}=fixture(t);
  const {state}=await sdk;
  for(const fault of ['missing-probe','unknown','bring-failed','attach-failed','changed']){
    let reads=0;
    const log=[];
    service.androidState=fault==='missing-probe'?undefined:{
      androidForeground:async()=>fault==='unknown'?undefined:fault!=='bring-failed'&&++reads===1,
      androidBringToFront:async()=>false,
      androidNetwork:async()=>undefined,
    };
    state.onOpen=(_,request)=>{
      log.push(request.app?'launch':'attach');
      if(fault==='attach-failed')throw Error('attach failed');
    };
    state.onClose=()=>log.push('close');
    state.beforeRead=()=>log.push('snapshot');
    await assert.rejects(explore.start(service,target,'owner'),
      fault==='attach-failed'?/attach failed/:/ANDROID_FOREGROUND_UNVERIFIED/);
    assert.deepEqual(log,['attach-failed','changed'].includes(fault)?['attach','close']:[]);
    assert.equal(explore.exploring(service,'android',target.device),undefined);
    claim();
  }
});

test('explicit Android exploration activities retain their requested launch target',async t=>{
  const {service,sdk}=fixture(t);
  const {state}=await sdk;
  const opened=[];
  state.onOpen=(_,request)=>opened.push([request.app,request.activity]);
  const {sessionId}=await explore.start(service,{...target,activity:'.Details'},'owner');
  await explore.manage(service,{sessionId,action:'end'},'owner');
  assert.deepEqual(opened,[[target.app,'.Details']]);
});

// The preflight runs in the service. The kit runs in a separate Playwright
// worker. Simulate the app process outside both so that a session close has
// the same observable effect as on an owned agent-device iPhone session.
function iphoneFixture(t) {
  const ctx=fixture(t,`
    import {appendFileSync,existsSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
    export const state={dirs:[]};
    const running=new URL('./running',import.meta.url);
    const log=(action,session)=>appendFileSync(new URL('./events',import.meta.url),
      JSON.stringify({action,session,pid:process.pid})+'\\n');
    export const ensureDaemon=async({stateDir})=>{
      state.dirs.push(stateDir);
      return {started:true,stateDir,daemon:{pid:process.pid}};
    };
    export const stopDaemon=async()=>{log('stop');return ${JSON.stringify(clean)};};
    export const createAgentDeviceClient=({session})=>{
      const appBundleId=${JSON.stringify(target.app)};
      const device_udid=${JSON.stringify(iosId)};
      const check=()=>{
        if(!existsSync(running)||readFileSync(running,'utf8')!==session)throw Error('no live app session');
      };
      return {
        apps:{open:async request=>{
          if(request.app!==appBundleId||request.udid!==device_udid)throw Error('wrong target');
          log('open',session);
          writeFileSync(running,session);
          return {appBundleId};
        }},
        command:{appState:async()=>{
          check();
          log('state',session);
          return {platform:'ios',device_udid,appBundleId,source:'runner',state:'runningForeground'};
        }},
        capture:{snapshot:async()=>{
          check();
          log('snapshot',session);
          if(state.failRead)throw Error('read failed');
          return {appBundleId,nodes:[{identifier:'go',ref:'n1',label:'original'}]};
        },screenshot:async()=>{throw Error('SENSITIVE_SCREEN');}},
        sessions:{close:async()=>{log('close',session);rmSync(running,{force:true});}}
      };
    };
  `);
  delete ctx.service.verifyIOSSnapshot;
  const dir=new URL('.',pathToFileURL(ctx.entry));
  return {...ctx,assertRetained(worker){
    const events=readFileSync(new URL('events',dir),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(events.filter(e=>!['state','snapshot'].includes(e.action)).map(e=>e.action),['open','stop']);
    const session=readFileSync(new URL('running',dir),'utf8');
    assert.ok(session);
    assert.ok(events.filter(e=>e.action!=='stop').every(e=>e.session===session));
    const reads=events.filter(e=>e.action==='snapshot');
    assert.ok(reads.some(e=>e.pid===process.pid),'service read the app');
    if(worker)assert.ok(reads.filter(e=>e.pid!==process.pid).length>=2,'both worker reads reached the app');
    lockDevice(ctx.other,'ios',iosId)();
  }};
}

test('iPhone preflight and successive kit handles share one app session until daemon release',{timeout:25000},async t=>{
  const {project,service,start,assertRetained}=iphoneFixture(t);
  cpSync(join(pkg,'templates/project/kit'),join(project,'kit'),{recursive:true});
  writeFileSync(join(project,'demo.spec.ts'),`
    import {test,openDevice} from './kit/index.ts';
    test('read twice',async({lab})=>{
      for(let i=0;i<2;i++){
        const d=await openDevice({platform:'ios',app:${JSON.stringify(target.app)},screenshots:false});
        try{
          await lab.check({label:'read '+i,actual:(await d.snapshot()).nodes[0].label,expected:'original'});
        }finally{await d.close();}
      }
    });
  `);
  const {runId}=start({iosDevice:iosId,appId:target.app,projects:['ios']});
  await service.status({runId,waitFor:'completion',waitMs:15000});
  const report=service.report(runId);
  assert.equal(report.run.state,'passed',JSON.stringify([report.errors,report.cases]));
  assertRetained(true);
});

test('iPhone exploration releases its daemon without closing the app',async t=>{
  const {service,assertRetained}=iphoneFixture(t);
  const {sessionId}=await explore.start(service,{...target,platform:'ios',device:iosId},'owner');
  await explore.manage(service,{sessionId,action:'end'},'owner');
  assertRetained(false);
});

test('iPhone worker refuses a stale, foreign or concurrent handoff without another launch',async t=>{
  const {entry,project}=fixture(t);
  const session='testlab-'+crypto.randomUUID();
  const config={session:'original',stateDir:project};
  const request={platform:'ios',udid:iosId,app:target.app,relaunch:false};
  const foreground={platform:'ios',device_udid:iosId,appBundleId:target.app,source:'runner',state:'runningForeground'};
  const env=process.env;
  let create;
  try{
    process.env={...env,TESTLAB_HANDOFF_SDK:pathToFileURL(entry).href,TESTLAB_IOS_SESSION:session,
      TESTLAB_DEVICE_STATE_DIR:project,TESTLAB_IOS_UDID:iosId,TESTLAB_IOS_APP_ID:target.app};
    create=(await import(pathToFileURL(join(pkg,'dist/ios-worker.mjs')).href+'?'+crypto.randomUUID())).createAgentDeviceClient;
  }finally{process.env=env;}
  const {state}=await import(pathToFileURL(entry));
  state.onOpen=({session},o)=>state.calls.push([session,o.platform,o.relaunch]);
  state.onClose=()=>state.calls.push('close');
  const fresh=()=>create(config);
  assert.throws(()=>create({...config,stateDir:'other'}),/DEVICE_SCOPE/);
  for(const mismatch of [{source:'session'},{device_udid:'foreign'},{appBundleId:'foreign'},{state:'runningBackground'},{state:'notRunning'}]){
    const d=fresh();
    state.appState={...foreground,...mismatch};
    await assert.rejects(d.apps.open(request),/IOS_SESSION_CHANGED/);
    await d.sessions.close();
  }
  state.appState=foreground;
  const owner=fresh(),other=fresh();
  await assert.rejects(owner.apps.open({...request,app:'other'}),/DEVICE_SCOPE/);
  await owner.apps.open(request);
  await assert.rejects(other.apps.open(request),/DEVICE_BUSY/);
  await other.sessions.close();
  assert.deepEqual(state.calls,[]);
  await owner.apps.open({...request,relaunch:true});
  await owner.sessions.close();
  await assert.rejects(owner.apps.open(request),/DEVICE_CLOSED/);
  const android=fresh();
  await android.apps.open({platform:'android'});
  await android.sessions.close();
  assert.deepEqual(state.calls,[[session,'ios',true],['original','android',undefined],'close']);
});

test('failed iPhone preflight releases the lease without closing or reopening the app',async t=>{
  const {sdk,service,start,assertRetained}=iphoneFixture(t);
  (await sdk).state.failRead=true;
  const {runId}=start({iosDevice:iosId,appId:target.app,projects:['ios']});
  await service.status({runId,waitFor:'completion',waitMs:15000});
  const report=service.report(runId);
  assert.equal(report.cases.length,0);
  assert.match(report.errors.join(' '),/IOS_SNAPSHOT_FAILED/);
  assertRetained(false);
});

test('exploration pins only the verified iPhone runner to its SDK client',async t=>{
  const {service,sdk}=fixture(t);
  const {state}=await sdk;
  const phone={...target,platform:'ios',device:iosId,iosXctestrunFile:'/caller.xctestrun'};
  const runner='/mock/verified.xctestrun';
  const clients=[],checked=[];
  state.onOpen=options=>{clients.push(options.iosXctestrunFile);};
  const start=async args=>{
    const {sessionId}=await explore.start(service,args,'owner');
    try {
      assert.doesNotMatch(JSON.stringify(explore.status(service,{sessionId})),/\.xctestrun/);
    } finally {await explore.manage(service,{sessionId,action:'end'},'owner');}
  };
  for(const status of ['matched','missing','ambiguous','unverified']){
    service.iosDriver=async id=>{checked.push(id);return {state:status,path:runner};};
    await start(phone);
    assert.equal(clients.at(-1),status==='matched'?runner:undefined);
  }
  await start({...target,iosXctestrunFile:runner});
  const sim={platform:'ios',kind:'simulator',id:'sim',state:'Booted'};
  service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,0)').run('ios:sim',JSON.stringify(sim));
  service.inventory=async()=>({devices:[sim]});
  await start({...phone,device:sim.id});
  assert.deepEqual(checked,[iosId,iosId,iosId,iosId]);
  assert.deepEqual(clients,[runner,undefined,undefined,undefined,undefined,undefined]);
});

test('exploration releases its iPhone lease if driver selection fails',async t=>{
  const {service,sdk,other}=fixture(t);
  service.iosDriver=async()=>{throw Error('interrupted');};
  await assert.rejects(explore.start(service,{...target,platform:'ios',device:iosId},'owner'),/interrupted/);
  assert.equal(explore.exploring(service,'ios',iosId),undefined);
  assert.equal((await sdk).state.dirs,undefined);
  lockDevice(other,'ios',iosId)();
});

test('handoff rejects stale scroll, back, changed page, expired lease and foreign owners',async t=>{
  const {service,sdk,claim}=fixture(t);
  const {state}=await sdk;
  const first=await explore.start(service,target,'owner');
  const {sessionId}=first;
  const act=(action,{snapshotId,ref}={},owner='owner')=>explore.manage(service,{sessionId,action,snapshotId,ref},owner);
  assert.throws(claim,/设备已被占用/);
  await assert.rejects(act('back',first,'other'),/属于其他对话/);
  const next=await act('scroll',first);
  assert.equal(next.outcome,'done');
  assert.equal((await act('scroll',first)).outcome,'stale');
  assert.equal((await act('back')).outcome,'stale');
  const fresh=await act('snapshot');
  state.page='different';
  assert.equal((await act('tap',{...fresh,ref:'e1'})).outcome,'stale');
  const latest=await act('snapshot');
  const session=explore.exploring(service,'android','one');
  state.beforeRead=()=>{session.expires=Date.now()-1;};
  await assert.rejects(act('tap',{...latest,ref:'e1'}),/租约已到期/);
  assert.deepEqual(state.calls,['scroll']);
});

test('handoff stops dispatch during an in-flight gesture and records a lost acknowledgement before reading again',async t=>{
  const {service,sdk,claim}=fixture(t);
  const {state}=await sdk;
  await assert.rejects(explore.start(service,target),/对话标识/);
  const first=await explore.start(service,target,'owner');
  const {sessionId}=first;
  const act=(action,view=first)=>explore.manage(service,{sessionId,action,snapshotId:view.snapshotId},'owner');
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  state.back=async()=>{entered.resolve();await resume.promise;throw Error('ack lost');};
  const action=act('back');
  await entered.promise;
  try{
    assert.equal(explore.status(service,{sessionId}).actions[0].outcome,'unknown');
    await assert.rejects(act('end'),/正在执行/);
    await assert.rejects(act('scroll'),/正在执行/);
    assert.throws(claim,/设备已被占用/);
  } finally {resume.resolve();}
  const latest=await action;
  assert.equal(latest.outcome,'unknown');
  assert.notEqual(latest.snapshotId,first.snapshotId);
  assert.equal((await act('back')).outcome,'stale');
  assert.doesNotMatch(explore.draft(service,{sessionId}).code,/device.back/);
  await act('end');
  assert.deepEqual(state.calls,['back']);
  await assert.rejects(act('back',latest),/已结束/);
  claim();
});

test('handoff refuses exploration after failed close and does not release to a queued run',async t=>{
  const {service,sdk,claim,start}=fixture(t);
  const {state}=await sdk;
  const {sessionId}=await explore.start(service,target,'owner');
  state.stop={...clean,claimsOrphaned:[{}]};
  const {runId}=start(android);
  assert.equal(service.row(runId).state,'queued');
  await assert.rejects(explore.manage(service,{sessionId,action:'end'},'owner'),/DEVICE_RELEASE_UNVERIFIED/);
  assert.equal(explore.status(service,{sessionId}).state,'interrupted');
  assert.equal(service.row(runId).state,'error');
  assert.match(service.report(runId).errors.join(' '),/DEVICE_RELEASE_UNVERIFIED/);
  assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
  assert.equal(state.dirs.length,1);
});

test('handoff keeps the failed platform isolated while the independent peer finishes',async t=>{
  const {service,sdk,start,claim}=fixture(t);
  const {state}=await sdk;
  const resume=Promise.withResolvers();
  service.verifyIOSSnapshot=()=>resume.promise;
  state.shutdown=async()=>({...clean,claimsSuperseded:[{}]});
  const run=start({projects:['android','ios'],independentDevices:true,androidDevice:'one',iosDevice:iosId,
    appIds:{ios:target.app,android:target.app}});
  try {
    const result=await service.status({...run.nextForResult.arguments,waitMs:15000});
    assert.deepEqual(result.projectResults,[{project:'android',state:'blocked',released:false}]);
    assert.deepEqual(result.remainingProjects,['ios']);
    assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
    assert.throws(()=>lockDevice(service,'ios',iosId),/设备已被占用/);
  } finally {state.shutdown=undefined;resume.resolve();}
  await service.status({runId:run.runId,waitFor:'completion',waitMs:15000});
  const report=service.report(run.runId);
  assert.equal(report.cases.find(c=>c.project==='ios')?.result,'passed',JSON.stringify(report.errors));
  assert.notEqual(report.run.state,'passed');
  lockDevice(service,'ios',iosId)();
  assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
});

for(const drained of [false,true])test('handoff survives a service crash and checks late proof, drained='+drained,async t=>{
  const {claim,other,project}=fixture(t);
  const program=`
    import {lockDevice} from ${JSON.stringify(pathToFileURL(join(pkg,'dist/device-lock.mjs')).href)};
    const lock=lockDevice(${JSON.stringify(other)},'android','one');
    lock.attach({pid:process.pid,dir:${JSON.stringify(project)}});
    if(${drained})lock.drained();
    process.exit(17);
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',program]);
  assert.equal(result.status,17,result.stderr.toString());
  assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
  const receipt=join(project,'daemon-shutdown.json');
  const report={providerReleases:{pending:[]},claims:{orphaned:[],superseded:[],unattributable:[]}};
  writeFileSync(receipt,JSON.stringify({...report,leaseCleanupFailures:[{}]}));
  assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
  writeFileSync(receipt,JSON.stringify(report));
  if(drained){claim();rmSync(receipt);claim();}
  else assert.throws(claim,/DEVICE_RELEASE_UNVERIFIED/);
});

test('run impact keeps per-platform assertions, baselines and actual callers across independent reruns',async t=>{
  const {service,project,start}=fixture(t);
  const {serveClient}=await moduleAt('dist/protocol.mjs');
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  t.after(()=>{client.destroy();socket.destroy();});
  const rpc=async(method,params)=>{
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
    const {result,error}=JSON.parse((await response)[0]);
    if(error||result.isError)throw Error(error?.message??result.content[0].text);
    return result;
  };
  await rpc('initialize');
  const compare=async(runId,compareRunId,source='owner',brief=true)=>{
    const response=await rpc('tools/call',{name:'run_report',arguments:{runId,compareRunId,brief},
      _meta:{'dolina/sourceConversation':source}});
    assert.doesNotMatch(response.content[0].text,/inputFiles|"modules"|inputRoot/);
    return JSON.parse(response.content[0].text).impact;
  };
  const put=(file,code)=>writeFileSync(join(project,file),code);
  const both=['android','ios'];
  cpSync(join(pkg,'templates/project/kit'),join(project,'kit'),{recursive:true});
  mkdirSync(join(project,'helpers'));
  put('playwright.config.ts',"export default {workers:1,projects:['android','ios'].map(name=>({name,testMatch:name+'.spec.ts'}))};");
  put('helpers/price.ts','export function total(value){return value*2;}');
  put('helpers/android.ts','export function price(){return 12;}');
  put('helpers/ios.ts','export function price(){return 11;}');
  const spec=(p,{data='a',build='b',skip=false,dynamic=false,unknown=false,conflict=false}={})=>put(p+'.spec.ts',[
    "import {test} from './kit/index';",
    "import {price} from './helpers/"+p+"';",
    "import {total} from './helpers/price';",
    "test('checkout',async({lab})=>{",
    "  const value={build:'"+build+"'.repeat(64),data:'"+data+"'.repeat(64),dependencies:'c'.repeat(64)};",
    unknown?'':"  lab.baseline(value);",
    conflict?"  try{lab.baseline({...value,data:'f'.repeat(64)});}catch{}":'',
    dynamic?"  if(false)await import('./helpers/android');":'',
    "  await lab.check({label:'total',expected:22,actual:"+(skip?'22':'total(price())')+"});",
    "});"
  ].join('\n'));
  for(const p of both)spec(p);
  const run=async(projects=both,purpose='regression')=>{
    const {runId}=start({projects,purpose,requiredChecks:['total'],androidDevice:'one',
      ...(projects.length===2?{iosDevice:iosId,independentDevices:true,appIds:{android:target.app,ios:target.app}}:{appId:target.app})});
    await service.status({runId,waitFor:'completion',waitMs:30000});
    const report=service.report(runId);
    assert.deepEqual(report.errors,[]);
    assert.equal(report.cases.length,projects.length,JSON.stringify(report.run));
    return runId;
  };
  const plan=async(runId,source='owner')=>JSON.parse((await rpc('tools/call',{name:'run_report',
    arguments:{runId,brief:true},_meta:{'dolina/sourceConversation':source}})).content[0].text).localPlan;
  put('probe.spec.ts',"import {debugStep} from '@dolina/testlab';import {price} from './helpers/android';debugStep('android-price','price',async()=>{price()});");
  const original=await run(both,'debug');
  const report=service.report(original);
  assert.equal(report.summary.failed,1,JSON.stringify(report.summary));
  assert.equal(report.summary.passed,1);
  assert.equal(report.run.baselines.ios.state,'recorded',JSON.stringify(report.run));
  const events=await service.status({runId:original});
  assert.doesNotMatch(JSON.stringify(events),/inputFiles|sharedDigest|inputRoot/);
  const advice=await plan(original);
  assert.deepEqual(advice.focus,['android'],JSON.stringify(advice));
  assert.deepEqual(advice.deferDuringDebug,['ios'],JSON.stringify(advice));
  assert.equal(advice.code,'same');
  assert.match(advice.next,/需要单步验证时才考虑 select.step/);
  assert.ok(advice.candidates?.[0].methods.some(m=>m.helper==='helpers/android.ts#price'&&!m.changed&&m.step==='android-price'),JSON.stringify(advice));
  assert.equal(await plan(original,'outsider'),undefined);
  put('helpers/android.ts','export function price(){return 11;}');
  const revised=await plan(original);
  assert.equal(revised.code,'changed');
  assert.doesNotMatch(revised.next,/select.step/);
  assert.ok(revised.candidates[0].methods.some(m=>m.helper==='helpers/android.ts#price'&&m.changed&&!m.step));
  assert.deepEqual(revised.deferDuringDebug,['ios']);
  const one=await run(['android']);
  const partial=await compare(one,original);
  assert.deepEqual(partial.priority,['android'],JSON.stringify(partial));
  assert.equal(partial.sameScopeRegression,false);
  assert.equal(partial.changedFiles,1);
  assert.deepEqual(partial.missingProjects,['ios']);
  assert.deepEqual(partial.byProject.ios.missingChecks,['total']);
  assert.equal(partial.byProject.ios.unconfirmedCallers.length,1);
  assert.equal(partial.originalFailures.length,1);
  await assert.rejects(compare(one,original,'someone-else'),/RUN_NOT_FOUND/);
  await assert.rejects(compare(original,one),/COMPARISON_ORDER/);
  const full=await run();
  assert.equal(await plan(full),undefined);
  const complete=await compare(full,original,'owner',false);
  assert.equal(complete.sameScopeRegression,true,JSON.stringify(complete));
  assert.equal(service.report(original).summary.failed,1);
  put('helpers/price.ts','export function total(value){return value+value;}');
  assert.equal((await plan(original)).deferDuringDebug,undefined);
  const shared=await run();
  assert.deepEqual((await compare(shared,full)).priority,both);
  spec('android',{skip:true});
  const skipped=await compare(await run(),shared);
  assert.equal(skipped.byProject.android.unconfirmedCallers.length,1);
  assert.equal(skipped.sameScopeRegression,false);
  for(const [option,reason] of [[{data:'d'},'data'],[{build:'d'},'buildOrDevice'],[{dynamic:true},'openDependencies'],
    [{unknown:true},'unknownBaseline'],[{conflict:true},'unknownBaseline']]){
    spec('android',option);
    const id=await run(['android']);
    const check=await compare(id,shared);
    assert.ok(check.reasons.includes(reason),JSON.stringify(check));
    assert.deepEqual(check.priority,both);
    if(option.conflict)assert.equal(service.report(id).acceptance.fullRegression,false);
  }
});

for(const mode of ['confirmed','changed','declined','arrived','sensitive','cancelled']){
  test('entry suggestion with a real worker · '+mode,{timeout:25000},async t=>{
    const {service,start,call,file,project,entry,sdk,other}=await navigationFixture(t,'entry');
    // Keep the fixture daemon and MCP service. Only the Playwright worker
    // loads this driver. A different ref on every read detects stale taps.
    await sdk;
    writeFileSync(entry,`
      import {appendFileSync,existsSync,readFileSync} from 'node:fs';
      export function createAgentDeviceClient(){
        let frame=0;
        const gesture=kind=>{
          appendFileSync('trace','T');
          appendFileSync('actions',kind+' ');
        };
        return {
          apps:{open:async()=>appendFileSync('opens','1')},
          sessions:{close:async()=>{}},
          command:{back:async()=>gesture('back')},
          interactions:{
            scroll:async()=>gesture('scroll'),
            press:async({ref})=>gesture(ref==='@n'+frame?'tap':'stale')
          },
          capture:{snapshot:async()=>{
            const change=existsSync('answer')?readFileSync('answer','utf8'):'';
            const label=change==='arrived'||existsSync('actions')?'goal':change==='changed'?'other':'original';
            appendFileSync('trace',change?'R':'r');
            return {appBundleId:${JSON.stringify(target.app)},viewport:{width:320,height:640},
              nodes:[{type:'Button',identifier:'go',index:0,ref:'n'+(++frame),label,
                visible:true,enabled:true,hittable:true,rect:{x:10,y:40,width:64,height:44}}]};
          }}
        };
      }
    `);
    writeFileSync(join(project,'demo.spec.ts'),`
      import {test,openDevice} from './kit/index.ts';
      import {appendFileSync} from 'node:fs';
      test('recognize entry',async({lab})=>{
        const d=await openDevice({platform:'ios',app:${JSON.stringify(target.app)},screenshots:false});
        const goal=tree=>tree.nodes[0].label==='goal';
        const isSafe=tree=>tree.nodes[0].label==='original';
        try{
          const recognize=()=>d.ensurePage(goal,{
            entry:(tree,suggestion)=>{
              if(suggestion!=='inspect'||!isSafe(tree))return 'unknown';
              appendFileSync('trace','C');
              return {tap:'go'};
            },
            assist:{label:'recognize',rule:'Only the original entry is valid',observed:'Unknown page',options:['inspect']},
            intervalMs:10,timeoutMs:9000
          });
          const result=await (${JSON.stringify(mode)}==='sensitive'?lab.sensitive(recognize):recognize());
          await lab.check({label:'destination',actual:goal(result),expected:true});
        }finally{await d.close();}
      });
    `);
    const {runId}=start({projects:['ios'],iosDevice:iosId,appId:target.app,assistance:true});
    const response=await call('run_status',{runId,waitFor:'completion',waitMs:12000});
    const {assistance:item}=JSON.parse(response.content[0].text);
    if(mode==='sensitive'){
      assert.equal(item,undefined);
      assert.equal(service.report(runId).run.state,'failed');
      assert.equal(file('actions'),'');
      lockDevice(other,'ios',iosId)();
      return;
    }
    assert.deepEqual(item?.options,['inspect'],JSON.stringify([item,service.report(runId).errors]));
    assert.equal(item.action,undefined);
    assert.throws(()=>lockDevice(other,'ios',iosId),/设备已被占用/);
    const args={runId,request:item.request,option:0};
    assert.equal((await call('run_navigate',args)).isError,true);
    assert.equal((await call('run_assist',args,{'dolina/sourceConversation':'other'})).isError,true);
    assert.equal(file('actions'),'');
    if(mode==='cancelled'){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:10000});
      assert.equal((await call('run_assist',args)).isError,true);
      assert.equal(file('actions'),'');
      lockDevice(other,'ios',iosId)();
      return;
    }
    writeFileSync(join(project,'answer'),mode);
    const answer=await call('run_assist',{...args,option:mode==='declined'?-1:0});
    assert.equal(JSON.parse(answer.content[0].text).state,'delivered');
    assert.equal((await call('run_assist',args)).isError,true);
    await service.status({runId,waitFor:'completion',waitMs:10000});
    const report=service.report(runId);
    assert.equal(file('opens'),'1');
    assert.equal(file('actions'),mode==='confirmed'?'tap ':'',JSON.stringify(report.errors));
    if(mode==='confirmed')assert.match(file('trace'),/RC.*T.*R/);
    if(mode==='changed'||mode==='arrived')assert.match(file('trace'),/R/);
    assert.equal(report.run.state==='passed',mode==='confirmed'||mode==='arrived',JSON.stringify(report.errors));
    lockDevice(other,'ios',iosId)();
  });
}
