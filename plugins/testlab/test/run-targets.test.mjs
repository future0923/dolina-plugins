import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {appCheck,probeInstallation,trackApp} from '../packages/plugin/dist/readiness.mjs';
import {lockDevice} from '../packages/plugin/dist/device-lock.mjs';
import {iosDriver,verifyIOSSnapshot} from '../packages/plugin/dist/ios-driver.mjs';
import {clearTargetEnv,preflightTargets,targetReport,retryScope} from '../packages/plugin/dist/run-targets.mjs';
import {history} from '../packages/plugin/dist/workspace.mjs';
import {catalog} from '../packages/plugin/dist/catalog.mjs';
import {version} from '../packages/plugin/dist/agent-device.mjs';
import {stageDeviceStub} from './device-stub.mjs';

const androidDevice='test-android';
const iosDevice='00000000-1234567890ABCDEF';
const appIds={android:'org.example.android',ios:'org.example.ios'};
function fixture(t) {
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
    fs.writeFileSync(env.TESTLAB_RUN_ID,JSON.stringify({selected,socket,serial:process.argv.includes('--workers=1')}));
    lines({kind:'device.target',platform:'ios',revisionVerified:true,device:'injected'});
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
  const start=options=>service.start({requestId:randomUUID(),environment:'fixture',...options},undefined,'original');
  const done=async({runId})=>{
    await service.status({runId,waitFor:'completion',waitMs:6000});
    return service.report(runId);
  };
  const payload=({runId})=>JSON.parse(readFileSync(join(project,runId),'utf8'));
  return {service,project,start,done,payload,device,snapshots};
}

test('source tasks resolve the registered AVD and reject an inherited phone before installation',async t=>{
  const {service,device}=fixture(t);
  const serial='emulator-5700';
  device('android','sample_avd','emulator',serial);
  device('android','phone');
  const key='TESTLAB_ANDROID_SERIAL';
  const env={[key]:serial,TESTLAB_ANDROID_AVD:'inherited'};
  clearTargetEnv(env,{[key]:serial});
  assert.equal(env.TESTLAB_ANDROID_AVD,undefined);
  const bindings=[{platform:'android',key,apps:new Map()}];
  const check=()=>preflightTargets(service,{bindings,env,plan:{},record:()=>{}});
  assert.equal((await check()).android,undefined);
  assert.equal(env.TESTLAB_ANDROID_AVD,'sample_avd');
  env[key]='phone';
  await assert.rejects(check,/源码运行不支持直接安装到真机/);
});

test('dual run binds both registered devices and app versions; retry retains targets, purpose and checks but no write grant', async t=>{
  const {service,project,start,done,payload,device,snapshots}=fixture(t);
  device('ios',iosDevice);
  device('android',androidDevice);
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
  assert.equal(run.targets.ios.build,'42');
  assert.equal(run.targets.android.build,'43');
  assert.equal(run.targets.android.requestedRevision,'release-test');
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
  assert.equal(second.run.targets.android.requestedRevision,'release-test');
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

test('iOS probe reuses its isolated host and matching driver, cleans up sessions and redacts SDK errors',async()=>{
  let closed=0,fail=false,foreground=appIds.ios;
  const observed=[];
  const runtime={host:{env:{}},stateDir:'/fixture'};
  const sdk={createAgentDeviceClient({stateDir},{host}){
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
  assert.equal(await verify(),undefined);
  assert.equal(observed[0].relaunch,false);
  assert.equal(observed[0].udid,iosDevice);
  assert.equal(observed[0].app,appIds.ios);
  assert.ok(observed.every(options=>options.iosXctestrunFile==='/fixture/driver'&&options.noRecord===true));
  fail=true;
  await assert.rejects(verify(),err=>err.message.includes('IOS_DRIVER_SIGNING')&&!err.message.includes('PRIVATE_IDENTIFIER'));
  fail=false;
  foreground='other.app';
  await assert.rejects(verify(),/IOS_SNAPSHOT_FAILED/);
  assert.equal(closed,3);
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

test('only a host gesture reuses catalog devices through the normal tool protocol, independent of conversation metadata',async t=>{
  const {serveClient}=await import('../packages/plugin/dist/protocol.mjs');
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
  const implicit=await run({purpose:'regression'},chat);
  assert.equal((await done(implicit)).run.outcome,'blocked');
  for(const meta of [chat,{}]) {
    const formal=await run({}, {...meta,'dolina/userGesture':true});
    assert.equal((await done(formal)).run.purpose,'regression');
    assert.equal(payload(formal).selected.ANDROID_SERIAL,androidDevice);
    assert.equal(payload(formal).socket,false);
  }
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
  const failed=await done(start({...request,writeScope:{...writeScope,verifyRunId:next.run.runId}}));
  assert.ok(failed.errors.join().includes('recoverRunId='+next.run.runId));
  writeFileSync(join(project,'recover'),'');
  const recovery={...request,writeScope:{...writeScope,recoverRunId:next.run.runId}};
  assert.equal((await done(start(recovery))).run.state,'passed');
  assert.match((await done(start(recovery))).errors.join(),/WRITE_RECOVERY_MISMATCH/);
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
  assert.deepEqual(report.run.targets,{ios:{device:iosDevice,state:'ready',revisionVerified:false}});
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
  writeFileSync(config,readFileSync(new URL('../packages/plugin/templates/project/playwright.config.ts',import.meta.url)));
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

for(const includeApi of [false,true])test('real Playwright processes overlap guarded platforms with api='+includeApi+' and produce one report', {timeout:30000},async t=>{
  const {service,project,start,done,device}=fixture(t);
  const {accountFile}=await import('../packages/plugin/dist/http.mjs');
  const {testAccountTag}=await import('../packages/plugin/templates/project/kit/device.mjs');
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
      const barrier=async()=>{
        writeFileSync(platform+'.ready','');
        const peers=${JSON.stringify(projects)};
        for(let i=0;i<100;i++){
          if(peers.every(p=>existsSync(p+'.ready')))return;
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
        });
        await lab.check({label:'clean',expected:0,actual:value});
      } finally {await device.close();}
    });
  `);
  const request={requestId:'parallel',projects,appIds,iosDevice,androidDevice,...(includeApi&&{independentDevices:true}),
    ...(includeApi&&{apiAccount:'gamma'}),requiredChecks:['clean'],writeScope:{projects:mobile,accountPool:['alpha','beta']}};
  const receipt=start(request);
  assert.equal(start(request).runId,receipt.runId);
  assert.throws(()=>start({...request,writeScope:{projects,accountPool:['alpha']}}),/REQUEST_CONFLICT/);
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
