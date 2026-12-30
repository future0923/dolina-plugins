import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join,resolve} from 'node:path';
import {duplexPair} from 'node:stream';
import {mkdtempSync,rmSync,appendFileSync,realpathSync} from 'node:fs';
import {stageDeviceStub} from './device-stub.mjs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=file=>import(pathToFileURL(join(dist,file+'.mjs')));
const {Runs}=await load('runs');
const {serveClient}=await load('protocol');

function fixture(t){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'testlab-web-report-'));
  const service=new Runs(root,join(root,'data'));
  const [client,server]=duplexPair();
  serveClient(server,service);
  t.after(()=>{
    client.destroy();server.destroy();service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const runId='mixed';
  const now=new Date().toISOString();
  service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,'fixture',
    JSON.stringify({projects:['android','ios'],environment:'test'}),'failed',process.pid,now,now);
  let id=0;
  async function rpc(method,params) {
    const result=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await result)[0]).result;
  }
  return {
    root,service,rpc,
    attempt(project,attempt,error) {
      const base={caseId:'c-'+project,project,attempt};
      service.append(runId,{...base,kind:'case.begin',title:'example'});
      service.append(runId,{...base,kind:'case.end',result:error?'failed':'passed',
        outcome:error?'unexpected':'expected',error});
    },
    async report(brief=false,card=false) {
      if(!id)await rpc('initialize',{});
      const result=await rpc('tools/call',{name:'run_report',arguments:{runId,brief,card},_meta:{'dolina/managedRead':card}});
      assert.equal(result.isError,undefined,result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
  };
}

const error='Error: WAIT_TIMEOUT · 读取设备页面超时 · 原生快照含 WebView，网页内容需另行核实';
test('MCP reports only suggest a live recheck for the affected mobile project and latest attempt',async t=>{
  const {attempt,report}=fixture(t);
  attempt('android',0,error+'\nsecret-argument');
  attempt('ios',0,'WebView unrelated timeout');
  const full=await report();
  assert.deepEqual(Object.keys(full.webView),['android']);
  assert.equal(full.webView.android.state,'unknown');
  assert.match(full.webView.android.next,/探|快照/);
  assert.match(full.webView.android.next,/PAC.*network_status/);
  assert.match(full.webView.android.next,/不会清除手机代理/);
  assert.doesNotMatch(JSON.stringify(full.webView),/secret-argument/);
  assert.deepEqual((await report(true)).webView,full.webView);
  assert.equal((await report(false,true)).webView,undefined);
  assert.equal(full.run.state,'failed');
  attempt('android',1);
  assert.equal((await report()).webView,undefined);
});

test('unchanged native scene prioritizes checking the action and its ownership before web inspection',async t=>{
  const {attempt,report}=fixture(t);
  attempt('android',0,error+' · 已完成 4 次观察，命中 0 次，上次条件未满足 · 点击前后原生画面一致');
  const hint=(await report(true)).webView.android;
  assert.equal(hint.state,'unknown');
  assert.match(hint.next,/点击.*回读.*inspectWebView/);
  assert.doesNotMatch(hint.next,/PAC/);
});

test('a still visible tapped label takes precedence over incidental WebView clues',async t=>{
  const {attempt,report}=fixture(t);
  attempt('android',0,error+' · 点击前后原生画面有变化 · 原位置仍可见同名同类控件');
  const hint=(await report()).webView.android;
  assert.match(hint.next,/原位置.*回读.*inspectWebView/);
  assert.doesNotMatch(hint.next,/PAC|画面一致/);
});

test('MCP does not claim to inspect a historical or unrelated target',async t=>{
  const {attempt,report}=fixture(t);
  attempt('api',0,error);
  attempt('android',0,'WAIT_TIMEOUT · 页面上有 WebView');
  assert.equal((await report(true)).webView,undefined);
  attempt('ios',0,error);
  assert.equal((await report()).webView.ios.reason,'historical');
});

const {exploreWebView}=await load('webview');
const {describeSnapshot,exploring,manage}=await load('explore');
const target={platform:'android',app:'org.example.qa',serial:'device1'};
const snapshot=describeSnapshot({nodes:[{type:'android.webkit.WebView',index:1,ref:'w1'}]});
test('exploration skips native pages and waits for valid context before considering setup',async()=>{
  let calls=0;
  const options={probe:async()=>{calls++;return {state:'unknown',reason:'timeout'}}};
  assert.equal(await exploreWebView(target,describeSnapshot({nodes:[]}),options),undefined);
  for(const frame of [
    {...snapshot,permission:{kind:'unknown'}},
    {...snapshot,observation:{webViews:1,state:'loading'}},
    {...snapshot,observation:{webViews:1,state:'incomplete'}},
  ])assert.equal((await exploreWebView(target,frame,options)).reason,'page-not-ready');
  assert.equal(calls,0);
  const timeout=await exploreWebView(target,snapshot,options);
  assert.equal(timeout.state,'unknown');
  assert.doesNotMatch(timeout.next,/setWebContentsDebuggingEnabled/);
});

test('same exploration rechecks instead of treating a missing listener as a disabled setting',async()=>{
  const states=[
    {state:'not-detected',reason:'no-target-listener',webViewMajor:97,debuggable:true},
    {state:'detected',reason:'target-listener'},
    {state:'unknown',reason:'ambiguous'},
  ];
  const options={probe:async ({serial,app})=>{
    assert.equal(serial,target.serial);
    assert.equal(app,target.app);
    return states.shift();
  }};
  const missing=await exploreWebView(target,snapshot,options);
  assert.match(missing.next,/早于 113/);
  assert.match(missing.next,/仅在测试构建/);
  assert.match(missing.next,/不能认定/);
  const present=await exploreWebView(target,snapshot,options);
  assert.match(present.next,/唯一目标/);
  assert.doesNotMatch(present.next,/setWebContentsDebuggingEnabled/);
  const many=await exploreWebView(target,snapshot,options);
  assert.match(many.next,/多个候选/);
  assert.doesNotMatch(many.next,/setWebContentsDebuggingEnabled/);
});

test('iOS advice separates host, phone setting, simulator and instance capability without claiming a probe',async()=>{
  const probe=async()=>assert.fail('must not call adb');
  for(const host of ['win32','linux','darwin']){
    const phone=await exploreWebView({platform:'ios',kind:'device'},snapshot,{probe,host});
    assert.equal(phone.state,'unknown');
    if(host==='darwin'){
      assert.match(phone.next,/网页检查器/);
      assert.match(phone.next,/isInspectable/);
    }else assert.match(phone.next,/Mac/);
  }
  const sim=await exploreWebView({platform:'ios',kind:'simulator'},snapshot,{probe,host:'darwin'});
  assert.doesNotMatch(sim.next,/手机开关/);
});

async function exploration(t,platform='ios',preview=false){
  const {root,service,rpc}=fixture(t);
  const device={id:'00000000-1234567890ABCDEF',platform,kind:'device',state:'device',name:'QA'};
  service.inventory=async()=>({devices:[device],issues:[]});
  service.probeInstallation=async()=>({state:'installed'});
  service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,?)').run(platform+':'+device.id,JSON.stringify(device),0);
  const entry=stageDeviceStub(join(root,'data'));
  appendFileSync(entry,`
    import {writeFile} from 'node:fs/promises';
    export const state={shots:0,reads:0,tree:{bundleId:'org.example.demo',viewport:{width:100,height:100},
      nodes:[{index:1,ref:'w1',type:'XCUIElementTypeWebView',rect:{x:0,y:0,width:100,height:100}}]}};
    export function createAgentDeviceClient(){
      return {apps:{open:async()=>{}},sessions:{close:async()=>{}},capture:{
        snapshot:async()=>{state.reads++;await state.beforeRead?.();return state.tree;},
        screenshot:async({path})=>{
          if(!state.allow)throw Error('SENSITIVE_SCREEN · disabled');
          state.shots++;
          await writeFile(path,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC','base64'));
        }
      }};
    }
  `);
  await rpc('initialize',{});
  const call=async(name,args,owner='original')=>{
    const r=await rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':owner}});
    if(r.isError)throw Error(r.content[0].text);
    if(args.action==='sampleWebView')assert.equal(r.content.length,1);
    return JSON.parse(r.content[0].text);
  };
  const {state}=await import(pathToFileURL(entry));
  state.allow=preview;
  if(platform==='android'){
    state.tree.nodes[0].type='android.widget.Button';
    state.wakes=0;
    service.ensureAndroidScreen=async()=>{state.wakes++;};
    service.androidState={androidForeground:async()=>true,androidNetwork:async()=>undefined};
  }
  const start=await call('explore_start',{platform,device:device.id,app:'org.example.demo'});
  return {start,call,rpc,state,service,session:exploring(service,platform,device.id)};
}

test('explore receipts reserve the captured aspect ratio without embedding the frame',async t=>{
  const {start,call}=await exploration(t,'ios',true);
  try{
    assert.deepEqual(start.screenSize,[1,1]);
    assert.equal(start.image,undefined);
  }finally{await call('explore_control',{sessionId:start.sessionId,action:'end'});}
});

test('exploration supplies live advice only for a current WebView, rechecking uses the same lease',async t=>{
  const {start,call,state}=await exploration(t);
  const {sessionId,snapshotId}=start;
  try{
    assert.equal(start.screenSize,null);
    assert.equal(start.webView.reason,'inspector-unverified');
    const args={action:'snapshot',sessionId,snapshotId};
    await assert.rejects(call('explore_act',args,'another'),/其他对话/);
    state.tree.nodes[0].type='Button';
    const again=await call('explore_act',args);
    assert.equal(again.sessionId,sessionId);
    assert.notEqual(again.snapshotId,snapshotId);
    assert.equal(again.webView,undefined);
  }finally{await call('explore_control',{sessionId,action:'end'});}
  assert.equal((await call('explore_status',{sessionId})).webView,undefined);
});

test('MCP samples only the current leased scene without extending it, replaying actions or returning screenshots',async t=>{
  const {start,call,rpc,state,session,service}=await exploration(t);
  const {sessionId,snapshotId}=start;
  const args={sessionId,action:'sampleWebView',snapshotId};
  try{
    const tool=(await rpc('tools/list',{})).tools.find(item=>item.name==='explore_act');
    assert.ok(tool.inputSchema.properties.action.enum.includes(args.action));
    const {expires}=session;
    session.image='old-preview';
    await assert.rejects(call('explore_act',args,'another'),/其他对话/);
    assert.equal((await call('explore_act',{...args,snapshotId:'old'})).outcome,'stale');
    assert.equal((await call('explore_act',{sessionId,action:args.action})).outcome,'stale');
    assert.equal(state.reads,1);
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    state.beforeRead=async()=>{entered.resolve();await resume.promise;};
    state.allow=true;
    const pending=call('explore_act',args);
    try{
      await Promise.race([entered.promise,pending.then(()=>assert.fail('sampling skipped'))]);
      await assert.rejects(manage(service,{sessionId,action:'back',snapshotId},'original'),/正在执行/);
    }finally{resume.resolve();}
    const {webViewSample:sample,...metadata}=await pending;
    assert.deepEqual(metadata,{sessionId,purpose:'explore'});
    assert.deepEqual(sample,{status:'repeated-white',samples:2,whiteSamples:2,spanMs:sample.spanMs});
    assert.ok(sample.spanMs>=500);
    assert.equal(state.shots,2);
    assert.equal((await call('explore_act',args)).outcome,'stale');
    assert.equal(state.shots,2);
    const trace=await call('explore_status',{sessionId});
    assert.equal(trace.expires,expires);
    assert.deepEqual(trace.actions,[]);
    assert.equal(trace.webViewSample,undefined);
  }finally{await call('explore_control',{sessionId,action:'end'});}
});

test('sampling rejects navigation and app switches even when the visible layout is identical',async t=>{
  const {start,call,state}=await exploration(t);
  const {sessionId}=start;
  const sample=async ({snapshotId})=>call('explore_act',{sessionId,action:'sampleWebView',snapshotId});
  const refresh=()=>call('explore_act',{sessionId,action:'snapshot'});
  try{
    state.tree.nodes[0].identifier='new-page';
    assert.equal((await sample(start)).webViewSample.status,'unbound');
    const next=await refresh();
    state.tree.bundleId='another.app';
    assert.equal((await sample(next)).webViewSample.status,'unbound');
    const wrongApp=await refresh();
    state.tree.bundleId='org.example.demo';
    state.allow=true;
    assert.equal((await sample(wrongApp)).webViewSample.status,'unbound');
    assert.equal(state.shots,0);
  }finally{await call('explore_control',{sessionId,action:'end'});}
});

test('Android diagnostics never wake the phone or recapture a native page',async t=>{
  const {start,call,state}=await exploration(t,'android');
  const {sessionId,snapshotId}=start;
  const args={sessionId,snapshotId,action:'sampleWebView'};
  try{
    assert.equal(state.wakes,1);
    assert.equal((await call('explore_act',args)).webViewSample.status,'unbound');
    assert.equal((await call('explore_act',args)).outcome,'stale');
    assert.equal(state.wakes,1);
    assert.equal(state.reads,1);
  }finally{await call('explore_control',{sessionId,action:'end'});}
});

test('sampling respects remaining lease time and aborts when the lease expires during a read',async t=>{
  const {start,call,state,session}=await exploration(t);
  const {sessionId,snapshotId}=start;
  const args={sessionId,snapshotId,action:'sampleWebView'};
  const sample=session.driver.sampleWebView;
  session.expires=Date.now()+5000;
  let budget;
  session.driver.sampleWebView=opts=>{budget=opts.timeoutMs;return sample(opts);};
  state.beforeRead=()=>{session.expires=Date.now()-1;};
  state.allow=true;
  try{
    await assert.rejects(call('explore_act',args),/到期/);
    assert.ok(budget>0&&budget<=5000);
    assert.equal(state.shots,0);
    await assert.rejects(call('explore_act',args),/已结束/);
  }finally{if(session.state==='active')await call('explore_control',{sessionId,action:'end'});}
});

test('MCP inspectWebView consumes just one snapshot and cannot inject a write',async t=>{
  const {start,call,rpc,state,session}=await exploration(t);
  const {sessionId,snapshotId}=start;
  const web={origin:'https://fixture.test',path:'/checkout',locator:{strategy:'id',value:'submit'}};
  const args={sessionId,snapshotId,action:'inspectWebView',web};
  try{
    const tool=(await rpc('tools/list',{})).tools.find(item=>item.name==='explore_act');
    assert.equal(tool.inputSchema.properties.web.additionalProperties,false);
    await assert.rejects(call('explore_act',args,'another'),/其他对话/);
    const {expires}=session;
    let reads=0;
    session.driver.hybrid=async options=>{
      reads++;
      assert.equal(options.action,'inspect');
      assert.deepEqual(options.web,web);
      assert.equal(options.samePage(state.tree),true);
      assert.equal(options.text,undefined);
      assert.equal(options.includeNetwork,false);
      assert.equal(options.observeMs,0);
      assert.ok(options.timeoutMs<=30000);
      return {channel:'web',status:'ready'};
    };
    const result=await call('explore_act',args);
    assert.deepEqual(result.webViewTarget,{channel:'web',status:'ready'});
    assert.equal((await call('explore_act',args)).outcome,'stale');
    assert.equal(session.expires,expires);
    assert.equal(reads,1);
    assert.equal(session.actions.length,0);
  }finally{await call('explore_control',{sessionId,action:'end'});}
});

test('a missing adapter and an unavailable inspector suggest different next checks',async()=>{
  const {inspectionAdvice}=await load('webview');
  assert.match(inspectionAdvice({reason:'ios_adapter_missing'}),/appium-ios-remotexpc/);
  assert.match(inspectionAdvice({reason:'ios_inspector_unavailable'}),/Safari/);
  assert.match(inspectionAdvice({reason:'ios_page_not_listed'}),/isInspectable/);
  assert.equal(inspectionAdvice({status:'ready'}),undefined);
});

test('network diagnostics only observe an explicitly requested bounded window in the current lease',async t=>{
  const {start,call,session,state}=await exploration(t,'android');
  const {sessionId}=start;
  state.tree.nodes[0].type='android.webkit.WebView';
  const {snapshotId}=await call('explore_act',{sessionId,action:'snapshot'});
  const web={origin:'https://fixture.test',path:'/checkout',locator:{strategy:'id',value:'submit'}};
  const args={sessionId,snapshotId,action:'inspectWebView',web,includeNetwork:true,observeMs:200};
  try{
    session.driver.hybrid=async options=>{
      assert.equal(options.includeNetwork,true);
      assert.equal(options.observeMs,200);
      assert.equal(options.action,'inspect');
      return {channel:'web',status:'ready',networkState:'observed',
        network:{requests:2,documentFailures:0,resourceFailures:1,httpFailures:1,transportFailures:0}};
    };
    await assert.rejects(call('explore_act',args,'another'),/其他对话/);
    const result=await call('explore_act',args);
    assert.equal(result.webViewTarget.network.resourceFailures,1);
    assert.match(result.next,/影响当前目标/);
    assert.equal((await call('explore_act',args)).outcome,'stale');
    assert.equal(session.actions.length,0);
  }finally{await call('explore_control',{sessionId,action:'end'});}
});
