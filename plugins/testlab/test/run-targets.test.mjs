import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {Dir,cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {stageDeviceStub} from './device-stub.mjs';
import {stageAdb} from './adb-stub.mjs';

const plugin=process.env.TESTLAB_STAGED_PLUGIN?pathToFileURL(join(process.env.TESTLAB_STAGED_PLUGIN,'dolina-plugin.json')):
  new URL('../packages/plugin/dolina-plugin.json',import.meta.url);
const loadDist=name=>import(new URL('dist/'+name+'.mjs',plugin));
const {appCheck,probeInstallation,trackApp}=await loadDist('readiness');
const {lockDevice}=await loadDist('device-lock');
const {iosDriver,verifyIOSSnapshot}=await loadDist('ios-driver');
const {history,readWorkspace}=await loadDist('workspace');
const {catalog,delivery}=await loadDist('catalog');
const {version,deviceModule}=await loadDist('agent-device');
const {Runs}=await loadDist('runs');
const {clearTargetEnv,preflightTargets,targetReport,retryScope}=await loadDist('run-targets');

const androidDevice='test-android';
const iosDevice='00000000-1234567890ABCDEF';
const appIds={android:'org.example.android',ios:'org.example.ios'};
function fixture(t,turn) {
  const old=process.env;
  process.env=Object.fromEntries(Object.entries(old).filter(([key])=>!key.startsWith('TESTLAB_')));
  const root=mkdtempSync(join(tmpdir(),'testlab-targets-'));
  const project=join(root,'suite'),data=join(root,'data'),cli=join(project,'node_modules/@playwright/test');
  mkdirSync(cli,{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),'');
  // Use the real subprocess, environment filtering, event reader and scheduler,
  // without starting a platform tool or connecting to any device.
  writeFileSync(join(cli,'cli.js'),`
    const fs=require('node:fs');
    const lines=event=>fs.writeSync(3,JSON.stringify(event)+'\\n');
    const env=process.env;
    const selected=Object.fromEntries(['IOS_UDID','ANDROID_SERIAL','IOS_APP_ID','ANDROID_APP_ID','IOS_XCTESTRUN'].map(k=>[k,env['TESTLAB_'+k]]));
    const socket=!!env.TESTLAB_WRITE_SOCKET;
    if (env.TESTLAB_INPUT_DIR && fs.existsSync(env.TESTLAB_INPUT_DIR))
      fs.writeFileSync(env.TESTLAB_RUN_ID+'.wait',env.TESTLAB_INPUT_DIR);
    fs.writeFileSync(env.TESTLAB_RUN_ID,JSON.stringify({selected,socket,serial:process.argv.includes('--workers=1')}));
    lines({kind:'device.target',platform:'ios',revisionVerified:true,device:'injected'});
    if(fs.existsSync('report-devices'))for(const project of ['ios','android']){
      lines({kind:'case.begin',caseId:project,project,deviceKind:'device',title:project,
        deviceLabel:project==='ios'?env.TESTLAB_IOS_UDID:env.TESTLAB_ANDROID_SERIAL});
      lines({kind:'case.end',caseId:project,result:'passed',outcome:'expected'});
    }
    lines({kind:'run.end',status:fs.existsSync('failed')?'failed':'passed'});
  `);
  const service=new Runs(project,data);
  stageDeviceStub(data);
  t.after(async()=>{
    for(const id of [...service.waiting.keys(),...service.active.keys()]) {
      service.cancel(id);
      await service.status({runId:id,waitFor:'completion',waitMs:4000});
    }
    clearTimeout(service.queueTimer);
    service.db.close();
    process.env=old;
    rmSync(root,{recursive:true,force:true});
  });
  const live=[];
  function device(platform,id,kind='device',serial) {
    const model={id,kind,platform,name:platform};
    service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,0)').run(platform+':'+id,JSON.stringify(model));
    const found={...model,state:'device',serial};
    live.push(found);
    return found;
  }
  service.onlineSimulators=async()=>live.filter(d=>d.state==='device');
  service.inventory=async()=>({devices:live});
  service.ensureAndroidScreen=async()=>{};
  service.probeInstallation=async(found,app)=>{
    if(!found||found.state!=='device')return {state:found?.state??'offline'};
    if(appIds[found.platform]!==app)return {state:'missing'};
    return {state:'installed',version:'1.2',build:found.platform==='ios'?'42':'43'};
  };
  service.iosDriver=async()=>({state:'matched',path:'/mock/driver.xctestrun'});
  const snapshots=[];
  service.verifyIOSSnapshot=async(_sdk,_dir,...args)=>{snapshots.push(args.slice(0,3));};
  const start=options=>service.start({requestId:randomUUID(),environment:'fixture',...options},undefined,'original',
    undefined,undefined,undefined,undefined,undefined,false,undefined,turn);
  const done=async({runId})=>{
    // One quiet subscription window is not a terminal state. A real pair
    // of Playwright workers can still be starting on a loaded test host.
    for(let window=0;window<5;window++){
      const status=await service.status({runId,waitFor:'completion',waitMs:6000});
      if(!['queued','running','building'].includes(status.state))break;
    }
    return service.report(runId);
  };
  const payload=({runId})=>JSON.parse(readFileSync(join(project,runId),'utf8'));
  return {service,project,start,done,payload,device,snapshots};
}

test('a real Playwright entry wait sends its own live frame and continues the original assertion once', {timeout:45000},async t=>{
  const {service,project,start,device,done}=fixture(t);
  device('android',androidDevice);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  cpSync(new URL('templates/project/kit/',plugin),join(project,'kit'),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}],workers:1}");
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  writeFileSync(join(project,'entry.spec.ts'),`
    import {test,openDevice} from './kit/index';
    import {writeFileSync} from 'node:fs';
    test('verify destination',async({lab})=>{
      let clicks=0,seq=0;
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}},
        interactions:{press:async({ref})=>{if(ref!=='@r'+seq)throw Error('stale');clicks++;}},
        capture:{
          snapshot:async()=>({appId:'org.example.android',nodes:[{index:0,ref:'r'+(++seq),enabled:true,
            identifier:clicks?'goal':'source',type:'Button',label:'section',rect:{x:10,y:80,width:80,height:20}}]}),
          screenshot:async({path})=>writeFileSync(path,Buffer.from('${png}','base64'))
        }
      })};
      const d=await openDevice({sdk,platform:'android',app:'org.example.android'});
      try{
        await lab.step('find section',async()=>{
          const tree=await d.waitPage(t=>t.nodes[0].identifier==='goal',{
            intent:'entry',intervalMs:10,timeoutMs:12000,
            assist:{label:'source',rule:'check section',observed:'ambiguous source',options:['other','section']},
            entry:(t,hint)=>hint==='section'&&t.nodes[0].identifier==='source'?{tap:'source'}:'unknown'
          });
          await lab.check({label:'original',expected:true,actual:clicks===1&&tree.nodes[0].identifier==='goal'});
        });
      }finally{await d.close();}
    });
  `);
  const receipt=start({projects:['android'],appId:appIds.android,androidDevice,assistance:true});
  const {runId}=receipt;
  const {value}=await service.interactiveStatus({runId,waitFor:'completion',waitMs:12000},'original');
  assert.ok(value.assistance,JSON.stringify(service.report(runId)).slice(-2000));
  const {request}=value.assistance;
  assert.equal(receipt.execution.entryAdvice,'declared-only');
  assert.equal(receipt.execution.entryKit,'template');
  assert.deepEqual(service.assistanceFrame(runId,request,'original',true),{type:'image',mimeType:'image/png',data:png});
  service.assistanceFrame(runId,request,'original',true);
  service.replyAssistance({runId,request,option:1},'original');
  assert.equal(service.assistanceFrame(runId,request,'original'),undefined);
  const report=await done(receipt);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.checks[0].label,'original');
  assert.deepEqual(attempt.observations.filter(o=>o.kind==='pageDecision').map(o=>o.reason),['assist']);
  assert.equal(service.assistanceReceipt(runId,request,'original').assistanceReceipt.state,'verified');
  const {executionReview}=await loadDist('workflow');
  const receipts=service.db.prepare("SELECT at,body FROM events WHERE run=? AND json_extract(body,'$.kind')='assist.receipt' ORDER BY seq").all(runId);
  const {assistance}=executionReview(report,{assistance:true},receipts);
  assert.deepEqual([assistance.framesOffered,assistance.requests,assistance.delivered,assistance.verified],[1,1,1,1]);
  assert.equal(assistance.outcomes[0].state,'verified');
  assert.ok(!JSON.stringify(assistance).includes(request));
});

test('a real worker reports a stalled page early and retains the original failed condition', {timeout:30000},async t=>{
  const {service,project,start,device,done}=fixture(t);
  device('android',androidDevice);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  cpSync(new URL('templates/project/kit/',plugin),join(project,'kit'),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}],workers:1}");
  writeFileSync(join(project,'state.spec.ts'),`
    import {test,openDevice} from './kit/index';
    test('loading',async({lab})=>{
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}},
        capture:{snapshot:async()=>({appId:'org.example.android',nodes:[{index:0,identifier:'private-panel',type:'Group'}]})}
      })};
      const d=await openDevice({sdk,androidState:{androidNetwork:async()=>'connected'},platform:'android',
        app:'org.example.android',screenshots:false});
      try{
        await lab.step('private-step',()=>lab.sensitive(()=>d.waitPage(t=>t.nodes[0].identifier==='goal',{
          diagnose:()=> 'placeholder',publishSensitiveSignal:true,intervalMs:40,timeoutMs:7000
        })));
      }finally{await d.close();}
    });
  `);
  const receipt=start({projects:['android'],appId:appIds.android,androidDevice,assistance:true});
  const {value}=await service.interactiveStatus({runId:receipt.runId,afterSeq:0,waitFor:'completion',waitMs:12000},'original');
  assert.equal(value.waitReview?.page,'placeholder');
  assert.equal(value.state,'running');
  assert.doesNotMatch(JSON.stringify(value.waitReview),/private-|artifactId/);
  const report=await done(receipt);
  assert.equal(report.run.state,'failed');
  const {executionReview}=await loadDist('workflow');
  const result=executionReview(report,{assistance:true});
  assert.equal(result.items[0].diagnostic.page,'placeholder');
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  assert.equal(result.assistance.requests,0);
});

for(const large of process.platform==='darwin'?[false,true]:[false])
test('a real Playwright stalled viewport offers one live review without a model action or a new deadline'+(large?' (oversized image)':''),{timeout:30000},async t=>{
  const {service,project,start,device,done}=fixture(t);
  device('android',androidDevice);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  cpSync(new URL('templates/project/kit/',plugin),join(project,'kit'),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}],workers:1}");
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
  writeFileSync(join(project,'viewport.spec.ts'),`
    import {test,openDevice} from './kit/index';
    import {writeFileSync} from 'node:fs';
    test('observed viewport',async({lab})=>{
      let reads=0,scrolls=0,second=false;
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}},
        interactions:{scroll:async()=>{scrolls++}},
        capture:{
          snapshot:async()=>({appId:'org.example.android',viewport:{width:360,height:640},
            visibility:{partial:true,reasons:['offscreen-nodes','scroll-hidden-below']},
            nodes:[{index:0,identifier:(second?scrolls===1:++reads>24)?'goal':'panel',type:'Group'}]}),
          screenshot:async({path})=>writeFileSync(path,Buffer.concat([Buffer.from('${png}','base64'),Buffer.alloc(${large?2097152:0})]))
        }
      })};
      const d=await openDevice({sdk,platform:'android',app:'org.example.android',screenshots:'all'});
      try{
        await lab.step('waiting for visible goal',async()=>{
          const tree=await d.waitPage(t=>t.nodes[0].identifier==='goal',{intervalMs:60,timeoutMs:16000});
          await lab.check({label:'original',expected:'goal',actual:tree.nodes[0].identifier});
        });
        await lab.step('bounded viewport',async()=>{
          second=true;
          const tree=await d.waitPage(t=>t.nodes[0].identifier==='goal',{intervalMs:40,timeoutMs:4000,
            viewport:{direction:'down',when:t=>t.nodes[0].identifier==='panel'}});
          await lab.check({label:'after scroll',expected:'goal',actual:tree.nodes[0].identifier});
        });
      }finally{await d.close();}
    });
  `);
  const receipt=start({projects:['android'],appId:appIds.android,androidDevice,assistance:true});
  const {runId}=receipt;
  const {value}=await service.interactiveStatus({runId,afterSeq:0,waitFor:'completion',waitMs:12000},'original');
  assert.ok(value.waitReview,JSON.stringify(value).slice(-800));
  assert.equal(value.waitReview.frames,4);
  assert.equal(value.assistance,undefined);
  const frame=service.artifact(runId,value.waitReview.artifactId);
  if(large){
    assert.equal(frame.contentType,'image/jpeg');
    assert.ok(Buffer.from(frame.body,'base64').length<=2097152);
  }else assert.equal(frame.body,png);
  const report=await done(receipt);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.cases[0].attempts[0].checks[0].label,'original');
  assert.equal(report.cases[0].attempts[0].observations.find(o=>o.kind==='pageDecision').frameStatus,'attached');
  assert.deepEqual(report.cases[0].attempts[0].observations.filter(o=>o.kind==='pageScroll'),[
    {kind:'pageScroll',label:'等待期间滚动核验',frames:5,direction:'down',receipt:'received',outcome:'reached'}
  ]);
});

test('report cases use the verified hardware for each platform, never runner-supplied serials or device types',async t=>{
  const {project,device,start,done}=fixture(t);
  device('android','Test_AVD','emulator','emulator-5700').name='Pixel 7';
  device('ios',iosDevice,'simulator').name='Test Lab · iPhone 16 · 1a2b3c';
  writeFileSync(join(project,'report-devices'),'');
  const report=await done(start({projects:['android','ios'],iosDevice,androidDevice:'Test_AVD',appIds}));
  assert.equal(report.run.state,'passed');
  assert.deepEqual(report.cases.map(c=>[c.project,c.deviceLabel,c.deviceKind]),
    [['ios','iPhone 16','simulator'],['android','Pixel 7','emulator']]);
});

test('source tasks resolve the registered AVD and reject an inherited phone before installation',async t=>{
  const {service,device}=fixture(t);
  const serial='emulator-5700';
  device('android','sample_avd','emulator',serial).name='Pixel 7';
  device('android','phone');
  const key='TESTLAB_ANDROID_SERIAL';
  const env={[key]:serial,TESTLAB_ANDROID_AVD:'inherited'};
  clearTargetEnv(env,{[key]:serial});
  assert.equal(env.TESTLAB_ANDROID_AVD,undefined);
  const bindings=[{platform:'android',key,apps:new Map()}];
  const receipts=[];
  const check=()=>preflightTargets(service,{bindings,env,plan:{},record:target=>receipts.push(target)});
  assert.equal((await check()).android,undefined);
  assert.equal(receipts[0].deviceKind,'emulator');
  assert.equal(receipts[0].deviceLabel,'Pixel 7');
  assert.equal(env.TESTLAB_ANDROID_AVD,'sample_avd');
  env[key]='phone';
  await assert.rejects(check,/源码运行不支持直接安装到真机/);
});

test('iOS source builds can identify a booted simulator without probing a phone or inferring an install',async t=>{
  const {service,device}=fixture(t);
  const sim=device('ios',iosDevice,'simulator');
  Object.assign(sim,{deviceType:'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro',state:'Booted'});
  service.inventory=async options=>{
    assert.deepEqual(options,{simulatorPlatforms:['ios']});
    return {devices:[sim]};
  };
  const receipts=[];
  const key='TESTLAB_IOS_UDID';
  const check=()=>preflightTargets(service,{bindings:[{platform:'ios',key,apps:new Map()}],
    env:{[key]:iosDevice},plan:{},record:target=>receipts.push(target)});
  await check();
  assert.deepEqual(receipts,[{platform:'ios',device:iosDevice,deviceKind:'simulator',deviceLabel:'iPhone 16 Pro',
    state:'ready',revisionVerified:false}]);
  sim.kind='device';
  await check();
  assert.equal(receipts.length,1);
});

test('dual run binds both registered devices and app versions; retry retains targets, purpose and checks but no write grant', async t=>{
  const {service,project,start,done,payload,device,snapshots}=fixture(t);
  Object.assign(device('ios',iosDevice),{name:'Private owner',marketingName:'iPhone 16 Pro'});
  device('android',androidDevice).name=androidDevice;
  service.db.prepare('INSERT INTO platform_targets VALUES(?,?,?,?)').run('android','local','release-test','refs/heads/release-test');
  const scope={projects:['android'],accountTag:'abcd1234efef1234'};
  const options={requestId:'dual',projects:['ios','android'],iosDevice,androidDevice,appIds,purpose:'debug',
    requiredChecksByProject:{android:['one'],ios:['two']},writeScope:scope};
  writeFileSync(join(project,'failed'),'');
  const first=start(options);
  assert.equal(start({...options,appIds:{ios:appIds.ios,android:appIds.android}}).runId,first.runId);
  const {run}=await done(first);
  assert.equal(run.state,'error');
  assert.equal(run.targets.ios.snapshot,'verified');
  assert.equal(run.targets.ios.deviceKind,'device');
  assert.equal(run.targets.ios.deviceLabel,'iPhone 16 Pro');
  assert.equal(run.targets.android.deviceKind,'device');
  assert.equal(run.targets.android.deviceLabel,undefined);
  assert.doesNotMatch(JSON.stringify(run.targets),/Private owner/);
  assert.equal(run.targets.ios.build,'42');
  assert.equal(run.targets.android.build,'43');
  assert.equal(run.targets.android.configuredRevision,'release-test');
  assert.equal(run.targets.android.requestedRevision,undefined);
  assert.equal(run.targets.android.revisionVerified,false);
  assert.equal(run.targets.ios.revisionVerified,false);
  assert.deepEqual(snapshots,[[iosDevice,appIds.ios,'/mock/driver.xctestrun']]);
  assert.equal(JSON.stringify(run).includes('driver.xctestrun'),false);
  assert.deepEqual(payload(first),{serial:true,socket:true,selected:{
    IOS_UDID:iosDevice,ANDROID_SERIAL:androidDevice,IOS_APP_ID:appIds.ios,ANDROID_APP_ID:appIds.android,
    IOS_XCTESTRUN:'/mock/driver.xctestrun'}});
  assert.equal(service.row(first.runId).params.includes(scope.accountTag),false);
  assert.throws(()=>service.retry({...first,requestId:'no',writeScope:scope}),/WRITE_SCOPE_INVALID/);
  assert.throws(()=>start({...options,requestId:'repeat',repeat:2}),/WRITE_SCOPE_INVALID/);
  assert.throws(()=>service.start({...options,environment:'fixture'}),/WRITE_SCOPE_INVALID/);
  rmSync(join(project,'failed'));
  service.db.prepare("UPDATE platform_targets SET branch='moved' WHERE platform='android'").run();
  const retry=service.retry({...first,requestId:'retry'});
  const second=await done(retry);
  assert.equal(second.run.state,'passed');
  assert.equal(second.run.purpose,'debug');
  assert.equal(second.run.targets.android.configuredRevision,'release-test');
  assert.equal(second.run.targets.android.requestedRevision,undefined);
  assert.deepEqual(second.run.requiredChecksByProject,options.requiredChecksByProject);
  assert.deepEqual(payload(retry),{...payload(first),socket:false});
  assert.equal(service.list('regression').length,0);
  assert.equal(service.list('debug').length,2);
});

test('unregistered, unselected, offline, unauthorized, wrong app and busy device are distinct',async t=>{
  const {service,start,done,device,project}=fixture(t);
  const options={projects:['android'],appId:appIds.android,androidDevice};
  assert.throws(()=>start(options),/DEVICE_UNREGISTERED/);
  const phone=device('android',androidDevice);
  const absent=await done(start({...options,androidDevice:undefined}));
  assert.match(absent.errors.join(),/DEVICE_NOT_SELECTED/);
  assert.throws(()=>start({...options,appId:undefined}),/APP_NOT_SELECTED/);
  assert.throws(()=>start({...options,appIds}),/appId/);
  assert.throws(()=>start({...options,iosDevice}),/iOS/);
  assert.throws(()=>start({projects:['ios','android'],appIds:{ios:appIds.ios}}),/appIds/);
  assert.throws(()=>start({projects:['android'],androidDevice:'../x'}),/Android/);
  for(const state of ['offline','unauthorized']) {
    phone.state=state;
    const receipt=start(options);
    const report=await done(receipt);
    assert.match(report.errors.join(),new RegExp('DEVICE_'+state.toUpperCase()));
    assert.equal(report.run.outcome,'blocked');
    assert.equal(existsSync(join(project,receipt.runId)),false);
  }
  phone.state='device';
  const wrong=await done(start({...options,appId:'org.wrong'}));
  assert.match(wrong.errors.join(),/APP_NOT_INSTALLED/);
  const release=lockDevice(service,'android',androidDevice);
  const checked=await appCheck(service,{app:appIds.android,platform:'android',device:androidDevice},'original');
  assert.equal(checked.devices[0].state,'busy');
  const queued=start(options);
  assert.equal(queued.state,'queued');
  assert.match(service.queueReason(queued.runId),/占用/);
  release();
  service.dispatch();
  assert.equal((await done(queued)).run.state,'passed');
});

test('a busy phone automatically starts the same queued run once, only if the target is still usable',async t=>{
  const {service,project,start,device,payload}=fixture(t);
  const phone=device('android',androidDevice);
  const request={projects:['android'],androidDevice,appId:appIds.android,purpose:'debug'};
  const cli=join(project,'node_modules/@playwright/test/cli.js');
  writeFileSync(cli,`require('node:fs').appendFileSync('starts',process.env.TESTLAB_RUN_ID+'\\n');`+readFileSync(cli,'utf8'));
  const issued=[];
  for(const mode of ['release','cancel','lost']){
    const release=lockDevice(service,'android',androidDevice);
    let receipt;
    try{
      const check=await appCheck(service,{platform:'android',app:appIds.android,device:androidDevice},'original');
      assert.equal(check.devices[0].state,'busy');
      assert.match(check.next,/排队一次/);
      const options={...request,requestId:mode};
      receipt=start(options);
      assert.equal(receipt.state,'queued');
      assert.equal(start(options).runId,receipt.runId);
      assert.equal(receipt.nextForResult.arguments.runId,receipt.runId);
      assert.equal((await service.status({...receipt.nextForResult.arguments,waitMs:5})).state,'queued');
      assert.equal(existsSync(join(project,receipt.runId)),false);
      if(mode==='cancel')service.cancel(receipt.runId);
      if(mode==='lost')phone.state='offline';
    }finally{release();}
    const result=await service.status({...receipt.nextForResult.arguments,waitMs:8000});
    if(mode==='release'){
      assert.equal(result.state,'passed');
      assert.equal(payload(receipt).selected.ANDROID_SERIAL,androidDevice);
      issued.push(receipt.runId);
    }else{
      assert.equal(result.state,mode==='cancel'?'cancelled':'error');
      if(mode==='lost')assert.match(service.report(receipt.runId).errors.join(),/DEVICE_OFFLINE/);
      assert.equal(existsSync(join(project,receipt.runId)),false);
    }
    assert.deepEqual(readFileSync(join(project,'starts'),'utf8').trim().split('\n'),issued);
  }
});

test('same-turn filters require a distinct whole tag to rule out an overlapping write',async t=>{
  const {service,start,device}=fixture(t,randomUUID());
  device('android',androidDevice);
  const projects=['android'],writeScope={projects,accountTag:'0123456789abcdef'};
  const select=grep=>start({projects,androidDevice,appId:appIds.android,writeScope,select:{grep}});
  const release=lockDevice(service,'android',androidDevice);
  try{
    const a=select('@alpha$');
    const b=select('@beta$');
    assert.notEqual(a.runId,b.runId);
    for(const grep of ['@alpha','@alpha$','@bet.$','@beta$','',undefined]){
      assert.throws(()=>select(grep),/WRITE_TURN_REPLAY/);
    }
    assert.equal(service.waiting.size,2);
    for(const {runId} of [a,b])assert.equal(service.cancel(runId).state,'cancelled');
  }finally{release();}
});

test('daily series requires a bounded plan on a host turn and an ordinary formal catalog write',t=>{
  const {service,project,start,device}=fixture(t,randomUUID());
  device('android',androidDevice);
  service.capacity=0;
  const projects=['android'],writeScope={projects,accountTag:'0123456789abcdef'};
  const flow={id:'sample',title:'Sample',projects,grep:'@sample$',requiredChecks:['added','removed']};
  writeFileSync(join(project,'sample.spec.ts'),"test('Sample @sample',async()=>{});test('Special @special',async()=>{});");
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([
    flow,{...flow,id:'special',title:'Special',grep:'@special$',special:true}
  ]));
  const [{catalogKey}]=catalog(service).catalog;
  const [special]=catalog(service,{special:true}).catalog;
  const request={projects,androidDevice,appId:appIds.android,purpose:'regression',catalogKey,writeScope,dailySeries:{limit:2}};
  for(const dailySeries of [null,{},[],{limit:1},{limit:101},{limit:2.5},{limit:'2'},{limit:2,round:1},
    {limit:2,previousRunId:'forged'},{limit:2,previousRunId:randomUUID()}])
    assert.throws(()=>start({...request,dailySeries}),/WRITE_SERIES/);
  for(const options of [{purpose:'debug'},{catalogKey:undefined},{catalogKey:special.catalogKey},
    {unattended:true},{writeScope:undefined},{writeScope:{...writeScope,disposition:'keep-current'}}])
    assert.throws(()=>start({...request,...options}),/WRITE_SERIES/);
  // A turn supplied as an argument cannot stand in for host metadata.
  assert.throws(()=>service.start({...request,requestId:randomUUID(),environment:'fixture',sourceTurn:randomUUID()},
    undefined,'original'),/WRITE_SERIES/);
  assert.equal(service.db.prepare('SELECT count(*) n FROM runs').get().n,0);
  const first=start(request);
  assert.equal(first.state,'queued');
  assert.throws(()=>start({...request,dailySeries:{limit:2,previousRunId:first.runId}}),/WRITE_SERIES|WRITE_TURN_REPLAY/);
  assert.equal(service.waiting.size,1);
  service.cancel(first.runId);
  assert.throws(()=>start({...request,dailySeries:{limit:2,previousRunId:first.runId}}),/WRITE_SERIES|WRITE_TURN_REPLAY/);
  assert.equal(service.waiting.size,0);
});

test('only a queued cancellation frees a same-turn write, never a worker claiming release',async t=>{
  const {service,start,done,project,device}=fixture(t,randomUUID());
  device('android',androidDevice);
  const projects=['android'];
  const request={projects,androidDevice,appId:appIds.android,writeScope:{projects,accountTag:'0123456789abcdef'}};
  const release=lockDevice(service,'android',androidDevice);
  try{
    const queued=start(request);
    assert.equal(queued.state,'queued');
    assert.throws(()=>start(request),/WRITE_TURN_REPLAY/);
    assert.throws(()=>start({...request,select:{grep:''}}),/WRITE_TURN_REPLAY/);
    assert.equal(service.cancel(queued.runId).state,'cancelled');
    assert.equal(service.waiting.size,0);
  }finally{release();}
  writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),`
    const fs=require('node:fs');
    const emit=event=>fs.writeSync(3,JSON.stringify(event)+'\\n');
    emit({kind:'run.cancelledQueued'});
    emit({kind:'project.result',project:'android',state:'failed',released:true});
    emit({kind:'case.begin',project:'android',caseId:'one',title:'wait'});
    setInterval(()=>{},1000);
  `);
  const running=start(request);
  let afterSeq=0;
  while(true){
    const update=await service.status({runId:running.runId,waitFor:'events',waitMs:5000,afterSeq});
    assert.ok(update.events.length);
    if(update.events.some(e=>e.kind==='case.begin'))break;
    afterSeq=update.nextSeq;
  }
  assert.throws(()=>start(request),/WRITE_TURN_REPLAY/);
  service.cancel(running.runId);
  assert.equal((await done(running)).run.state,'cancelled');
  assert.throws(()=>start(request),/WRITE_TURN_REPLAY/);
});

test('a registered AVD binds its live serial and never inherits a stale host app, driver or socket', async t=>{
  const {service,start,done,payload,device}=fixture(t);
  device('android','Test_AVD','emulator','emulator-5556');
  device('android','Test_AVD_2','emulator','emulator-5554');
  Object.assign(process.env,{TESTLAB_IOS_UDID:'wrong',TESTLAB_IOS_APP_ID:'wrong',TESTLAB_IOS_XCTESTRUN:'wrong',
    TESTLAB_ANDROID_SERIAL:'wrong',TESTLAB_WRITE_SOCKET:'wrong'});
  const first=start({projects:['android'],androidDevice:'Test_AVD',appId:appIds.android});
  assert.equal((await done(first)).run.targets.android.device,'Test_AVD');
  assert.deepEqual(payload(first),{serial:true,socket:false,selected:{ANDROID_SERIAL:'emulator-5556',ANDROID_APP_ID:appIds.android}});
  service.inventory=async()=>({devices:[{id:'changed',platform:'android',kind:'emulator',serial:'emulator-5556',state:'device'}]});
  const changed=await done(start({projects:['android'],androidDevice:'Test_AVD',appId:appIds.android}));
  assert.match(changed.errors.join(),/DEVICE_CHANGED/);
  const api=start({projects:['api']});
  await done(api);
  assert.deepEqual(payload(api),{serial:true,socket:false,selected:{}});
});

test('queued catalog selections expose frozen checks or literal steps without fabricating tests',async t=>{
  const {service,project,start}=fixture(t);
  service.capacity=0;
  const flow={id:'demo',title:'Demo',projects:['android','ios'],grep:'@demo$'};
  const file=join(project,'testlab.flows.json');
  writeFileSync(join(project,'demo.spec.ts'),"throw Error('never import');test('Demo @demo',planSteps('Open','Verify'),async()=>{});");
  function queue(definition,projects) {
    writeFileSync(file,JSON.stringify([definition]));
    const [{catalogKey}]=catalog(service).catalog;
    return start({catalogKey,projects}).runId;
  }
  const first=queue(flow,['ios']);
  const second=queue({...flow,requiredChecks:['A'],requiredChecksByProject:{ios:['B'],android:['C']}},flow.projects);
  writeFileSync(file,'[]');
  for(const view of [service.progress(first).progress,service.report(first)]) {
    assert.deepEqual(Object.keys(view.stepPlansByProject),['ios']);
    assert.deepEqual(view.stepPlansByProject.ios.map(c=>c.title),['Open','Verify']);
    assert.deepEqual(view.cases,[]);
  }
  for(const view of [service.progress(second).progress,service.report(second)]) {
    assert.deepEqual(view.stepPlansByProject.ios.map(c=>c.title),['A','B']);
    assert.deepEqual(view.stepPlansByProject.android.map(c=>c.title),['A','C']);
    assert.deepEqual(view.cases,[]);
  }
  service.cancel(second);
  const retry=service.retry({runId:second,requestId:'retry'},'original');
  assert.deepEqual(service.report(retry.runId).stepPlansByProject,service.report(second).stepPlansByProject);
});

test('the selected application is frozen at queue time and retained when retrying',async t=>{
  const {service,start,device,done,payload,project}=fixture(t);
  device('android',androidDevice);
  const remember=app=>trackApp(service,'original','android',androidDevice,app);
  remember(appIds.android);
  service.capacity=0;
  writeFileSync(join(project,'failed'),'');
  const first=start({projects:['android'],androidDevice});
  remember('org.unrelated');
  service.capacity=1;
  service.dispatch();
  await done(first);
  rmSync(join(project,'failed'));
  service.capacity=0;
  const pending=service.retry({...first,requestId:'retry'},'original');
  service.cancel(pending.runId);
  service.capacity=1;
  const retry=service.retry({...pending,requestId:'resume'},'original');
  assert.equal((await done(retry)).run.state,'passed');
  assert.equal(payload(retry).selected.ANDROID_APP_ID,appIds.android);
});

test('a failed iOS snapshot blocks all projects before launch; the report discloses no captured content', async t=>{
  const {service,start,device,done,project}=fixture(t);
  device('ios',iosDevice);
  device('android',androidDevice);
  service.verifyIOSSnapshot=async()=>{throw Error('IOS_SNAPSHOT_FAILED');};
  const receipt=start({projects:['ios','android'],androidDevice,iosDevice,appIds});
  const {run,errors}=await done(receipt);
  assert.equal(run.targets.ios.snapshot,'failed');
  assert.match(errors.join(),/IOS_SNAPSHOT_FAILED/);
  assert.equal(existsSync(join(project,receipt.runId)),false);
  assert.equal(run.outcome,'blocked');
});

test('app version probes tolerate unreadable metadata and source needs matching commit, version and artifact',async()=>{
  const android={platform:'android',state:'device',id:'x'};
  const probe=details=>probeInstallation(android,appIds.android,async(bin,args)=>{
    if(args.includes('pm'))return {stdout:'package:/example/base.apk'};
    if(!details)throw Error('Permission denied');
    return {stdout:details};
  });
  assert.deepEqual(await probe('versionName=1.2.3\nversionCode=123 minSdk=21'),{state:'installed',version:'1.2.3',build:'123'});
  assert.deepEqual(await probe(),{state:'installed'});
  const ios={platform:'ios',state:'device',kind:'device',id:'id'};
  const info=await probeInstallation(ios,appIds.ios,async()=>({stdout:JSON.stringify({result:{apps:[
    {bundleIdentifier:appIds.ios,bundleVersion:'7',bundleShortVersion:'1.4',secret:'omitted'}]}})}));
  assert.deepEqual(info,{state:'installed',version:'1.4',build:'7'});
  const spec={appId:appIds.ios,revision:'release',commit:'a'.repeat(40)};
  const params={source:{platforms:{ios:spec}}};
  const receipt={...spec,platform:'ios',device:'id',version:'2.1 (19)',sha256:'e'.repeat(64)};
  assert.equal(targetReport(params,{},[receipt]).targets.ios.revisionVerified,true);
  assert.equal(targetReport(params,{},[receipt]).targets.ios.sha256,receipt.sha256);
  const other={ios:{device:'another',revisionVerified:false}};
  assert.equal(targetReport(params,other,[receipt]).targets.ios.revisionVerified,false);
  for(const invalid of [{commit:'wrong'},{version:''},{sha256:undefined},{appId:'wrong'}])
    assert.deepEqual(targetReport(params,{},[{...receipt,...invalid}]),{});
});

test('driver selection requires matching SDK, signed app, device profile and integrity; ambiguous matches are not guessed',async t=>{
  const cache=realpathSync(mkdtempSync(join(tmpdir(),'testlab-signature-')));
  t.after(()=>rmSync(cache,{recursive:true,force:true}));
  const testBundle='org.example.uitests',team='ABC1234567';
  const create=key=>{
    const dir=join(cache,'cache-'+key.repeat(16));
    const app=join(dir,'AgentDeviceRunnerUITests-Runner.app');
    mkdirSync(join(app,'PlugIns','AgentDeviceRunnerUITests.xctest'),{recursive:true,mode:0o700});
    writeFileSync(join(app,'embedded.mobileprovision'),'sample',{mode:0o600});
    const path=join(dir,'test.xctestrun'),data='test';
    writeFileSync(path,data,{mode:0o600});
    writeFileSync(join(dir,'.agent-device-runner-cache.json'),JSON.stringify({
      schemaVersion:3,packageVersion:version,platformName:'iOS',sdkName:'iphoneos',deviceKind:'device',xcodeBuildVersion:'17A',
      runnerSigningBuildSettings:['DEVELOPMENT_TEAM='+team],runnerBundleBuildSettings:['AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID='+testBundle],
      artifacts:{productPaths:[app],xctestrunPath:path,xctestrunSize:data.length,
        xctestrunDigest:createHash('sha256').update(data).digest('hex')}
    }),{mode:0o600});
    return path;
  };
  const command=async(bin,args)=>{
    if(bin==='/usr/bin/xcodebuild')return {stdout:'Xcode 17.0\nBuild version 17A'};
    if(bin==='/usr/bin/plutil')return {stdout:JSON.stringify({AgentDeviceRunnerUITests:{
      TestHostPath:'__TESTROOT__/AgentDeviceRunnerUITests-Runner.app',
      TestBundlePath:'__TESTHOST__/PlugIns/AgentDeviceRunnerUITests.xctest'}})};
    if(bin==='/usr/bin/codesign')return {stderr:args[0]==='-dv'?'TeamIdentifier='+team+'\nIdentifier='+testBundle+'.xctrunner\n':''};
    assert.equal(bin,'/usr/bin/security');
    return {stdout:'<key>TeamIdentifier</key><array><string>'+team+'</string></array>'+
      '<key>ExpirationDate</key><date>2099-01-01T12:00:00Z</date><key>get-task-allow</key><true/>'+
      '<key>application-identifier</key><string>'+team+'.'+testBundle+'.xctrunner</string>'+
      '<key>ProvisionedDevices</key><array><string>'+iosDevice+'</string></array>'};
  };
  const select=id=>iosDriver(id,cache,command);
  assert.equal((await select(iosDevice)).state,'missing');
  const path=create('a');
  assert.deepEqual(await select(iosDevice),{state:'matched',path});
  assert.equal((await select('other')).state,'unverified');
  assert.equal((await iosDriver(iosDevice,cache,async(bin,args)=>{
    if(bin==='/usr/bin/codesign')throw Error('signature missing');
    return command(bin,args);
  })).state,'unverified');
  const second=create('b');
  assert.equal((await select(iosDevice)).state,'ambiguous');
  writeFileSync(second,'tampered');
  assert.deepEqual(await select(iosDevice),{state:'matched',path});
  writeFileSync(path,'tampered');
  assert.equal((await select(iosDevice)).state,'unverified');
});

test('iOS probe hands its session to the worker, leaves teardown to the owner and redacts SDK errors',async()=>{
  let closed=0,fail=false,foreground=appIds.ios;
  const observed=[];
  const runtime={host:{env:{}},stateDir:'/fixture'};
  let opened;
  const sdk={createAgentDeviceClient({stateDir,session},{host}){
    opened=session;
    assert.equal(stateDir,runtime.stateDir);
    assert.equal(host,runtime.host);
    return {
      apps:{open:async options=>observed.push(options)},
      capture:{snapshot:async options=>{
        observed.push(options);
        if(fail)throw Error('signing failed for PRIVATE_IDENTIFIER');
        return {appBundleId:foreground,nodes:[{text:'must not persist'}]};
      }},
      sessions:{close:async()=>{closed++;}}
    };
  }};
  const verify=()=>verifyIOSSnapshot(sdk,runtime,iosDevice,appIds.ios,'/fixture/driver',new AbortController().signal);
  assert.equal(await verify(),opened);
  assert.match(opened,/^testlab-[0-9a-f-]{36}$/);
  assert.equal(observed[0].relaunch,false);
  assert.equal(observed[0].udid,iosDevice);
  assert.equal(observed[0].app,appIds.ios);
  assert.ok(observed.every(options=>options.iosXctestrunFile==='/fixture/driver'&&options.noRecord===true));
  fail=true;
  await assert.rejects(verify(),err=>err.message.includes('IOS_DRIVER_SIGNING')&&!err.message.includes('PRIVATE_IDENTIFIER'));
  fail=false;
  foreground='other.app';
  await assert.rejects(verify(),/IOS_SNAPSHOT_FAILED/);
  assert.equal(closed,0);
});

test('iOS snapshot distinguishes runner startup, app opening and empty page without exporting logs',async()=>{
  const probe=(open,snapshot)=>verifyIOSSnapshot({createAgentDeviceClient:()=>({
    apps:{open},capture:{snapshot}
  })},{stateDir:'/fixture',host:'test'},iosDevice,appIds.ios,undefined,new AbortController().signal);
  const early=Object.assign(Error('Runner did not accept connection (xcodebuild exited early) PRIVATE'),{
    details:{reason:'IOS_RUNNER_CONNECT_TIMEOUT',xcodebuild:{exitCode:65,stderr:'PRIVATE'},logPath:'PRIVATE'}
  });
  const reject=err=>async()=>{throw err;};
  await assert.rejects(probe(reject(early)),e=>/xcodebuild.*连接前退出.*65/.test(e.message)&&!e.message.includes('PRIVATE'));
  await assert.rejects(probe(reject({details:{reason:'IOS_RUNNER_OWNED_BY_OTHER_DAEMON'}})),/占用/);
  await assert.rejects(probe(reject(Error('PRIVATE'))),/未能打开目标应用/);
  await assert.rejects(probe(async()=>({}),async()=>({nodes:[]})),/打开应用后未读取/);
  await assert.rejects(probe(async()=>({}),async()=>({appBundleId:'other',nodes:[{}]})),/前台应用与目标不一致/);
});

test('iOS startup reports specific SDK causes ahead of generic build errors and never forwards diagnostics',async()=>{
  const build='xcodebuild build-for-testing failed PRIVATE';
  const open='PRIVATE';
  const early={reason:'IOS_RUNNER_CONNECT_TIMEOUT',runnerConnectFailureReason:'xcodebuild_exited_early',
    xcodebuild:{exitCode:65,stderr:'PRIVATE Keep the device unlocked.'}};
  for(const [message,details,expected,kind] of [
    [open,{usbmuxDeviceAttached:false},/未能打开目标应用.*USB 通道/,'DEVICE_NOT_FOUND'],
    [open,{kind:'not_ready',tunnelState:'unavailable'},/开发通道不可用/],
    [open,{kind:'not_ready',tunnelState:'connecting'},/开发通道正在连接/],
    [open,{reason:'device_developer_mode_disabled'},/设备报告开发者模式已关闭/],
    [build,{reason:'devtools_security_developer_mode_disabled'},/驱动构建失败.*Mac.*DevToolsSecurity/],
    [build,{reason:'device_developer_disk_image_unavailable'},/驱动构建失败.*开发磁盘映像/],
    [open,early,/xcodebuild.*连接前退出.*65.*待核实/],
    [open,{...early,xcodebuild:{exitCode:65,stderr:'PRIVATE\nError: The device is locked.'}},/连接前退出.*65.*已锁屏/,'locked'],
    [open,{reason:'runner_process_exited',output:'Device is locked\nPRIVATE'},/启动器.*连接前退出.*已锁屏/,'locked'],
    [open,{runnerConnectFailureReason:'runner_connect_refused'},/驱动未建立连接/],
    [open,{reason:'IOS_RUNNER_CONNECT_TIMEOUT',xcodebuild:{exitCode:9999},stderr:'Check if the device is locked.'},/驱动未建立连接/],
    [build,{reason:'build_failed_unclassified',details:{stderr:'PRIVATE'}},/驱动构建失败.*首个错误/],
    ['Configured iOS XCTest runner .xctestrun file not found PRIVATE',{},/驱动文件/],
    [open,{...early,reason:'IOS_RUNNER_DEVICE_NOT_PROVISIONED'},/连接前退出.*65.*未覆盖/,'signing'],
    [build,{reason:'signing_provisioning_profile_missing'},/描述文件/,'signing'],
    [build,{reason:'signing_no_development_team'},/开发团队/,'signing'],
    [open,{reason:'signing_auth_key_incomplete'},/密钥/,'signing'],
    [open,{reason:'signing_auth_key_invalid_path'},/密钥/,'signing'],
    [build,{reason:'bundle_identifier_already_registered'},/应用标识/,'signing'],
    [build,{reason:'signing_unspecified'},/驱动签名/,'signing']
  ]){
    let attempts=0;
    const sdk={createAgentDeviceClient:()=>({apps:{open:async()=>{
      attempts++;
      throw Object.assign(Error(message),{code:kind==='DEVICE_NOT_FOUND'?kind:'COMMAND_FAILED',details:{
        logPath:'/PRIVATE',deviceId:'PRIVATE',hint:'Device is locked. Check signing. PRIVATE',...details}});
    }}})};
    await assert.rejects(verifyIOSSnapshot(sdk,{},iosDevice,appIds.ios,undefined,new AbortController().signal),e=>{
      assert.match(e.message,expected);
      assert.doesNotMatch(e.message+JSON.stringify(e),/PRIVATE|9999/);
      if(kind!=='locked')assert.doesNotMatch(e.message,/锁屏/);
      assert.match(e.message,kind==='signing'?/^IOS_DRIVER_SIGNING/:/^IOS_SNAPSHOT_FAILED/);
      return true;
    });
    assert.equal(attempts,1);
  }
});

test('identical iOS probe failures are not retried until a fresh explicit readiness check',async t=>{
  const {service,start,done,device}=fixture(t);
  device('ios',iosDevice);
  let attempts=0;
  service.verifyIOSSnapshot=async()=>{attempts++;if(attempts===1)throw Error('IOS_DRIVER_SIGNING');};
  const request={projects:['ios'],iosDevice,appId:appIds.ios};
  const failed=await done(start(request));
  assert.equal(failed.run.targets.ios.snapshot,'failed');
  const blocked=await done(start(request));
  assert.equal(blocked.run.targets.ios.snapshot,'blocked');
  assert.equal(attempts,1);
  const observed=await appCheck(service,{platform:'ios',device:iosDevice,app:appIds.ios},'original');
  assert.equal(observed.devices[0].driver,'matched');
  assert.equal(observed.launchVerified,false);
  assert.equal(observed.devices[0].revisionVerified,false);
  assert.equal(JSON.stringify(observed).includes('driver.xctestrun'),false);
  const passed=await done(start(request));
  assert.equal(passed.run.targets.ios.snapshot,'verified');
  assert.equal(attempts,2);
});

test('history filters before limiting rows, counts failures per purpose and isolates team scopes',t=>{
  const {service}=fixture(t);
  const record=(id,params)=>{
    const at=new Date().toISOString();
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,JSON.stringify({projects:['api'],environment:'test',...params}),
      'failed',process.pid,at,at);
    service.append(id,{kind:'case.begin',caseId:'c',title:'example',project:'api'});
    service.append(id,{kind:'case.end',caseId:'c',result:'failed',outcome:'unexpected'});
  };
  record('formal',{});
  for(let i=0;i<101;i++)record('debug'+i,{purpose:'debug'});
  record('other',{team:{scope:'other'}});
  const formal=service.list('regression');
  assert.equal(formal.length,1);
  assert.equal(formal[0].runId,'formal');
  assert.equal(formal[0].failedCases,1);
  assert.equal(service.list('debug').length,100);
  assert.equal(service.list('debug')[0].failedCases,1);
  assert.throws(()=>service.list('unknown'),/用途/);
  assert.throws(()=>service.retry({runId:'other',requestId:'wrong'}),/RUN_NOT_FOUND/);
});

test('catalog button only reuses explicit verified targets for the same local case and environment',async t=>{
  const {service,project,device,done,payload,start}=fixture(t);
  const a=device('android',androidDevice);
  device('ios',iosDevice);
  writeFileSync(join(project,'example.spec.ts'),'// fixture');
  const flows=join(project,'testlab.flows.json');
  writeFileSync(flows,JSON.stringify([{id:'one',title:'sample',projects:['android','ios'],grep:'sample'}]));
  const [{catalogKey}]=catalog(service).catalog;
  const common={projects:['android','ios'],environment:'local',catalogKey};
  const click=(options={})=>service.start({requestId:randomUUID(),purpose:'regression',...common,...options},
    undefined,'button-chat',undefined,undefined,undefined,undefined,undefined,true);
  process.env.TESTLAB_ANDROID_SERIAL=androidDevice;
  assert.throws(()=>click(),/DEVICE_NOT_SELECTED/);
  // A model that adds catalog settings back learns exactly which arguments to drop.
  assert.throws(()=>start({...common,purpose:'debug',iosDevice,androidDevice,appIds,flow:'one',select:{grep:'sample'},requiredChecks:['x']}),
    /去掉 flow、select、requiredChecks 后重试/);
  assert.throws(()=>start({projects:['android','ios'],environment:'local',purpose:'debug',iosDevice,androidDevice,appIds,flow:'one'}),
    /flow 只用于已签出的团队编排.*catalogKey/);
  const debug=start({...common,purpose:'debug',iosDevice,androidDevice,appIds});
  assert.equal((await done(debug)).run.state,'passed');
  assert.throws(()=>click({environment:'other'}),/DEVICE_NOT_SELECTED/);
  const ordinary=await done(start(common));
  assert.equal(ordinary.run.outcome,'blocked');
  const both=click({requestId:'ui-start'});
  assert.equal(click({requestId:'ui-start'}).runId,both.runId);
  const result=await done(both);
  assert.equal(result.run.state,'passed');
  assert.equal(result.run.purpose,'regression');
  assert.equal(payload(both).socket,false);
  assert.deepEqual(payload(both).selected,payload(debug).selected);
  assert.equal(readFileSync(flows,'utf8').includes(androidDevice),false);
  const one=click({projects:['android']});
  assert.equal((await done(one)).run.state,'passed');
  assert.deepEqual(payload(one).selected,{ANDROID_SERIAL:androidDevice,ANDROID_APP_ID:appIds.android});
  const device2='another-android';
  device('android',device2);
  device('android','avd','emulator','emulator-5554');
  a.state='offline';
  assert.match((await done(click({projects:['android']}))).errors.join(),/DEVICE_OFFLINE/);
  a.state='device';
  const second=await done(start({...common,projects:['android'],androidDevice:device2,appId:appIds.android}));
  assert.equal(second.run.state,'passed');
  assert.throws(()=>click({projects:['android']}),/DEVICE_NOT_SELECTED/);
  writeFileSync(join(project,'example.spec.ts'),'// changed');
  const changed=catalog(service).catalog[0].catalogKey;
  assert.notEqual(changed,catalogKey);
  assert.throws(()=>click({catalogKey:changed,projects:['ios']}),/DEVICE_NOT_SELECTED/);
});

test('launch keeps the registered iOS label when live hardware metadata arrives',async t=>{
  const {service,device,project}=fixture(t);
  const phone=device('ios',iosDevice);
  const registration={id:iosDevice,kind:'device',platform:'ios',name:'iPhone 18 Pro Max'};
  service.db.prepare('UPDATE devices SET model=? WHERE key=?').run(JSON.stringify(registration),'ios:'+iosDevice);
  Object.assign(phone,{name:registration.name,marketingName:'iPhone 15 Pro Max'});
  writeFileSync(join(project,'demo.spec.ts'),'// @lookup');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'lookup',title:'Look up',projects:['ios'],grep:'@lookup$'}]));
  const [{catalogKey}]=catalog(service).catalog;
  for(const refresh of [false,true]){
    const {targets}=await readWorkspace(service,{section:'launchOptions',catalogKey,refresh},true);
    assert.equal(targets[0].name,registration.name);
    assert.equal(targets[0].device,iosDevice);
  }
});

test('launch dialog suggests only current-case verified targets across suite edits and rechecks them live',async t=>{
  const {service,device,project,start,done}=fixture(t);
  const first=device('android',androidDevice),other=device('android','other-android');
  const ios=device('ios',iosDevice);
  const projects=['android','ios'];
  const file=join(project,'testlab.flows.json');
  const flow={id:'lookup',title:'Look up',projects,grep:'@lookup$'};
  writeFileSync(join(project,'demo.spec.ts'),"// @lookup");
  writeFileSync(file,JSON.stringify([flow]));
  const key=()=>catalog(service).catalog[0].catalogKey;
  const options=(catalogKey=key())=>readWorkspace(service,{section:'launchOptions',catalogKey},true);
  const catalogKey=key();
  await assert.rejects(readWorkspace(service,{section:'launchOptions',catalogKey}),/运行窗口/);
  assert.ok((await options()).targets.every(d=>!d.selected&&!d.appId&&d.unavailable));
  assert.equal((await done(start({catalogKey,projects,androidDevice,iosDevice,appIds}))).run.state,'passed');
  writeFileSync(file,JSON.stringify([{...flow,title:'Renamed'}]));
  assert.notEqual(catalogKey,key());
  await assert.rejects(options(catalogKey),/用例已变化/);
  const result=await options();
  assert.equal(result.environment,'fixture');
  assert.equal(result.testData,false);
  assert.deepEqual(result.targets.filter(d=>d.selected).map(d=>[d.device,d.appId]),
    [[androidDevice,appIds.android],[iosDevice,appIds.ios]]);
  assert.equal(result.targets.find(d=>d.device===other.id).selected,false);
  first.state='offline';
  ios.state='unauthorized';
  const blocked=(await options()).targets;
  assert.equal(blocked.find(d=>d.device===androidDevice).unavailable,'离线');
  assert.equal(blocked.find(d=>d.device===iosDevice).unavailable,'设备未授权');
  assert.ok(blocked.every(d=>!d.selected));
  first.state='device';
  const release=lockDevice(service,'android',androidDevice);
  try {assert.equal((await options()).targets.find(d=>d.device===androidDevice).unavailable,'设备占用中');}
  finally {release();}
  service.probeInstallation=async()=>({state:'missing'});
  assert.equal((await options()).targets.find(d=>d.device===androidDevice).unavailable,'应用未安装');
  service.team={scope:'other-team',cachedBase:()=>null};
  assert.ok((await options()).targets.every(d=>!d.selected&&!d.appId));
  service.team=undefined;
});

test('launch suggestions precede device I/O, share only recent checks and never replace preflight',async t=>{
  const {service,device,project,start,done}=fixture(t);
  const projects=['android'];
  writeFileSync(join(project,'demo.spec.ts'),'// fixture');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'lookup',title:'Lookup',projects,grep:'lookup'}]));
  const [{catalogKey}]=catalog(service).catalog;
  const read=refresh=>readWorkspace(service,{section:'launchOptions',catalogKey,refresh},true);
  assert.deepEqual(await read(false),{environment:'local',targets:[],testData:false});
  const phone=device('android',androidDevice);
  const args={catalogKey,projects,androidDevice,appId:appIds.android};
  assert.equal((await done(start(args))).run.state,'passed');
  let scans=0,probes=0,installed=true;
  service.inventory=async()=>{scans++;return {devices:[phone]};};
  service.probeInstallation=async()=>{
    probes++;
    await new Promise(resolve=>setImmediate(resolve));
    return {state:installed?'installed':'missing'};
  };
  const early=await read(false);
  assert.equal(early.checking,true);
  assert.equal(early.targets[0].selected,true);
  assert.deepEqual([scans,probes],[0,0]);
  const [one,two]=await Promise.all([read(true),read(true)]);
  assert.deepEqual(one,two);
  assert.equal(one.checking,undefined);
  assert.equal(one.targets[0].selected,true);
  assert.deepEqual(await read(true),one);
  assert.deepEqual([scans,probes],[1,1]);
  installed=false;
  assert.equal((await done(start(args))).run.outcome,'blocked');
  assert.ok(scans>1&&probes>1);
  service.workspaceInventory={at:Date.now(),value:Promise.resolve({devices:[phone]})};
  delete service.inventory;
  assert.equal((await read(true)).targets[0].unavailable,'应用未安装');
  installed=true;
  assert.equal((await read(true)).targets[0].selected,true);
  service.workspaceInventory={at:Date.now(),value:Promise.resolve({devices:[]})};
  assert.equal((await read(true)).targets[0].unavailable,'离线');
});

test('dialog probes skip version-only commands on Android and iOS simulators',async()=>{
  for(const [platform,kind,stdout] of [['android','device','package:/base.apk'],['ios','simulator','/example/app']]) {
    let calls=0;
    const result=await probeInstallation({platform,kind,id:'example',state:'device'},appIds[platform],
      async()=>{calls++;return {stdout};},{version:false});
    assert.deepEqual(result,{state:'installed'});
    assert.equal(calls,1);
  }
});

test('legacy launch suggestions require a unique selector and never preselect another case’s app',async t=>{
  const {service,device,project,start,done}=fixture(t);
  device('android',androidDevice);
  const projects=['android'];
  const file=join(project,'testlab.flows.json');
  const flow={id:'lookup',title:'Look up',projects,grep:'@lookup$'};
  writeFileSync(join(project,'demo.spec.ts'),'// fixture');
  writeFileSync(file,JSON.stringify([flow]));
  const options=(index=0)=>readWorkspace(service,{section:'launchOptions',catalogKey:catalog(service).catalog[index].catalogKey},true);
  const [{catalogKey}]=catalog(service).catalog;
  const run=start({catalogKey,projects,androidDevice,appId:appIds.android,environment:'local'});
  await done(run);
  service.db.prepare("UPDATE runs SET params=json_remove(params,'$.catalogId') WHERE id=?").run(run.runId);
  const api={id:'api',title:'API',projects:['api'],grep:'@api$'};
  writeFileSync(file,JSON.stringify([flow,api]));
  assert.equal((await options()).targets[0].selected,true);
  assert.deepEqual(await options(1),{environment:'local',targets:[],testData:false});
  writeFileSync(file,JSON.stringify([flow,{...flow,id:'copy'}]));
  const [choice]=(await options()).targets;
  assert.equal(choice.appId,appIds.android);
  assert.equal(choice.selected,false);
  writeFileSync(file,JSON.stringify([{...flow,id:'another',grep:'@other$'}]));
  assert.equal((await options()).targets[0].selected,false);
  service.inventory=async()=>{service.switching=true;return {devices:[]};};
  await assert.rejects(options(),/工作副本已切换/);
});

test('only a host gesture reuses catalog devices through the normal tool protocol, independent of conversation metadata',async t=>{
  const {serveClient}=await loadDist('protocol');
  const {once}=await import('node:events');
  const {duplexPair}=await import('node:stream');
  const {service,device,project,done,payload}=fixture(t);
  device('android',androidDevice);
  writeFileSync(join(project,'demo.spec.ts'),'// fixture');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'lookup',title:'lookup',projects:['android'],grep:'lookup'}]));
  const [{catalogKey}]=catalog(service).catalog;
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,service);
  let id=0;
  async function rpc(method,params) {
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await response)[0]).result;
  }
  await rpc('initialize',{});
  const tools=(await rpc('tools/list',{})).tools;
  const startTool=tools.find(t=>t.name==='run_start');
  const snapshot=tools.find(t=>t.name==='workspace_snapshot');
  assert.equal(snapshot.annotations.readOnlyHint,true);
  assert.deepEqual(snapshot.inputSchema.properties.section.enum,['open','overview','devices','deviceStatus','cases','special']);
  assert.ok(!('watch' in snapshot.inputSchema.properties));
  assert.ok(!('platform' in snapshot.inputSchema.properties));
  assert.match(snapshot.description,/device_list.*app_check/);
  assert.equal(startTool.inputSchema.properties.writeScope.properties.recoverRunId.type,'string');
  assert.match(startTool.description,/recoverTestData/);
  const run=async(args,meta)=>{
    const reply=await rpc('tools/call',{name:'run_start',
      arguments:{requestId:randomUUID(),environment:'local',catalogKey,projects:['android'],...args},_meta:meta});
    assert.equal(reply.isError,undefined,reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const chat={'dolina/sourceConversation':'example'};
  const debug=await run({appId:appIds.android,androidDevice},chat);
  assert.equal((await done(debug)).run.purpose,'debug');
  const list={name:'workspace_snapshot',arguments:{section:'launchOptions',catalogKey}};
  // Old cached schemas exposed the dialog options, including its platform filter.
  for(const args of [{section:'launchOptions',platform:'android'},{...list.arguments,platform:'android',watch:true}]) {
    const denied=await rpc('tools/call',{name:list.name,arguments:args,_meta:chat});
    assert.equal(denied.isError,true);
    assert.match(denied.content[0].text,/launchOptions.*section=overview.*device_list.*app_check/);
    for(const secret of [catalogKey,androidDevice,appIds.android])assert.ok(!JSON.stringify(denied).includes(secret));
  }
  const overview=await rpc('tools/call',{name:list.name,arguments:{section:'overview'},_meta:chat});
  assert.equal(JSON.parse(overview.content[0].text).catalog[0].catalogKey,catalogKey);
  const notebook=await rpc('tools/call',{name:list.name,arguments:{section:'experience'},_meta:chat});
  assert.equal(notebook.isError,true);
  assert.match(notebook.content[0].text,/project_inspect.*lessons/);
  const desktop={...list.arguments,platform:'all',refresh:false,watch:false};
  const picker=await rpc('tools/call',{name:list.name,arguments:desktop,_meta:{'dolina/managedRead':true}});
  assert.equal(JSON.parse(picker.content[0].text).split,true);
  const launch=await rpc('tools/call',{...list,_meta:{'dolina/managedRead':true}});
  assert.equal(launch.isError,undefined,launch.content[0].text);
  const {targets}=JSON.parse(launch.content[0].text);
  assert.deepEqual(targets.map(t=>[t.device,t.appId,t.selected]),[[androidDevice,appIds.android,true]]);
  const implicit=await run({purpose:'regression'},chat);
  assert.equal((await done(implicit)).run.outcome,'blocked');
  for(const meta of [chat,{}]) {
    const formal=await run({}, {...meta,'dolina/userGesture':true});
    assert.equal((await done(formal)).run.purpose,'regression');
    assert.equal(payload(formal).selected.ANDROID_SERIAL,androidDevice);
    assert.equal(payload(formal).socket,false);
  }
});

test('only an explicit desktop launch can authorize a one-time current-account change',async t=>{
  const {service,project,device,done,start,payload}=fixture(t);
  device('android',androidDevice);
  writeFileSync(join(project,'example.spec.ts'),"const title=flag?'verify @verify':'sample @sample'; test(title, async ({lab})=>change(lab)); function change(lab){return lab.withTestData(plan,write)}");
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'one',title:'sample',projects:['android'],grep:'@sample$'}]));
  const [{catalogKey}]=catalog(service).catalog;
  const args={catalogLaunch:true,allowTestData:true,catalogKey,projects:['android'],environment:'device',
    androidDevice,appIds:{android:appIds.android},requestId:randomUUID()};
  const click=(overrides={})=>service.start({...args,...overrides},
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,true);
  assert.throws(()=>start(args),/WRITE_SCOPE_INVALID/);
  for(const change of [{catalogLaunch:undefined},{purpose:'debug'},{androidDevice:undefined},
    {appIds:undefined},{writeScope:{}},{allowTestData:undefined},{allowTestData:false}])
    assert.throws(()=>click(change),/WRITE_(SCOPE_INVALID|NOT_AUTHORIZED)/);
  const first=click();
  assert.equal(click().runId,first.runId);
  await done(first);
  assert.equal(payload(first).socket,true);
  assert.equal(payload(first).serial,true);
  const waitDir=run=>readFileSync(join(project,run.runId+'.wait'),'utf8');
  assert.equal(existsSync(waitDir(first)),false);
  assert.equal(click().runId,first.runId);
  writeFileSync(join(project,'example.spec.ts'),"test('sample @sample',async()=>{/* lab.withTestData() */});test('other @other',async()=>lab.withTestData(plan,write))");
  assert.throws(()=>click({requestId:randomUUID()}),/用例或平台已变化/);
  const fresh={catalogKey:catalog(service).catalog[0].catalogKey,requestId:randomUUID()};
  assert.throws(()=>click(fresh),/WRITE_SCOPE_INVALID/);
  const read=click({...fresh,allowTestData:undefined});
  await done(read);
  assert.equal(payload(read).socket,false);
  assert.notEqual(waitDir(read),waitDir(first));
  assert.equal(existsSync(waitDir(read)),false);
});

test('a desktop catalog launch cannot freeze an edit saved after reading the approved suite',async t=>{
  const {service,project,device,done}=fixture(t);
  device('android',androidDevice);
  mkdirSync(join(project,'kit'));
  writeFileSync(join(project,'kit','index.ts'),'export {};');
  writeFileSync(join(project,'package.json'),JSON.stringify({dependencies:{'@dolina/testlab':'file:./kit'}}));
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{
    id:'items',title:'Items',projects:['android'],grep:'@items$',restoreWrites:true
  }]));
  const file=join(project,'items.spec.ts'),source="test('collection @items',async()=>{});";
  writeFileSync(file,source);
  const [{catalogKey}]=catalog(service).catalog;
  service.capacity=0;
  const run=service.start({requestId:randomUUID(),environment:'fixture',projects:['android'],
    androidDevice,appId:appIds.android,catalogKey,catalogLaunch:true,allowTestData:true},
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,true);
  assert.equal(run.state,'queued');
  // An editor does not hold our suite lease. Save just after the first complete
  // directory walk, before a second walk could silently pick up different code.
  const close=Dir.prototype.closeSync,root=realpathSync(project);
  let saved=false;
  const hook=t.mock.method(Dir.prototype,'closeSync',function(){
    const changed=!saved&&this.path===root;
    close.call(this);
    if(changed){saved=true;writeFileSync(file,source+' // edited');}
  });
  service.capacity=1;
  try{service.dispatch();}finally{hook.mock.restore();}
  const report=await done(run);
  assert.equal(saved,true);
  assert.equal(report.run.state,'error');
  assert.match(report.errors.join(),/REUSE_CHANGED/);
  assert.equal(report.cases.length,0);
});

for(const platform of ['android','ios'])test('a fresh catalog run uses the live list after interrupted work on '+platform,{timeout:60000},async t=>{
  const {device,start,done,service,project}=fixture(t);
  const {testAccountTag}=await import(new URL('templates/project/kit/device.mjs',plugin));
  const {readRecoveryProof}=await loadDist('write-guard');
  const id=platform==='android'?androidDevice:iosDevice;
  device(platform,id);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  const list=join(dirname(project),'list.json');
  writeFileSync(list,JSON.stringify(['one','two']));
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'"+platform+"'}]}");
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{
    id:'items',title:'Items',projects:['android','ios'],grep:'@items$',restoreWrites:true
  }]));
  writeFileSync(join(project,'items.spec.ts'),`
    import {test,openDevice} from '@dolina/testlab';
    import {readFileSync,writeFileSync} from 'node:fs';
    const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}}
    })};
    const read=()=>JSON.parse(readFileSync('../list.json','utf8'));
    const save=items=>writeFileSync('../list.json',JSON.stringify(items));
    test('collection @items',async({lab},info)=>{
      const platform=info.project.name;
      const device=await openDevice({sdk,platform,app:process.env['TESTLAB_'+platform.toUpperCase()+'_APP_ID'],screenshots:false});
      let added;
      try{
        await lab.withTestData({device,account:async()=>'owner',label:'collection',capture:async()=>read(),
          baseline:{encode:JSON.stringify,decode:JSON.parse},
          verify:async before=>added==='three'?undefined:JSON.stringify(read())===JSON.stringify(before),
          owns:async before=>!before.includes(added)&&read().includes(added),
          restore:async()=>save(read().filter(item=>item!==added))
        },async()=>{
          added=['three','four'].find(item=>!read().includes(item));
          save([...read(),added]);
          await lab.check({label:'added once',expected:1,actual:read().filter(item=>item===added).length});
        });
        await lab.check({label:'kept existing',expected:['one','two','three'],actual:read()});
      }finally{await device.close();}
    });
  `);
  const [{catalogKey}]=catalog(service).catalog;
  const projects=[platform],accountTag=testAccountTag('owner');
  const args={projects,catalogKey,[platform+'Device']:id};
  const first=await done(start({...args,appId:appIds[platform],writeScope:{projects,accountTag}}));
  assert.match(first.errors.join(),/RESTORE_UNVERIFIED/);
  const initial=readFileSync(list,'utf8');
  assert.deepEqual(JSON.parse(initial),['one','two','three']);
  const proof=()=>readRecoveryProof(service,first.run.runId,{platform,accountTag},'original');
  assert.equal(proof().state,'pending');
  const click=()=>service.start({...args,requestId:randomUUID(),environment:'fixture',
    appIds:{[platform]:appIds[platform]},catalogLaunch:true,allowTestData:true},
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,true);
  const next=await done(click());
  assert.equal(next.run.state,'passed',JSON.stringify([next.errors,next.cases[0]?.attempts[0]?.error]));
  assert.equal(next.cases[0].attempts[0].checks.length,2);
  assert.equal(readFileSync(list,'utf8'),initial);
  assert.equal(proof().state,'pending');
  assert.equal(service.report(first.run.runId).run.state,'failed');
});

test('an unfinished write overrides a green runner and blocks further writes until separate recovery verification',async t=>{
  const {project,start,device,done}=fixture(t);
  device('android',androidDevice);
  const writeScope={projects:['android'],accountTag:'0123456789abcdef'};
  const request={projects:['android'],appId:appIds.android,androidDevice,writeScope};
  writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),`
    const fs=require('node:fs'),env=process.env;
    const verify=fs.existsSync('verify');
    const recover=fs.existsSync('recover');
    const socket=require('node:net').createConnection(env.TESTLAB_WRITE_SOCKET);
    const send=data=>socket.write(JSON.stringify(data)+'\\n');
    socket.on('connect',()=>send({mode:recover?'recover':verify?'verify':'write',runId:env.TESTLAB_RUN_ID,
      environment:env.TESTLAB_ENV,platform:'android',serial:env.TESTLAB_ANDROID_SERIAL,
      app:env.TESTLAB_ANDROID_APP_ID,accountTag:'0123456789abcdef',retry:0}));
    socket.on('data',text=>{
      if(text.toString()==='authorized\\n')send({op:'begin'});
      else if(text.toString()==='begin\\n')send({outcome:recover||verify&&!fs.existsSync('stale')?'verified':'unverified'});
      else if(text.toString()==='closed\\n')fs.writeSync(3,JSON.stringify({kind:'run.end',status:'passed'})+'\\n');
      else throw Error('denied');
    });
  `);
  const first=await done(start(request));
  assert.match(first.errors.join(),/RESTORE_UNVERIFIED/);
  assert.ok(first.errors.join().includes('recoverRunId='+first.run.runId));
  assert.equal(first.run.outcome,'blocked');
  assert.notEqual(first.run.state,'passed');
  assert.equal(JSON.stringify(first).includes(writeScope.accountTag),false);
  assert.match((await done(start(request))).errors.join(),/WRITE_RECOVERY_REQUIRED/);
  writeFileSync(join(project,'verify'),'');
  const restored=await done(start({...request,writeScope:{...writeScope,verifyRunId:first.run.runId}}));
  assert.equal(restored.run.state,'passed');
  rmSync(join(project,'verify'));
  const next=await done(start(request));
  writeFileSync(join(project,'verify'),'');
  writeFileSync(join(project,'stale'),'');
  const verify={...request,writeScope:{...writeScope,verifyRunId:next.run.runId}};
  const recovery={...request,writeScope:{...writeScope,recoverRunId:next.run.runId}};
  const probe=start(verify);
  const following=start(recovery);
  assert.equal(following.started,false);
  assert.equal(following.inFlight.mode,'verify');
  assert.equal(following.inFlight.runId,probe.runId);
  assert.equal(following.recoveryProof,undefined);
  const extra=start({...verify,projects:['android','api']});
  assert.equal(extra.inFlight.runId,probe.runId);
  assert.deepEqual(extra.notStartedProjects,['android','api']);
  const failed=await done(probe);
  assert.ok(failed.errors.join().includes('recoverRunId='+next.run.runId));
  writeFileSync(join(project,'recover'),'');
  const requestId=randomUUID();
  const cleanup=start({...recovery,requestId});
  assert.equal(start({...recovery,requestId}).runId,cleanup.runId);
  for(const pending of [start(recovery),start(verify)]){
    assert.equal(pending.inFlight.mode,'recover');
    assert.equal(pending.originalRunId,next.run.runId);
    assert.equal(pending.nextForResult.arguments.runId,cleanup.runId);
    assert.equal(pending.started,false);
    assert.equal(pending.recoveryProof,undefined);
  }
  const proof=await done(cleanup);
  assert.equal(proof.run.state,'passed');
  const repeated=start(recovery);
  assert.equal(repeated.started,false);
  assert.equal(repeated.recoveryProof.verificationRunId,proof.run.runId);
  const settled=start({...verify,projects:['android','api']});
  assert.deepEqual(settled.recoveryProof,repeated.recoveryProof);
  assert.deepEqual(settled.notStartedProjects,['android','api']);
});

test('Android preflight distinguishes a lock from a missing element and releases the lease',async t=>{
  const {service,device,start,done,project}=fixture(t);
  device('android','QA','emulator','emulator-5700');
  let calls=0;
  service.ensureAndroidScreen=async serial=>{
    assert.equal(serial,'emulator-5700');
    if(++calls===1)throw Error('DEVICE_LOCKED · 请解锁');
  };
  const task=start({projects:['android'],androidDevice:'QA',appId:appIds.android});
  const report=await done(task);
  assert.equal(report.run.outcome,'blocked');
  assert.match(report.errors.join(),/DEVICE_LOCKED/);
  assert.equal(report.cases.length,0);
  assert.ok(!existsSync(join(project,task.runId)));
  const recovered=await done(service.retry({requestId:randomUUID(),runId:task.runId}));
  assert.equal(recovered.run.state,'passed');
  assert.equal(calls,2);
});

test('an automatically selected emulator is rechecked even without an explicit application',async t=>{
  const {service,device,start,done}=fixture(t);
  device('android','QA','emulator','emulator-5700');
  service.inventory=async()=>({devices:[{id:'other',platform:'android',kind:'emulator',serial:'emulator-5700',state:'device'}]});
  let calls=0;
  service.ensureAndroidScreen=async()=>{calls++};
  const report=await done(start({projects:['android']}));
  assert.match(report.errors.join(),/DEVICE_CHANGED/);
  assert.equal(calls,0);
});

test('a catalog launch records its automatic iOS choice without fabricating app or driver evidence',async t=>{
  const {service,device,project,done,payload,snapshots}=fixture(t);
  const simulator=device('ios',iosDevice,'simulator');
  writeFileSync(join(project,'example.spec.ts'),'// fixture');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'sample',title:'sample',projects:['ios']}]));
  const [{catalogKey}]=catalog(service).catalog;
  const click=()=>service.start({catalogKey,projects:['ios'],environment:'local',requestId:randomUUID()},
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,true);
  process.env.TESTLAB_IOS_UDID='unrelated';
  service.probeInstallation=async()=>assert.fail('unknown app should not be probed');
  let online=true;
  service.inventory=async options=>{
    assert.deepEqual(options,{simulatorPlatforms:['ios']});
    return {devices:online?[{...simulator,state:'Booted'}]:[]};
  };
  const first=click();
  const report=await done(first);
  assert.equal(report.run.state,'passed');
  assert.deepEqual(report.run.targets,{ios:{device:iosDevice,deviceKind:'simulator',state:'ready',revisionVerified:false}});
  assert.deepEqual(payload(first).selected,{IOS_UDID:iosDevice});
  assert.deepEqual(snapshots,[]);
  online=false;
  const second=click();
  const blocked=await done(second);
  assert.equal(blocked.run.targets.ios.state,'offline');
  assert.match(blocked.errors.join(),/DEVICE_OFFLINE/);
  assert.equal(existsSync(join(project,second.runId)),false);
});

test('failed-only retries keep the catalog title, skip passed devices and retain the exact selection after cancellation',async t=>{
  const {service,device,project,done,start}=fixture(t);
  // Real Playwright selection and reporting, isolated devices and no driver calls.
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(new URL('../node_modules',import.meta.url),join(project,'node_modules'),'dir');
  const android=device('android',androidDevice);
  device('ios',iosDevice,'simulator');
  let wakes=0;
  service.ensureAndroidScreen=async()=>{wakes++};
  const projects=['android','ios'];
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'},{name:'ios'}]}");
  writeFileSync(join(project,'example.spec.ts'),`
    import {test} from '@dolina/testlab';
    import {existsSync} from 'node:fs';
    test('check', {tag:'@sample'}, async ({lab},info)=>{
      const ios=info.project.name==='ios';
      if(ios&&process.env.TESTLAB_ANDROID_SERIAL&&existsSync('fixed'))throw Error('leaked Android target');
      await lab.check({label:ios?'ios check':'android check',expected:true,actual:!ios||existsSync('fixed')});
    });
    test('unchanged', {tag:'@sample'}, async ({lab})=>{await lab.check({label:'other',actual:1,expected:1})});
  `);
  const flow={id:'sample',title:'Example by name',projects,grep:'@sample',
    requiredChecksByProject:{ios:['ios check'],android:['android check']}};
  const file=join(project,'testlab.flows.json');
  writeFileSync(file,JSON.stringify([flow]));
  const [{catalogKey}]=catalog(service).catalog;
  const first=await done(start({catalogKey,projects,appIds,iosDevice,androidDevice}));
  assert.equal(first.run.state,'failed',JSON.stringify(first.errors));
  assert.equal(first.summary.total,4);
  assert.equal(first.summary.failed,1);
  assert.equal(wakes,1);
  const failed=first.cases.find(c=>c.result==='failed').caseId;
  android.state='offline';
  const inventory=service.inventory;
  service.inventory=async options=>{
    assert.deepEqual(options,{simulatorPlatforms:['ios']});
    return inventory();
  };
  writeFileSync(file,JSON.stringify([{...flow,title:'Renamed'}]));
  const retry={requestId:'again',runId:first.run.runId};
  const next=service.retry(retry);
  assert.equal(service.retry(retry).runId,next.runId);
  const second=await done(next);
  assert.equal(second.run.state,'failed');
  assert.deepEqual(second.cases.map(c=>c.caseId),[failed]);
  assert.deepEqual(second.run.projects,['ios']);
  assert.deepEqual(Object.keys(second.run.targets),['ios']);
  assert.deepEqual(second.run.requiredChecksByProject,{ios:['ios check']});
  service.capacity=0;
  const cancelled=service.retry({requestId:'cancel',runId:next.runId});
  service.cancel(cancelled.runId);
  assert.equal((await done(cancelled)).run.state,'cancelled');
  service.capacity=1;
  writeFileSync(join(project,'fixed'),'');
  const final=await done(service.retry({requestId:'resume',runId:cancelled.runId}));
  assert.equal(final.run.state,'passed');
  assert.deepEqual(final.cases.map(c=>c.caseId),[failed]);
  assert.equal(final.acceptance.allVerified,true);
  assert.equal(final.acceptance.fullRegression,false);
  assert.equal(wakes,1);
  for(const r of [first,second,final])assert.equal(r.run.title,flow.title);
  const {runs}=history(service);
  assert.equal(runs.length,4);
  assert.equal(runs[0].title,flow.title);
  assert.deepEqual(runs[0].platforms.map(p=>[p.name,p.passed,p.total]),[['ios',1,1]]);
});

test('source retries use only the failed checkout and API-only retries require no mobile bindings',()=>{
  const platforms={
    ios:{revision:'a',repository:'/ios',commit:'one'},
    android:{revision:'b',repository:'/android',commit:'two'},
  };
  const params={projects:['ios','android','api'],iosDevice,androidDevice,
    source:{app:'example',followTargets:true,...platforms.ios,platforms}};
  const scope=retryScope(params,[{project:'android'}]);
  assert.deepEqual(scope,{projects:['android'],androidDevice,
    source:{app:'example',followTargets:true,...platforms.android,platforms:{android:platforms.android}}});
  assert.deepEqual(retryScope(params,[{project:'api'}]),{projects:['api']});
  assert.deepEqual(retryScope({...params,source:undefined,appIds},[{project:'api'}]),{projects:['api']});
  assert.deepEqual(retryScope(params,[]),params);
});

test('no Android wake-up if another requested platform cannot run',async t=>{
  const {service,device,start,done}=fixture(t);
  const ios=device('ios',iosDevice);
  device('android',androidDevice);
  let wakes=0;
  service.ensureAndroidScreen=async()=>{wakes++};
  const run=()=>done(start({projects:['android','ios'],appIds,androidDevice,iosDevice}));
  ios.state='offline';
  assert.equal((await run()).run.outcome,'blocked');
  ios.state='device';
  service.verifyIOSSnapshot=async()=>{throw Error('no snapshot')};
  assert.equal((await run()).run.outcome,'blocked');
  assert.equal(wakes,0);
});

test('two independent local platforms overlap only with the capped stock configuration',async t=>{
  const {service,project,device,start,done,payload}=fixture(t);
  device('android',androidDevice);
  device('ios',iosDevice);
  const config=join(project,'playwright.config.ts');
  writeFileSync(config,readFileSync(new URL('templates/project/playwright.config.ts',plugin)));
  writeFileSync(join(project,'testlab.environments.json'),'{}');
  writeFileSync(join(project,'example.spec.ts'),'// local');
  const projects=['ios','android'];
  async function run(independentDevices,environment='local'){
    writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'one',title:'sample',projects,independentDevices}]));
    const [{catalogKey}]=catalog(service).catalog;
    const r=start({projects,environment,catalogKey,appIds,iosDevice,androidDevice});
    const report=await done(r);assert.equal(report.run.state,"passed",JSON.stringify(report.errors));
    return payload(r).serial;
  }
  assert.equal(await run(undefined),true);
  assert.equal(await run(true),false);
  assert.equal(await run(true,'shared'),true);
  writeFileSync(join(project,'testlab.environments.json'),'{"local":{"baseURL":"http://localhost/"}}');
  assert.equal(await run(true),true);
  writeFileSync(join(project,'testlab.environments.json'),'{}');
  writeFileSync(config,'// custom config');
  assert.equal(await run(true),true);
});

for(const [includeApi,debug,formalFailure=false] of [[false,false],[true,false],[false,true],[true,true],[false,false,true]])
test('real Playwright processes overlap guarded platforms with api='+includeApi+' debug='+debug+' early formal='+formalFailure, {timeout:30000},async t=>{
  const {service,project,start,done,device}=fixture(t,randomUUID());
  const {accountFile}=await loadDist('http');
  const {testAccountTag}=await import(new URL('templates/project/kit/device.mjs',plugin));
  service.capacity=2;
  const mobile=['ios','android'];
  const projects=includeApi?[...mobile,'api']:mobile;
  device('ios',iosDevice);
  device('android',androidDevice);
  const baseURL='http://localhost/';
  writeFileSync(join(project,'testlab.environments.json'),JSON.stringify({fixture:{baseURL}}));
  writeFileSync(accountFile(service),JSON.stringify({fixture:{baseURL,profiles:{
    alpha:{accountTag:testAccountTag('alpha'),dataTag:testAccountTag('dataset-0'),authorization:'Bearer unrevealed'},
    beta:{accountTag:testAccountTag('beta'),dataTag:testAccountTag('dataset-1'),platform:'ios'},
    gamma:{accountTag:testAccountTag('gamma'),dataTag:testAccountTag('dataset-2'),platform:'api'},
  }}}),{mode:0o600});
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),`
    export default {workers:1,timeout:9000,projects:[{name:'ios'},{name:'android'},{name:'api'}]};
  `);
  writeFileSync(join(project,'pair.spec.ts'),`
    import {test,openDevice} from '@dolina/testlab';
    import {writeFileSync,existsSync} from 'node:fs';
    import {setTimeout} from 'node:timers/promises';
    const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}}
    })};
    test('paired',async({lab},info)=>{
      const platform=info.project.name;
      const alias=process.env['TESTLAB_'+platform.toUpperCase()+'_ACCOUNT'];
      const debug=${debug||formalFailure};
      const retest=existsSync('fixed');
      const barrier=async()=>{
        if(debug && ['ios','android','api'].some(p=>p!==platform&&process.env['TESTLAB_'+p.toUpperCase()+'_ACCOUNT']))
          throw Error('foreign account');
        if(retest)return;

        writeFileSync(platform+'.ready','');
        const peers=${JSON.stringify(projects)};
        for(let i=0;i<100;i++){
          if(peers.every(p=>existsSync(p+'.ready'))){
            if(debug && platform==='ios'){
              for(let j=0;j<300&&!existsSync('finish-slow');j++)await setTimeout(25);
              if(!existsSync('finish-slow'))throw Error('retest did not complete');
            }
            return;
          }
          await setTimeout(25);
        }
        throw Error('no concurrent peer');
      };
      if(platform==='api') {
        if(alias!=='gamma')throw Error('wrong api binding');
        await barrier();
        await lab.check({label:'clean',expected:true,actual:true});
        return;
      }
      if(alias!==(platform==='ios'?'beta':'alpha'))throw Error('wrong binding');
      const app=process.env['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
      const device=await openDevice({sdk,platform,app,screenshots:false});
      let value=0;
      try {
        await lab.withTestData({device,account:async()=>alias,label:'example',capture:async()=>value,
          restore:async x=>{value=x;},verify:async x=>value===x},async()=>{
          value++;
          await barrier();
          if(debug&&platform==='android'&&!retest){
            if(!${includeApi})throw Error('android first failure');
            await lab.checkGroup([
              {label:'calculation',dependsOn:[],expected:2,read:async()=>value},
              {label:'independent',dependsOn:[],expected:1,read:async()=>value},
              {label:'dependent',dependsOn:['calculation'],expected:true,read:async()=>{throw Error('blocked read');}},
            ]);
          }
        });
        await lab.check({label:'clean',expected:0,actual:value});
      } finally {await device.close();}
    });
  `);
  const request={requestId:'parallel',purpose:debug?'debug':'regression',projects,appIds,iosDevice,androidDevice,...(includeApi&&{independentDevices:true}),
    ...(includeApi&&{apiAccount:'gamma'}),requiredChecks:['clean'],writeScope:{projects:mobile,accountPool:['alpha','beta']}};
  const receipt=start(request);
  assert.equal(start(request).runId,receipt.runId);
  assert.throws(()=>start({...request,writeScope:{projects,accountPool:['alpha']}}),/REQUEST_CONFLICT/);
  if(debug||formalFailure){
    assert.deepEqual(start(request).nextForResult,receipt.nextForResult);
    assert.equal(receipt.nextForResult.arguments.afterSeq,0);
    const {runId}=receipt;
    let next=receipt.nextForResult,failed=false;
    while(true){
      const result=await service.status({...next.arguments,waitMs:7000});
      assert.equal(result.state,'running',JSON.stringify(service.report(runId).errors));
      assert.ok(result.projectResults);
      next=result.nextForResult;
      assert.ok(result.remainingProjects.includes('ios'));
      const outcome=result.projectResults.find(r=>r.project==='android');
      if(!outcome)continue;
      assert.equal(outcome.state,'failed',JSON.stringify(service.report(runId).errors));
      if(outcome.released)break;
      failed=true;
      assert.equal(service.report(runId).cases.find(c=>c.project==='android').result,'failed');
      assert.throws(()=>lockDevice(service,'android',androidDevice),/设备已被占用/);
    }
    assert.ok(failed);
    if(includeApi){
      const partial=service.report(runId);
      const android=partial.cases.find(c=>c.project==='android');
      const checks=partial.verification.find(v=>v.caseId===android.caseId).checkResults;
      assert.deepEqual(checks.map(c=>c.value),['failed','passed','blocked']);
      assert.deepEqual(checks[2].blockedBy,['calculation']);
      assert.equal(partial.verification.filter(v=>v.checkResults).length,1);
      // iOS is still inside withTestData at the barrier.
      assert.deepEqual(partial.acceptance.unresolved.filter(r=>r.caseId===android.caseId),[]);
    }
    assert.equal(service.changes.listenerCount('project:'+runId),0);
    assert.throws(()=>lockDevice(service,'ios',iosDevice),/设备已被占用/);
    writeFileSync(join(project,'fixed'),'');
    const retest=start({purpose:'debug',projects:['android'],appId:appIds.android,androidDevice,
      writeScope:{projects:['android'],accountPool:['alpha']}});
    const restored=await done(retest);
    assert.equal(restored.run.state,'passed',JSON.stringify(restored.errors));
    assert.equal(service.row(runId).state,'running');
    writeFileSync(join(project,'finish-slow'),'');
    const report=await done(receipt);
    assert.equal(report.run.state,'failed');
    assert.equal(report.planned,projects.length);
    assert.equal(report.cases.length,projects.length);
    assert.equal(report.summary.passed,projects.length-1);
    assert.deepEqual(report.acceptance.unresolved,[]);
    assert.equal(report.acceptance.fullRegression,false);
    assert.equal(restored.acceptance.fullRegression,false);
    assert.match(readFileSync(report.htmlReport.path,'utf8'),/android\/index.html/);
    assert.doesNotMatch(JSON.stringify(report)+service.row(runId).params,/unrevealed|alpha|beta|gamma/);
    return;
  }
  const report=await done(receipt);
  assert.equal(report.run.state,'passed',JSON.stringify([report.errors,report.cases]).slice(0,1200));
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual(Object.keys(report.acceptance.byProject).sort(),[...projects].sort());
  assert.doesNotMatch(JSON.stringify(report)+service.row(receipt.runId).params,/unrevealed|alpha|beta|gamma/);
});

test('explicitly independent run retains the working platform when the other preflight fails',async t=>{
  const {service,device,start,done,payload}=fixture(t);
  device('ios',iosDevice);device('android',androidDevice);
  service.verifyIOSSnapshot=async()=>{throw Error('IOS_SNAPSHOT_FAILED');};
  const request=start({projects:['ios','android'],appIds,iosDevice,androidDevice,independentDevices:true});
  const report=await done(request);
  assert.equal(report.run.outcome,'blocked');
  assert.equal(report.acceptance.fullRegression,false);
  assert.equal(payload(request).selected.ANDROID_SERIAL,androidDevice);
  assert.equal(payload(request).selected.IOS_UDID,undefined);
});

test('debug without verified isolation or with shared data has one runner and one completion',async t=>{
  const {service,device,start,done,payload}=fixture(t);
  device('ios',iosDevice);device('android',androidDevice);
  const both={purpose:'debug',projects:['ios','android'],appIds,iosDevice,androidDevice};
  for(const settings of [{},{independentDevices:false},{independentDevices:true,
    writeScope:{projects:both.projects,accountTag:'0123456789abcdef'}}]){
    const run=start({...both,...settings});
    assert.equal(run.nextForResult.arguments.afterSeq,undefined);
    assert.equal(service.active.get(run.runId).projectResults,undefined);
    await done(run);
    assert.equal(payload(run).serial,true);
  }
});

test('debug wakes the owning MCP completion wait when one preflight is blocked, then waits for the peer',async t=>{
  const {duplexPair}=await import('node:stream');
  const {once}=await import('node:events');
  const {serveClient}=await loadDist('protocol');
  const {service,device,start,done,project}=fixture(t);
  device('ios',iosDevice);device('android',androidDevice);
  let resume;
  const barrier=new Promise(resolve=>{resume=resolve;});
  service.ensureAndroidScreen=()=>barrier;
  service.verifyIOSSnapshot=async()=>{throw Error('IOS_SNAPSHOT_FAILED');};
  writeFileSync(join(project,'example.spec.ts'),'// fixture');
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'one',title:'sample',projects:['android','ios'],grep:'sample'}]));
  const [{catalogKey}]=catalog(service).catalog;
  const run=start({purpose:'debug',catalogKey,projects:['ios','android'],appIds,iosDevice,androidDevice,independentDevices:true});
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  const rpc=async(id,method,params)=>{
    const event=once(client,'data');
    client.write(JSON.stringify({id,jsonrpc:'2.0',method,params})+'\n');
    const {result}=JSON.parse((await event)[0]);
    assert.ok(!result.isError,JSON.stringify(result));
    return result;
  };
  try {
    await rpc(1,'initialize');
    const meta={'dolina/sourceConversation':'original','dolina/completionWaitMs':3000,'dolina/userInput':{probe:false}};
    const first=await rpc(2,'tools/call',{...run.nextForResult,_meta:meta});
    assert.equal(first._meta,undefined);
    const value=JSON.parse(first.content[0].text);
    assert.equal(value.state,'running');
    assert.deepEqual(value.projectResults,[{project:'ios',state:'blocked',released:true}]);
    assert.deepEqual(value.remainingProjects,['android']);
    assert.deepEqual(service.progress(run.runId).progress.projectStates,{ios:'blocked'});
    assert.deepEqual(service.report(run.runId).projectStates,{ios:'blocked'});
    const second=await rpc(3,'tools/call',{...value.nextForResult,_meta:{...meta,'dolina/completionWaitMs':5}});
    assert.equal(second._meta?.['dolina/pending'],true);
    assert.equal(service.changes.listenerCount('project:'+run.runId),0);
  } finally { resume();client.destroy();socket.destroy(); }
  const report=await done(run);
  assert.equal(report.run.outcome,'blocked');
  assert.match(report.errors.join(' '),/IOS_SNAPSHOT_FAILED/);
});

test('only a released preflight can retry a blocked peer without waiting for the other device',async t=>{
  const {service,start,done,device}=fixture(t,randomUUID());
  device('ios',iosDevice);device('android',androidDevice);
  const {promise,resolve}=Promise.withResolvers();
  service.ensureAndroidScreen=()=>promise;
  service.verifyIOSSnapshot=async()=>{throw Error('IOS_SNAPSHOT_FAILED');};
  const projects=['ios','android'],accountTags={ios:'0123456789abcdef',android:'1123456789abcdef'};
  const both=start({projects,appIds,iosDevice,androidDevice,independentDevices:true,writeScope:{projects,accountTags}});
  try{
    let partial=both;
    for(let i=0;i<4&&!partial.projectResults;i++){
      partial=await service.status({...partial.nextForResult.arguments,waitMs:3000},undefined,'original');
    }
    assert.equal(partial.state,'running');
    assert.deepEqual(partial.projectResults,[{project:'ios',state:'blocked',released:true}]);
    const retry=platform=>start({projects:[platform],appId:appIds[platform],[platform+'Device']:platform==='ios'?iosDevice:androidDevice,
      writeScope:{projects:[platform],accountTag:accountTags[platform]}});
    assert.throws(()=>retry('android'),/WRITE_TURN_REPLAY/);
    service.verifyIOSSnapshot=async()=>{};
    const checked=await appCheck(service,{platform:'ios',device:iosDevice,app:appIds.ios},'original');
    assert.equal(checked.devices[0].driver,'matched');
    const result=await done(retry('ios'));
    assert.equal(result.run.state,'passed',JSON.stringify(result.errors));
    assert.equal(service.row(both.runId).state,'running');
  }finally{resolve();}
  assert.equal((await done(both)).run.outcome,'blocked');
});

test('cancelling parallel debug stops both children and releases both leases',async t=>{
  const {service,device,start,project}=fixture(t);
  device('ios',iosDevice);device('android',androidDevice);
  writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),`
    const fs=require('node:fs');
    const project=process.argv.find(a=>a.startsWith('--project=')).slice(10);
    fs.writeSync(3,JSON.stringify({kind:'case.begin',project,caseId:project,title:'wait'})+'\\n');
    setInterval(()=>{},1000);
  `);
  const {runId,nextForResult}=start({purpose:'debug',projects:['ios','android'],appIds,iosDevice,androidDevice,independentDevices:true});
  let afterSeq=0;
  const running=new Set();
  while(running.size<2){
    const result=await service.status({runId,waitFor:'events',waitMs:5000,afterSeq});
    assert.ok(result.events.length);
    afterSeq=result.nextSeq;
    for(const event of result.events)if(event.kind==='case.begin')running.add(event.project);
  }
  const slot=service.active.get(runId);
  assert.equal(slot.children.size,2);
  const waiting=service.status({...nextForResult.arguments,waitMs:5000});
  service.cancel(runId);
  assert.deepEqual(await waiting,{runId,state:'cancelled'});
  assert.equal(slot.children.size,0);
  assert.equal(service.active.has(runId),false);
  lockDevice(service,'android',androidDevice)();
  lockDevice(service,'ios',iosDevice)();
});

for(const single of [false,true])
test('formal shared runner reports the failed attempt before teardown without releasing devices, single assisted='+single,async t=>{
  const {service,project,start,done,device}=fixture(t);
  device('ios',iosDevice);
  device('android',androidDevice);
  writeFileSync(join(project,'playwright.config.ts'),'// globalSetup and globalTeardown share a runner');
  writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),`
    const fs=require('node:fs');
    const emit=e=>fs.writeSync(3,JSON.stringify(e)+'\\n');
    const sample={caseId:'a',project:'android',attempt:0};
    emit({kind:'case.begin',...sample,title:'first'});
    emit({kind:'case.end',...sample,result:'timedOut',outcome:'unexpected'});
    const timer=setInterval(()=>{
      if(fs.existsSync('finish-slow')){
        clearInterval(timer);
        emit({kind:'run.end',status:'failed'});
        process.exitCode=1;
      }
    },10);
  `);
  const requestId=randomUUID();
  const input={purpose:'regression',projects:['android'],appId:appIds.android,androidDevice,assistance:true,requestId};
  const run=single?start(input):start({purpose:'regression',projects:['ios','android'],appIds,iosDevice,androidDevice,independentDevices:true});
  if(single){
    assert.equal(run.execution.mode,'conversation');
    assert.equal(start(input).deduplicated,true);
    assert.throws(()=>service.start({...input,environment:'fixture'},undefined,'foreign'),/REQUEST_CONFLICT/);
  }
  const {runId}=run;
  const wait=run.nextForResult.arguments;
  try{
    const first=await service.interactiveStatus({...wait,waitMs:1500},'original');
    assert.equal(first.value.state,'running');
    const [notice]=first.value.changes??[];
    assert.equal(notice?.project,'android');
    assert.equal(notice.caseId,'a');
    assert.equal(notice.attempt,0);
    assert.equal(notice.result,'timedOut');
    assert.equal(notice.released,false);
    assert.throws(()=>lockDevice(service,'android',androidDevice),/设备已被占用/);
    const next=first.value.nextForResult.arguments;
    assert.equal(next.afterSeq,notice.seq);
    assert.equal((await service.interactiveStatus({...next,waitMs:0},'original')).value.changes,undefined);
    assert.equal((await service.interactiveStatus({...wait,waitMs:0},'foreign')).value.changes,undefined);
    assert.deepEqual(await service.status({runId,waitFor:'completion',waitMs:0}),{runId,state:'running'});
    writeFileSync(join(project,'finish-slow'),'');
    const report=await done(run);
    assert.equal(report.run.state,'failed');
    const replay=(await service.interactiveStatus({...wait,waitMs:0},'original')).value;
    assert.deepEqual(replay.changes,[notice]);
    assert.equal(replay.state,'failed');
    assert.equal(replay.nextForResult.name,'run_report');
  } finally {writeFileSync(join(project,'finish-slow'),'');}
});

test('MCP wait-any returns a fast peer, preserves independent cursors and detaches on timeout',async t=>{
  const {duplexPair}=await import('node:stream');
  const {once}=await import('node:events');
  const {serveClient}=await loadDist('protocol');
  const {service,project,start,done}=fixture(t);
  service.capacity=2;
  writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),`
    const fs=require('node:fs');
    const timer=setInterval(()=>{
      if(fs.existsSync(process.env.TESTLAB_RUN_ID+'.go')){
        clearInterval(timer);
        fs.writeSync(3,JSON.stringify({kind:'run.end',status:'passed'})+'\\n');
      }
    },10);
  `);
  const a=start({projects:['api']}),b=start({projects:['api']});
  const runs=[a,b].map(({runId})=>({runId,afterSeq:0}));
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  let id=0;
  const call=async(params,method='tools/call')=>{
    const event=once(client,'data');
    client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
    const {result}=JSON.parse((await event)[0]);
    return result;
  };
  const wait=(items,source='original',budget=1000)=>call({name:'run_wait_any',arguments:{runs:items},
    _meta:{'dolina/sourceConversation':source,'dolina/completionWaitMs':budget}});
  try{
    await call({},'initialize');
    const list=await call({},'tools/list');
    const tool=list.tools.find(t=>t.name==='run_wait_any');
    assert.equal(tool?.annotations.readOnlyHint,true);
    assert.equal(tool.annotations.dolina.completionWait,true);
    assert.equal((await wait(runs,'foreign')).isError,true);
    assert.equal((await wait([{...runs[0],afterSeq:-1}])).isError,true);
    const idle=await wait(runs,'original',10);
    assert.equal(idle._meta?.['dolina/pending'],true,JSON.stringify(idle));
    const waiting=wait([...runs,runs[1]]);
    writeFileSync(join(project,b.runId+'.go'),'');
    const fast=JSON.parse((await waiting).content[0].text);
    assert.deepEqual(fast.results.map(r=>[r.runId,r.state]),[[b.runId,'passed']]);
    assert.equal(service.row(a.runId).state,'running');
    assert.deepEqual(fast.nextForResult.arguments.runs,[runs[0]]);
    for(const {runId} of runs)for(const event of ['complete:','input:','project:'])
      assert.equal(service.changes.listenerCount(event+runId),0);
    writeFileSync(join(project,a.runId+'.go'),'');
    await done(a);
    assert.equal(JSON.parse((await wait([runs[0]])).content[0].text).nextForResult,undefined);
  }finally{client.destroy();socket.destroy();}
});

test('formal shared Playwright hooks run once while an independent check is still pending', {timeout:30000}, async t=>{
  const {service,project,start,done,device}=fixture(t);
  device('ios',iosDevice);
  device('android',androidDevice);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'hooks.ts'),`
    import {appendFileSync} from 'node:fs';
    export default async function setup(){
      appendFileSync('phases','start ');
      return async()=>{appendFileSync('phases','end');};
    }
  `);
  writeFileSync(join(project,'playwright.config.ts'),`
    export default {globalSetup: require.resolve('./hooks.ts'), timeout:15000,
      projects:[{name:'ios'},{name:'android'}]};
  `);
  writeFileSync(join(project,'pair.spec.ts'),`
    import {test} from '@dolina/testlab';
    import {writeFileSync,existsSync} from 'node:fs';
    import {setTimeout} from 'node:timers/promises';
    test('shared',async({lab},info)=>{
      if(info.project.name==='ios'){
        writeFileSync('slow-ready','');
        while(!existsSync('release-slow'))await setTimeout(20);
        await lab.check({label:'peer',expected:true,actual:true});
      }else{
        while(!existsSync('slow-ready'))await setTimeout(20);
        await lab.checkGroup([
          {label:'first',dependsOn:[],expected:1,read:async()=>0},
          {label:'second',dependsOn:[],expected:1,read:async()=>{
            while(!existsSync('release-fast'))await setTimeout(20);
            return 1;
          }},
        ]);
      }
    });
  `);
  const run=start({purpose:'regression',projects:['ios','android'],appIds,iosDevice,androidDevice,independentDevices:true});
  try{
    const first=await service.interactiveStatus({...run.nextForResult.arguments,waitMs:10000},'original');
    const notice=first.value.changes?.[0];
    assert.equal(notice?.kind,'step.end',JSON.stringify([first,service.report(run.runId).errors]));
    assert.equal(notice.project,'android');
    assert.equal(notice.result,'failed');
    assert.equal(first.value.state,'running');
    assert.equal(readFileSync(join(project,'phases'),'utf8'),'start ');
    writeFileSync(join(project,'release-fast'),'');
    const second=await service.interactiveStatus({...first.value.nextForResult.arguments,waitMs:5000},'original');
    assert.equal(second.value.changes[0].kind,'case.end');
    assert.equal(second.value.changes[0].released,false);
    assert.equal(second.value.state,'running');
    assert.throws(()=>lockDevice(service,'android',androidDevice),/设备已被占用/);
    writeFileSync(join(project,'release-slow'),'');
    const report=await done(run);
    assert.equal(report.run.state,'failed');
    assert.equal(report.summary.passed,1);
    assert.equal(readFileSync(join(project,'phases'),'utf8'),'start end');
  } finally {
    writeFileSync(join(project,'release-fast'),'');
    writeFileSync(join(project,'release-slow'),'');
  }
});

test('pinned identity preflight binds only the original conversation and target, without serializing the account',async t=>{
  const {linkLocalKit}=await import('./local-kit-fixture.mjs');
  const {serveClient}=await loadDist('protocol');
  const {once}=await import('node:events');
  const {duplexPair}=await import('node:stream');
  const {service,device,project,start,done}=fixture(t);
  device('android',androidDevice);
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,service);
  let id=0;
  const rpc=async(method,params)=>{
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await response)[0]).result;
  };
  await rpc('initialize',{});
  const tools=(await rpc('tools/list',{})).tools;
  for(const [tool,field] of [['run_start','writeScope'],['run_report','recoveryProof']])
    assert.equal(tools.find(x=>x.name===tool).inputSchema.properties[field].properties.identityRunId.type,'string');
  const call=async(name,args,source='original',fail=false)=>{
    const result=await rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':source}});
    const text=result.content[0].text;
    assert.equal(!!result.isError,fail,text);
    return fail?text:JSON.parse(text);
  };
  // Real Playwright + real kit, synthetic account, no phone.
  const modules=join(project,'node_modules');
  rmSync(modules,{recursive:true,force:true});
  for(const file of ['kit','package.json'])
    cpSync(new URL('templates/project/'+file,plugin),join(project,file),{recursive:true});
  linkLocalKit(project);
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}]}");
  const account='example-user-'+randomUUID();
  const tag=createHash('sha256').update('testlab-account\0'+account).digest('hex').slice(0,16);
  writeFileSync(join(project,'identity.spec.ts'),`
    import {test} from '@dolina/testlab';
    test('identity',async({lab})=>{
      lab.bindTestIdentity('${account}');
      await lab.check({label:'identity ready',actual:true,expected:true});
    });
  `);
  const target={projects:['android'],androidDevice,appId:appIds.android,environment:'fixture'};
  const initial=await call('run_start',{...target,requestId:randomUUID(),purpose:'debug'});
  assert.equal(initial.codePinned,true);
  const identityRunId=initial.runId;
  await service.status({runId:identityRunId,waitFor:'completion',waitMs:30000});
  const report=await call('run_report',{runId:identityRunId,brief:true});
  assert.equal(report.identityRunId,identityRunId,JSON.stringify(report));
  assert.match(report.identityNext,/workspace_snapshot.*overview.*catalogKey/);
  assert.match(report.identityNext,/一次/);
  assert.equal((await call('run_report',{runId:identityRunId})).identityNext,report.identityNext);
  const peer=await call('run_report',{runId:identityRunId},'peer');
  assert.equal(peer.identityRunId,undefined);
  assert.equal(peer.identityNext,undefined);
  assert.equal(existsSync(join(service.dir,identityRunId,'execution')),false);
  const writeScope={projects:['android'],identityRunId};
  const request={...target,writeScope,requestId:randomUUID(),purpose:'regression'};
  for(const change of [{appId:'other.app'},{androidDevice:'other'}, {environment:'other'}, {projects:['android','api']},
    ...[{accountTag:tag},{accountPool:['other']},{accountTags:{android:tag}},{identityRunId:randomUUID()}].map(extra=>({writeScope:{...writeScope,...extra}}))])
    assert.throws(()=>start({...request,...change}),/IDENTITY_UNAVAILABLE/);
  assert.match(await call('run_start',request,'peer',true),/IDENTITY_UNAVAILABLE/);
  // Exercise the real guard with a deterministic worker. Only the service
  // resolves the preflight reference. No tag is delivered to the new worker.
  rmSync(modules,{recursive:true,force:true});
  const cli=join(modules,'@playwright/test');
  mkdirSync(cli,{recursive:true});
  writeFileSync(join(cli,'cli.js'),`
    const env=process.env;
    if(env.TESTLAB_IDENTITY_PLATFORM||JSON.stringify(env).includes('${tag}'))throw Error('unexpected identity');
    const fs=require('node:fs'),path=require('node:path');
    const mode=fs.existsSync(path.join(__dirname,'recover'))?'recover':'write';
    const socket=require('node:net').createConnection(env.TESTLAB_WRITE_SOCKET);
    const send=data=>socket.write(JSON.stringify(data)+'\\n');
    socket.on('connect',()=>send({mode,runId:env.TESTLAB_RUN_ID,
      environment:env.TESTLAB_ENV,platform:'android',serial:env.TESTLAB_ANDROID_SERIAL,
      app:env.TESTLAB_ANDROID_APP_ID,accountTag:'${tag}',retry:0}));
    socket.on('data',text=>{
      if(text.toString()==='authorized\\n')send({op:'begin'});
      else if(text.toString()==='begin\\n')send({outcome:mode==='write'?'unverified':'verified'});
      else if(text.toString()==='closed\\n')require('node:fs').writeSync(3,JSON.stringify({kind:'run.end',status:'passed'})+'\\n');
      else throw Error('denied');
    });
  `);
  process.env.TESTLAB_IDENTITY_PLATFORM='android';
  const first=await call('run_start',request);
  assert.equal((await call('run_start',request)).runId,first.runId);
  assert.match(await call('run_start',request,'peer',true),/REQUEST_CONFLICT.*从未用过的 requestId/);
  assert.throws(()=>start({...request,requestId:randomUUID()}),/IDENTITY_UNAVAILABLE/);
  const result=await done(first);
  assert.equal(result.run.outcome,'blocked');
  assert.match(result.errors.join(),/RESTORE_UNVERIFIED/);
  const query={runId:first.runId,recoveryProof:{platform:'android',identityRunId}};
  assert.equal((await call('run_report',query)).recoveryProof.state,'pending');
  const recovery={...request,requestId:randomUUID(),writeScope:{...writeScope,recoverRunId:first.runId}};
  assert.match(await call('run_start',recovery,'peer',true),/IDENTITY_UNAVAILABLE/);
  writeFileSync(join(cli,'recover'),'');
  const recovered=await call('run_start',recovery);
  assert.equal((await done(recovered)).run.state,'passed');
  const {recoveryProof}=await call('run_report',query);
  assert.equal(recoveryProof.state,'verified');
  assert.equal(recoveryProof.verificationRunId,recovered.runId);
  const repeat=start({...recovery,requestId:randomUUID()});
  assert.equal(repeat.started,false);
  assert.deepEqual(repeat.recoveryProof,recoveryProof);
  await call('run_report',query,'peer',true);
  await call('run_report',{...query,recoveryProof:{...query.recoveryProof,accountTag:tag}},'original',true);
  for(const data of [result,first,report,service.db.prepare('SELECT params FROM runs').all(),service.db.prepare('SELECT body FROM events').all()]){
    assert.ok(!JSON.stringify(data).includes(tag));
    assert.ok(!JSON.stringify(data).includes(account));
  }
  service.db.prepare("INSERT INTO runtime_options VALUES (?,1)").run('archived:'+identityRunId);
  await call('run_report',query,'original',true);
});

test('identity handles fail closed for incomplete, invalid or stale read-only probes',async t=>{
  const {project,device,service,start,done}=fixture(t);
  device('ios',iosDevice,'simulator');
  const target={projects:['ios'],iosDevice,appIds:{ios:appIds.ios},purpose:'debug'};
  const cli=join(project,'node_modules/@playwright/test/cli.js');
  writeFileSync(cli,`
    const fs=require('node:fs');
    const env=process.env, mode=fs.readFileSync('mode','utf8');
    const lines=event=>fs.writeSync(3,JSON.stringify(event)+'\\n');
    const file=env.TESTLAB_INPUT_DIR+'/identity-ios.tag';
    const data='abcdef0123456789';
    if(mode==='link'||mode==='symlink'){
      fs.writeFileSync(file+'.temp',data,{mode:0o600});
      if(mode==='link')fs.linkSync(file+'.temp',file);else fs.symlinkSync(file+'.temp',file);
    }else fs.writeFileSync(file,mode==='invalid'?data+'\\n':data,{mode:0o600});
    if(mode==='duplicate')fs.writeFileSync(file.replace('.tag','.invalid'),'');
    const identity=env.TESTLAB_IDENTITY_PLATFORM;
    if(mode==='ineligible'?identity!==undefined:identity!=='ios')throw Error('unexpected identity target');
    for(const caseId of mode==='multiple'?['a','b']:['a']){
      lines({kind:'case.begin',caseId,project:'ios',title:'identity'});
      if(mode!=='skipped')lines({kind:'check',caseId,data:{label:'ready',actual:mode!=='caught',expected:true}});
      lines({kind:'case.end',caseId,result:mode==='skipped'?'skipped':'passed',outcome:'expected'});
    }
    lines({kind:'run.end',status:mode==='failed'?'failed':'passed'});
  `);
  process.env.TESTLAB_IDENTITY_PLATFORM='ios';
  for(const mode of ['link',...(process.platform==='win32'?[]:['symlink']),'invalid','duplicate','multiple','skipped','caught','failed','ineligible','valid']){
    writeFileSync(join(project,'mode'),mode);
    const probe=start({...target,...(mode==='ineligible'&&{retries:1})});
    const result=await done(probe);
    if(mode!=='failed')assert.equal(result.run.state,'passed',mode+' '+result.errors.join());
    assert.equal(service.hasTestIdentity(probe.runId,'original'),mode==='valid',mode);
    const writeScope={projects:['ios'],identityRunId:probe.runId};
    if(mode==='valid'){
      const now=Date.now();
      t.mock.method(Date,'now',()=>now+30*60_000+1);
    }
    assert.throws(()=>start({...target,writeScope}),/IDENTITY_UNAVAILABLE/);
  }
});

test('unattended round trip rejects an emulator before reserving a round', async t=>{
  const {service,device,project,start}=fixture(t);
  device('android','QA','emulator','emulator-5700');
  const projects=['android'],requiredChecks=['g add','g open','g remove'];
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'trip',title:'Trip',projects,grep:'@trip$',requiredChecks}]));
  writeFileSync(join(project,'trip.spec.ts'),"import {test} from '@playwright/test';\ntest('Trip @trip',async()=>{});\n");
  const catalogKey=catalog(service).catalog[0].catalogKey;
  const requestId=randomUUID();
  assert.throws(()=>start({requestId,projects,androidDevice:'QA',appId:appIds.android,catalogKey,
    writeScope:{projects,accountTag:'0123456789abcdef'},unattended:true,stability:{id:randomUUID(),round:1}}),/ROUNDTRIP_TARGET.*模拟器.*未消耗/);
  assert.equal(service.db.prepare('SELECT count(*) n FROM runs WHERE request=?').get(requestId).n,0);
  assert.equal(service.db.prepare("SELECT 1 FROM runtime_options WHERE name GLOB 'tripPreflight:*'").get(),undefined);
});

async function tripFixture(t,managed=false,inspectOpened=false){
  const {cpSync,appendFileSync}=await import('node:fs');
  const {service,device,project,start,done}=fixture(t);
  device('android',androidDevice);
  const modules=join(project,'node_modules');
  rmSync(modules,{recursive:true,force:true});
  symlinkSync(realpathSync('node_modules'),modules,'junction');
  for(const file of ['kit','package.json'])
    cpSync(new URL('templates/project/'+file,plugin),join(project,file),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}]}");
  const projects=['android'],requiredChecks=['group-0','group-1','group-2','group-3']
    .flatMap(group=>['add','open','remove'].map(action=>group+' '+action));
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'trip',title:'Trip',projects,grep:'@trip$',requiredChecks}]));
  const client=`createAgentDeviceClient=()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}},
      interactions:{press:async()=>{}},
      capture:{snapshot:async()=>({nodes:[{index:0,ref:'x',type:'Button',rect:{x:1,y:3,width:20,height:30},identifier:'target',enabled:true}]})}
    })`;
  if(managed){
    // Test the real process identity parser without using a host adb binary.
    const sdk=join(service.dir,'sdk');
    stageAdb(sdk,androidDevice,appIds.android);
    process.env.ANDROID_HOME=sdk;
    appendFileSync(new URL(deviceModule(service)),`\nexport const ${client};`);
  }
  const log=join(service.dir,'mutations');
  process.env.TRIP_LOG=log;
  writeFileSync(log,'');
  writeFileSync(join(project,'trip.spec.ts'),`
    import {test,openDevice} from './kit/index';
    import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
    ${managed?'const sdk=undefined;':'const '+client+';const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient};'}
    test('Trip @trip',async({lab})=>{
      const file=process.env.TRIP_FIXTURE;
      const collection=JSON.parse(readFileSync(file,'utf8'));
      const device=await openDevice({sdk,platform:'android',app:'org.example.android',screenshots:false});
      const trace=(step)=>${inspectOpened}&&appendFileSync(process.env.TRIP_LOG+'.trace',step+'\\n');
      const groups=collection.items.map((ids,i)=>{
        const id='group-'+i;
        return {id,checks:['add','open','remove'].map(a=>id+' '+a),
          read:async()=>({group:id,ids,empty:!ids.length,complete:true,fresh:true}),
          candidates:async()=>({group:id,complete:true,rows:['private-new','private-alternate'].map(id=>({id,eligible:true}))}),
          locate:async(action,x)=>{
            if(action==='remove')trace('reopen');
            return {id:x,actionable:true,selected:ids.includes(x)};
          },
          ...(${inspectOpened}&&{locateOpened:async x=>{
            trace('inspect');
            return {id:x,group:id,fresh:true,actionable:true,selected:ids.includes(x)};
          }}),
          act:async(a,x)=>{
            await device.tap('target');
            appendFileSync(process.env.TRIP_LOG,[a,id,x].join(' ')+'\\n');
            if(a==='add')ids.push(x);else ids.splice(ids.indexOf(x),1);
            writeFileSync(file,JSON.stringify(collection));
          },
          owns:async()=>{trace('owner');return true;},
          openFromList:async x=>{
            trace('open');
            return {id:collection.wrong&&i===1?'other':x,group:id,fromList:true};
          }};
      });
      try{await lab.roundTrip({label:'collection',account:async()=>{trace('identity');return collection.account;},device,groups});}
      finally{await device.close();}
    });
  `);
  const catalogKey=catalog(service).catalog[0].catalogKey;
  const activate=(name='mixed',wrong=false)=>{
    const account='sample-private-account-'+name;
    const accountTag=createHash('sha256').update('testlab-account\0'+account).digest('hex').slice(0,16);
    const counts=({mixed:[2,1,0,1],empty:[0,0,0,0],populated:[1,2,1,1]})[name];
    const items=counts.map(n=>Array.from({length:n},(_,j)=>'private-old-'+j));
    const original=JSON.stringify({account,items,wrong});
    // Revisit the first and third collections without resetting their data.
    const state=join(service.dir,'collection-'+name+'.json');
    process.env.TRIP_FIXTURE=state;
    if(!existsSync(state))writeFileSync(state,original);
    return {scope:{projects,androidDevice,appId:appIds.android,catalogKey,writeScope:{projects,accountTag}},
      verify:()=>assert.equal(readFileSync(state,'utf8'),original)};
  };
  return {service,project,start,done,activate,trace:()=>readFileSync(log+'.trace','utf8').trim().split('\n'),writes:()=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean)};
}

test('managed Playwright trip opens each detail once and shares only the initial adjacent identity check',async t=>{
  const {start,done,activate,writes,trace}=await tripFixture(t,true,true);
  const {scope,verify}=activate();
  const report=await done(start({...scope,unattended:true}));
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.acceptance.roundTrip.eligible,true);
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual(report.acceptance.roundTrip.groups.map(g=>g.verified),[3,3,3,3]);
  assert.deepEqual(trace(),['identity',...Array.from({length:4},()=>[
    'identity','identity','owner','open','inspect'
  ]).flat(),'identity','identity']);
  assert.equal(writes().length,8);
  verify();
});

test('missing Android process proof stops managed unattended runs before writes without blocking ordinary runs',async t=>{
  const {start,done,activate,writes}=await tripFixture(t,true);
  const {scope,verify}=activate();
  const previous=process.env.TESTLAB_QA_NO_STAT;
  t.after(()=>{if(previous===undefined)delete process.env.TESTLAB_QA_NO_STAT;else process.env.TESTLAB_QA_NO_STAT=previous;});
  process.env.TESTLAB_QA_NO_STAT='1';
  const report=await done(start({...scope,unattended:true}));
  assert.equal(report.run.state,'failed');
  assert.match(report.cases[0].attempts[0].error,/DEVICE_PROCESS_UNKNOWN/);
  assert.deepEqual(writes(),[]);
  assert.equal(report.acceptance.roundTrip.device.processState,'unknown');
  assert.equal(report.acceptance.roundTrip.device.restarts,0);
  verify();
  const normal=await done(start({...scope,unattended:false}));
  assert.equal(normal.run.state,'passed',JSON.stringify(normal.errors));
  assert.equal(writes().length,8);
  verify();
});

test('an unattended deadline leaves a cause in the original report and does not look like manual cancellation',async t=>{
  const {start,done,activate}=await tripFixture(t);
  const {scope}=activate();
  const timer=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>timer(fn,ms===420000?5:ms,...args));
  const report=await done(start({...scope,unattended:true}));
  assert.equal(report.run.state,'cancelled');
  assert.match(report.errors.join(),/ROUNDTRIP_DEADLINE.*无新业务或恢复记录/);
});

// Advance only the service clock. Real Playwright, guard IPC and the kit
// run normally against a simulated device. No wall-time or grant TTL changes.
for(const stall of [false,true])test('unattended progress '+(stall?'drains after a stalled receipt':'continues past the old total limit'),
  {timeout:30000},async t=>{
  const {start,done,activate,writes}=await tripFixture(t,true);
  const {scope,verify}=activate();
  const elapsed=()=>stall?(writes().length?310000:0):writes().length*130000;
  t.mock.method(performance,'now',elapsed);
  const report=await done(start({...scope,unattended:true}));
  const trip=report.acceptance.roundTrip;
  assert.equal(report.run.state,stall?'failed':'passed',JSON.stringify(report.errors));
  assert.equal(trip.recovered,true);
  assert.equal(trip.eligible,!stall);
  assert.deepEqual(trip.groups.map(g=>g.verified),stall?[3,0,0,0]:[3,3,3,3]);
  assert.equal(writes().length,stall?2:8);
  if(stall)assert.match(report.cases[0].attempts[0].error,/ROUNDTRIP_BUDGET/);
  else assert.ok(elapsed()>1000000);
  verify();
});

// Real Playwright, template kit, service and guard. The injected SDK has no
// process witness and therefore cannot qualify as an autonomous phone run.
test('round-trip catalog recovers mixed data, rejects simulated device evidence and stops a failed batch', {timeout:30000}, async t=>{
  const {service,project,start,done,activate}=await tripFixture(t);
  const {scope:common,verify}=activate();
  const plain=await done(start(common));
  assert.equal(plain.run.state,'passed',JSON.stringify([plain.errors,plain.cases[0]?.attempts[0].error]));
  assert.equal(plain.cases[0].attempts[0].checks.length,12);
  const batch=randomUUID();
  const strict={...common,unattended:true,stability:{id:batch,round:1},requestId:randomUUID()};
  const one=start(strict);
  assert.equal(start(strict).runId,one.runId);
  assert.throws(()=>start({...strict,requestId:randomUUID()}),/ROUNDTRIP_ORDER/);
  const report=await done(one);
  const result=report.acceptance.roundTrip;
  assert.equal(result?.recovered,true,JSON.stringify([report.errors,result,report.cases[0]?.attempts[0].error]));
  assert.deepEqual(result.groups.map(g=>g.verified),[3,3,3,3]);
  assert.ok(result.reasons.includes('device'));
  verify();
  assert.equal(report.acceptance.stability.status,'stopped');
  assert.equal(report.acceptance.stability.rounds[0].verified,12);
  assert.equal(report.acceptance.stability.rounds[0].recovered,true);
  assert.equal(report.run.state,'failed');
  assert.equal(report.acceptance.fullRegression,false);
  assert.doesNotMatch(JSON.stringify(report),/private-old|private-new|sample-private-account/);
  assert.throws(()=>start({...common,unattended:true,stability:{id:batch,round:2}}),/ROUNDTRIP_PREFIX/);
});

test('a valid blocked preflight persists without an invented run, stray requests do not consume the round',async t=>{
  const {service,project,start,activate,writes}=await tripFixture(t);
  const {scope,verify}=activate();
  const id=randomUUID(),request={...scope,unattended:true,stability:{id,round:1},requestId:randomUUID()};
  const blocked=()=>service.db.prepare("SELECT name,value FROM runtime_options WHERE name GLOB 'tripPreflight:*'").all();
  const invalid=join(project,'offline');
  mkdirSync(invalid);
  assert.throws(()=>start({...request,stability:{id,round:2}}),/ROUNDTRIP_ORDER/);
  assert.throws(()=>start({...request,androidDevice:'missing'}),/ROUNDTRIP_INPUT/);
  assert.throws(()=>start({...request,purpose:'debug'}),/ROUNDTRIP_SCOPE/);
  assert.deepEqual(blocked(),[]);
  assert.throws(()=>start(request),/ROUNDTRIP_INPUT.*offline.*ROUNDTRIP_PREFLIGHT.*第 1 轮/);
  rmSync(invalid,{recursive:true});
  const receipt=blocked();
  assert.equal(receipt.length,1);
  assert.doesNotMatch(JSON.stringify(receipt),new RegExp([id,request.requestId,androidDevice,scope.writeScope.accountTag,'original','offline'].join('|')));
  const reconnect=new Runs(service.project,dirname(service.dir));
  try{
    reconnect.inspect=()=>assert.fail('replaying a stopped batch must not repeat preflight');
    const replay=(p={},owner='original')=>reconnect.start({environment:'fixture',...request,...p},undefined,owner);
    assert.throws(()=>replay(),/ROUNDTRIP_PREFLIGHT.*第 1 轮.*ROUNDTRIP_INPUT/);
    assert.throws(()=>replay({requestId:randomUUID()}),/ROUNDTRIP_PREFLIGHT/);
    assert.throws(()=>replay({stability:{id:randomUUID(),round:1}}),/ROUNDTRIP_REQUEST/);
    assert.throws(()=>replay({},'other'),/ROUNDTRIP_PREFIX/);
  }finally{reconnect.db.close();}
  assert.deepEqual(blocked(),receipt);
  assert.equal(service.db.prepare('SELECT count(*) n FROM runs').get().n,0);
  assert.deepEqual(writes(),[]);
  verify();
});

test('saved branch is context only for a catalog regression of the explicitly installed build',async t=>{
  const {service,start,done,activate,writes}=await tripFixture(t,true);
  service.db.prepare('INSERT INTO platform_targets VALUES(?,?,?,?)').run('android','local','feature-a','refs/heads/feature-a');
  const {scope,verify}=activate();
  const {runId}=start({...scope,unattended:true});
  const report=await done({runId});
  assert.deepEqual(report.acceptance.roundTrip.groups.map(g=>g.verified),[3,3,3,3]);
  assert.equal(report.acceptance.roundTrip.recovered,true);
  assert.equal(writes().length,8);
  verify();
  assert.equal(report.run.state,'passed',JSON.stringify([report.errors,report.acceptance.unverifiedRevisions]));
  assert.equal(report.acceptance.fullRegression,true);
  assert.equal(report.acceptance.roundTrip.eligible,true);
  assert.equal(report.run.targets.android.revisionVerified,false);
  assert.equal(report.run.targets.android.requestedRevision,undefined);
  assert.equal(report.run.targets.android.configuredRevision,'feature-a');
  assert.equal(report.acceptance.unverifiedRevisions,undefined);
  const proof=delivery(service,{runId,catalogKey:scope.catalogKey});
  assert.equal(proof.checks,12);
  assert.deepEqual(proof.unverified,['android']);
});

// Five independent real workers and persistent service receipts. All devices,
// accounts, application state and process observations are isolated fixtures.
test('managed five-round fixture replays service proof, not the green row, and deduplicates reconnects',
  {timeout:90000},async t=>{
  const {service,start,done,activate,writes}=await tripFixture(t,true);
  const id=randomUUID(),receipts=[];
  let summary,last;
  for(const [i,profile] of ['mixed','empty','populated','mixed','populated'].entries()){
    const round=i+1,{scope,verify}=activate(profile);
    const request={...scope,unattended:true,stability:{id,round},requestId:randomUUID()};
    const receipt=start(request);
    last=request;
    receipts.push(receipt.runId);
    assert.equal(start(request).runId,receipt.runId);
    assert.throws(()=>start({...request,requestId:randomUUID()}),/ROUNDTRIP_ORDER/);
    if(round<5)assert.throws(()=>start({...request,requestId:randomUUID(),stability:{id,round:round+1}}),/ROUNDTRIP_PREFIX/);
    const report=await done(receipt);
    assert.equal(report.run.state,'passed',JSON.stringify([report.errors,report.cases[0]?.attempts[0].error,report.acceptance]));
    assert.equal(report.acceptance.roundTrip.eligible,true);
    summary=report.acceptance.stability;
    assert.equal(summary.completed,round,JSON.stringify(summary));
    assert.equal(summary.status,round===5?'complete':'pending');
    assert.equal(start(request).runId,receipt.runId);
    assert.equal(writes().length,round*8);
    verify();
    if(round===3){
      // Persisted green state alone does not suffice. Restore the fixture
      // afterward to test continuation from the very same three receipts.
      const next={...request,requestId:randomUUID(),stability:{id,round:4}};
      const check=service.db.prepare("SELECT seq,at,body FROM events WHERE run=? AND json_extract(body,'$.kind')='check' AND json_extract(body,'$.data.label')='group-2 open'").get(receipt.runId);
      service.db.prepare('DELETE FROM events WHERE run=? AND seq=?').run(receipt.runId,check.seq);
      try{
        const partial=service.report(receipt.runId);
        assert.equal(partial.run.state,'passed');
        assert.equal(partial.acceptance.roundTrip.eligible,false);
        assert.equal(partial.acceptance.stability.completed,2);
        assert.equal(partial.acceptance.stability.rounds[2].verified,11);
        assert.throws(()=>start(next),/ROUNDTRIP_PROOF/);
        assert.equal(writes().length,24);
      }finally{
        service.db.prepare('INSERT INTO events(run,seq,at,body) VALUES (?,?,?,?)').run(receipt.runId,check.seq,check.at,check.body);
      }
      const trip=service.db.prepare("SELECT seq,at,body FROM events WHERE run=? AND json_extract(body,'$.kind')='trip.result'").get(receipt.runId);
      const update=service.db.prepare('UPDATE events SET body=? WHERE run=? AND seq=?');
      const invalid=()=>{
        const damaged=service.report(receipt.runId).acceptance;
        assert.equal(damaged.roundTrip.eligible,false);
        assert.equal(damaged.stability.completed,2);
        assert.throws(()=>start(next),/ROUNDTRIP_PROOF/);
        assert.equal(writes().length,24);
      };
      update.run(JSON.stringify({...JSON.parse(trip.body),runId:receipts[1]}),receipt.runId,trip.seq);
      try{invalid();}finally{update.run(trip.body,receipt.runId,trip.seq);}
      const extra=service.db.prepare('INSERT INTO events(run,seq,at,body) VALUES (?,?,?,?)').run(receipt.runId,trip.seq+10,trip.at,trip.body);
      try{invalid();}finally{service.db.prepare('DELETE FROM events WHERE rowid=?').run(extra.lastInsertRowid);}
    }
  }
  assert.deepEqual(summary.rounds.map(r=>r.runId),receipts);
  assert.equal(new Set(receipts).size,5);
  assert.ok(summary.rounds.every(r=>r.recovered&&r.restarts===0&&r.verified===12&&r.mutations===8&&!r.assisted));
  assert.doesNotMatch(JSON.stringify(summary),/private|[a-f0-9]{64}/);
  assert.ok(writes().slice(16,24).every(line=>line.endsWith('private-new')));
  assert.ok(writes().slice(32).every(line=>line.endsWith('private-alternate')));
  // A new service instance must resolve the old request without driver I/O.
  const reconnect=new Runs(service.project,dirname(service.dir));
  try{
    assert.deepEqual(reconnect.report(receipts[0]).acceptance.stability,summary);
    const replay=reconnect.start({environment:'fixture',...last},undefined,'original');
    assert.equal(replay.runId,receipts[4]);
    assert.equal(replay.deduplicated,true);
    assert.throws(()=>reconnect.start({environment:'fixture',...last},undefined,'other'),/REQUEST_CONFLICT/);
    assert.equal(writes().length,40);
  }finally{reconnect.db.close();}
});

for(const stop of ['failed','cancelled','blocked'])test('third round '+stop+' preserves the prefix and prevents a fourth worker',
  {timeout:60000},async t=>{
  const {service,start,done,activate,writes}=await tripFixture(t,true);
  const id=randomUUID(),receipts=[];
  for(const [i,profile] of ['mixed','empty','populated'].entries()){
    const round=i+1,{scope,verify}=activate(profile,round===3&&stop==='failed');
    const request={...scope,unattended:true,stability:{id,round},requestId:randomUUID()};
    if(round===3&&stop==='blocked'){
      service.db.prepare("DELETE FROM devices WHERE key=?").run('android:'+androidDevice);
      assert.throws(()=>start({...request,androidDevice:'different'}),/ROUNDTRIP_PREFIX/);
      assert.throws(()=>start({...request,stability:{id,round:4}}),/ROUNDTRIP_ORDER/);
      assert.throws(()=>start(request),/DEVICE_UNREGISTERED.*ROUNDTRIP_PREFLIGHT/);
      const summary=service.report(receipts[0]).acceptance.stability;
      assert.equal(summary.completed,2);
      assert.equal(summary.status,'stopped');
      assert.equal(summary.reason,'DEVICE_UNREGISTERED');
      assert.deepEqual(summary.rounds.slice(0,2).map(r=>r.runId),receipts);
      const last=summary.rounds[2];
      assert.equal(last.phase,'preflight');
      assert.equal(last.round,3);
      assert.equal(last.state,'blocked');
      assert.equal(last.runId,undefined);
      assert.throws(()=>start({...request,requestId:randomUUID(),stability:{id,round:4}}),/ROUNDTRIP_PREFLIGHT/);
      assert.equal(service.db.prepare('SELECT count(*) n FROM runs').get().n,2);
      assert.equal(writes().length,16);
      verify();
      return;
    }
    const result=start(request);
    receipts.push(result.runId);
    if(round===3&&stop==='cancelled')service.cancel(result.runId);
    const report=await done(result);
    verify();
    assert.equal(report.run.state,round===3?stop:'passed');
    if(round<3)continue;
    const summary=report.acceptance.stability;
    assert.equal(summary.completed,2);
    assert.equal(summary.status,'stopped');
    assert.deepEqual(summary.rounds.map(r=>r.runId),receipts);
    assert.equal(summary.rounds.at(-1).state,stop);
    if(stop==='failed'){
      assert.equal(summary.rounds.at(-1).recovered,true);
      assert.equal(summary.rounds.at(-1).verified,10);
      assert.equal(report.acceptance.roundTrip.groups[1].failed[0],'group-1 open');
    }
    assert.equal(start(request).runId,result.runId);
    assert.throws(()=>start({...request,requestId:randomUUID(),stability:{id,round:4}}),/ROUNDTRIP_PREFIX/);
    assert.equal(service.db.prepare('SELECT count(*) n FROM runs').get().n,3);
    assert.equal(writes().length,stop==='failed'?24:16);
  }
});

test('explicit keep-current commits independent receipts on both devices without marking either as restored',async t=>{
  const {device,start,done,service,project}=fixture(t);
  const {testAccountTag}=await import(new URL('templates/project/kit/device.mjs',plugin));
  const {readRecoveryProof}=await loadDist('write-guard');
  const projects=['android','ios'];
  const accountTags=Object.fromEntries(projects.map(p=>[p,testAccountTag('owner-'+p)]));
  device('android',androidDevice);
  device('ios',iosDevice,'simulator');
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'},{name:'ios'}]}");
  writeFileSync(join(project,'keep.spec.ts'),`
    import {test,openDevice} from '@dolina/testlab';
    const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}}
    })};
    test('keep',async({lab},info)=>{
      const platform=info.project.name;
      const app=process.env['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
      const device=await openDevice({sdk,platform,app,screenshots:false});
      try{
        let value=0;
        await lab.withTestData({device,label:'retain',account:async()=>'owner-'+platform,
          disposition:'keep-current',capture:async()=>value,verifyCurrent:async before=>value===before+1},
          async()=>{value++;await lab.check({label:'saved',actual:value,expected:1})});
      }finally{await device.close()}
    });
  `);
  const writeScope={projects,accountTags,disposition:'keep-current'};
  const request={requestId:'keep',projects,appIds,iosDevice,androidDevice,requiredChecks:['saved'],writeScope};
  for(const extra of [{dataTags:accountTags},{accountPool:['a','b']},{accountTags:{...accountTags,ios:accountTags.android}},
    {disposition:'dispose'},{recoverRunId:randomUUID()},{projects:['ios']}])
    assert.throws(()=>start({...request,writeScope:{...writeScope,...extra}}),/WRITE_(KEEP_SCOPE|SCOPE_INVALID)/);
  assert.throws(()=>start({...request,unattended:true}),/WRITE_KEEP_SCOPE/);
  const receipt=start(request);
  assert.equal(start(request).runId,receipt.runId);
  assert.throws(()=>start({...request,writeScope:{projects,accountTags}}),/REQUEST_CONFLICT/);
  const report=await done(receipt);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual(report.acceptance.unresolved,[]);
  assert.deepEqual({...report.acceptance.retention,projects:report.acceptance.retention.projects.sort()},
    {confirmed:true,restored:false,projects});
  for(const platform of projects) {
    const proof=readRecoveryProof(service,receipt.runId,{platform,accountTag:accountTags[platform]},'original');
    assert.equal(proof.state,'kept');
    assert.equal(proof.restored,false);
  }
});

test('only the original conversation can resolve a pending ordinary run with a fresh read-only keep check',async t=>{
  const {device,start,done,service,project}=fixture(t);
  const {testAccountTag}=await import(new URL('templates/project/kit/device.mjs',plugin));
  const {readRecoveryProof}=await loadDist('write-guard');
  device('ios',iosDevice,'simulator');
  const platform='ios',accountTag=testAccountTag('owner'),projects=[platform];
  const target={projects,appId:appIds.ios,iosDevice,purpose:'debug'};
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'ios'}]}");
  writeFileSync(join(project,'keep.spec.ts'),`
    import {test,openDevice} from '@dolina/testlab';
    const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}}
    })};
    for(const kind of ['initial','unknown','confirmed'])test(kind,async({lab})=>{
      const device=await openDevice({sdk,platform:'ios',app:process.env.TESTLAB_IOS_APP_ID,screenshots:false});
      const common={device,label:'items',account:async()=>'owner'};
      try{
        if(kind==='initial')await lab.withTestData({...common,capture:async()=>0,
          restore:async()=>{throw Error('must never restore unknown result')},verify:async()=>undefined},async()=>{});
        else await lab.verifyTestData({...common,disposition:'keep-current',verifyCurrent:async()=>kind==='confirmed'});
      }finally{await device.close()}
    });
  `);
  const scope={projects,accountTag};
  const first=await done(start({...target,select:{grep:'initial'},writeScope:scope}));
  const original=first.run.runId;
  assert.equal(first.run.state,'failed');
  const proof=()=>readRecoveryProof(service,original,{platform,accountTag},'original');
  assert.equal(proof().state,'pending');
  const writeScope={...scope,verifyRunId:original,disposition:'keep-current'};
  const request={...target,writeScope,select:{grep:'confirmed'}};
  assert.throws(()=>service.start({...request,requestId:randomUUID(),environment:'fixture'},undefined,'another'),
    /WRITE_KEEP_SCOPE|WRITE_RECOVERY_MISMATCH/);
  const uncertain=await done(start({...request,select:{grep:'unknown'}}));
  assert.equal(uncertain.acceptance.retention.confirmed,false);
  assert.equal(proof().state,'pending');
  assert.throws(()=>service.retry({requestId:randomUUID(),runId:uncertain.run.runId}),/WRITE_SCOPE_INVALID/);
  const verified=await done(start(request));
  assert.equal(verified.run.state,'passed',JSON.stringify(verified.errors));
  assert.deepEqual(verified.acceptance.retention,{confirmed:true,projects,restored:false});
  assert.equal(verified.acceptance.fullRegression,false);
  assert.equal(proof().state,'kept');
  assert.equal(proof().restored,false);
  assert.equal(start(request).started,false);
  assert.equal(service.report(original).run.state,'failed');
  assert.equal(service.report(original).acceptance.fullRegression,false);
});

test('a real Playwright viewport preserves a bounded helper failure through the report and review',{timeout:30000},async t=>{
  const {service,project,start,device,done}=fixture(t);
  device('android',androidDevice);
  rmSync(join(project,'node_modules'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  cpSync(new URL('templates/project/kit/',plugin),join(project,'kit'),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}],workers:1}");
  writeFileSync(join(project,'viewport.spec.ts'),`
    import {test,openDevice} from './kit/index';
    test('viewport with no receipt',async({lab})=>{
      let scrolls=0;
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}},
        interactions:{scroll:async()=>{scrolls++;throw Object.assign(Error('Android automation helper output could not be parsed'),{
          details:{dispatched:'unknown',stdout:'INSTRUMENTATION_ABORTED: '+'hidden'+'-output',stderr:'hidden'+'-error'}})}},
        capture:{snapshot:async()=>({appId:'org.example.android',viewport:{width:360,height:640},locked:scrolls>0,
          visibility:{partial:true,reasons:['scroll-hidden-below']},
          nodes:[{index:0,identifier:'panel',type:'Group'}]})}
      })};
      const d=await openDevice({sdk,platform:'android',app:'org.example.android',screenshots:false});
      try{
        await lab.step('one viewport',async()=>d.waitPage(t=>t.nodes[0].identifier==='goal',{intervalMs:30,timeoutMs:3000,
          viewport:{direction:'down',when:t=>t.nodes[0].identifier==='panel'}}));
      }finally{await d.close();}
    });
  `);
  const report=await done(start({projects:['android'],appId:appIds.android,androidDevice,assistance:true}));
  assert.equal(report.run.state,'failed');
  const {executionReview}=await loadDist('workflow');
  const result=executionReview(report,{assistance:true});
  const events=report.cases[0].attempts[0].observations.filter(o=>o.kind==='pageScroll');
  assert.equal(events.length,1);
  assert.deepEqual(events[0].helper,{dispatch:'unknown',reply:'aborted'});
  assert.deepEqual(result.items[0].diagnostic.scroll?.helper,events[0].helper);
  assert.equal(result.items[0].diagnostic.focus,'readback');
  assert.doesNotMatch(JSON.stringify([report.errors,events,result]),/hidden-output|hidden-error/);
});
