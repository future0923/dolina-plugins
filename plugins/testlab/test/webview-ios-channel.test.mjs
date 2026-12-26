import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';

const kit=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','templates/project/kit');
const request={serial:'00000000-0000000000000001',app:'org.example.app',origin:'https://example.test',path:'/news',
  viewport:{width:390,height:844},rect:{x:0,y:91,width:390,height:753}};
const error=(code,reason)=>e=>e.code===code&&(!reason||e.reason===reason)&&!e.message.includes('private');

// A real worker, with only the optional usbmux adapter replaced. No phone or
// project dependencies are needed to exercise WebKit's nested message IDs.
async function fixture(t,mode='ok'){
  const dir=await mkdtemp(join(tmpdir(),'tl-wir-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(join(kit,'webview-ios.mjs'),join(dir,'webview-ios.mjs'));
  const dep=join(dir,'node_modules','appium-ios-remotexpc');
  await mkdir(dep,{recursive:true});
  await writeFile(join(dep,'package.json'),JSON.stringify({type:'module',exports:'./index.js'}));
  if(mode!=='missing')await writeFile(join(dep,'index.js'),`
    import {PassThrough} from 'node:stream';
    import {appendFileSync} from 'node:fs';
    import {runInNewContext} from 'node:vm';
    const mode=${JSON.stringify(mode)},log=s=>appendFileSync(${JSON.stringify(join(dir,'events'))},s+'\\n');
    export const Services={startWebInspectorService:${mock.toString()}};
  `);
  if(mode==='explore'){
    await mkdir(join(dep,'build','src'),{recursive:true});
    await copyFile(join(dep,'index.js'),join(dep,'build','src','index.js'));
    await writeFile(join(dep,'index.js'),'throw Error("unexpected module path");');
  }
  const mod=await import(pathToFileURL(join(dir,'webview-ios.mjs')));
  return {run:mod.withIOSPage,projectDir:dir,events:()=>readFile(join(dir,'events'),'utf8')};
}

async function mock(serial,options){
  if(serial!=='00000000-0000000000000001'||options.transport!=='usbmux')throw Error('private');
  const stream=new PassThrough({objectMode:true});
  const emit=(event,args)=>stream.write({__selector:'_rpc_'+event+':',__argument:args});
  const app={WIRApplicationIdentifierKey:'PID:7',WIRApplicationBundleIdentifierKey:'org.example.app',WIRIsApplicationActiveKey:2};
  if(mode==='background')app.WIRIsApplicationActiveKey=0;
  const safari={WIRApplicationIdentifierKey:'PID:9',WIRApplicationBundleIdentifierKey:'com.apple.mobilesafari',WIRIsApplicationActiveKey:2};
  const apps=()=>emit('reportConnectedApplicationList',{WIRApplicationDictionaryKey:mode==='other'?{9:safari}:{7:app,9:safari}});
  const page={WIRPageIdentifierKey:3,WIRTypeKey:'WIRTypeWebPage',WIRURLKey:'https://example.test/news?private=1'};
  const context={performance:{timeOrigin:100},document:{visibilityState:mode==='hidden'?'hidden':'visible'},location:new URL(page.WIRURLKey),
    screen:{width:390,height:844},visualViewport:{width:390,height:mode==='size'?750:753,scale:1}};
  context.window=context.top=context;
  if(mode==='origin')page.WIRURLKey='https://example.test.evil/news';
  if(mode==='malformed')page.WIRPageIdentifierKey='wrong';
  if(mode==='path')page.WIRURLKey='https://example.test/news2';
  if(mode==='busy')page.WIRConnectionIdentifierKey='foreign';
  const data=(sender,msg)=>emit('applicationSentData',{WIRApplicationIdentifierKey:'PID:7',WIRPageIdentifierKey:3,
    WIRDestinationKey:sender,WIRMessageDataKey:Buffer.from(JSON.stringify(msg))});
  return {
    connect:async()=>{if(mode==='timeout')await new Promise(r=>setTimeout(r,5000));if(mode==='closed')stream.end();else apps();},
    listenMessage:()=>stream,getConnectionId:()=>'ours',getConnectedApplications:apps,
    sendMessage:async name=>{if(name==='_rpc_reportIdentifier:')apps();else log(name);},
    forwardGetListing:async id=>{
      if(id!=='PID:7')throw Error('private');
      emit('applicationSentListing',{WIRApplicationIdentifierKey:id,WIRListingKey:
        mode==='multiple'?{3:page,4:{...page,WIRPageIdentifierKey:4}}:{3:page}});
    },
    forwardSocketSetup:async(sender,id,pid,pause)=>{
      if(id!=='PID:7'||pid!==3||pause!==false)throw Error('private');
      log('attached');
      page.WIRConnectionIdentifierKey='ours';
      data(sender,{method:'Target.targetCreated',params:{targetInfo:{targetId:'page-3',type:'page'}}});
    },
    forwardSocketData:async(sender,id,pid,msg)=>{
      if(id!=='PID:7'||pid!==3||msg.method!=='Target.sendMessageToTarget'||msg.params.targetId!=='page-3')throw Error('private');
      const command=JSON.parse(msg.params.message);
      data(sender,{id:msg.id,result:{}});
      let result={};
      if(command.method==='Runtime.evaluate'){
        if(command.params.returnByValue!==true)throw Error('private');
        const value=runInNewContext(command.params.expression,context);
        if(value===42)log('used');
        result={result:{value}};
      }
      data(sender,{method:'Target.dispatchMessageFromTarget',params:{targetId:'page-3',message:JSON.stringify({id:command.id,result})}});
      if(result.result?.value===42&&mode==='changed')page.WIRURLKey+='2';
      if(result.result?.value===42&&mode==='epoch')context.performance.timeOrigin++;
      if(result.result?.value===42&&mode==='reload')data(sender,{method:'Target.targetDestroyed',params:{targetId:'page-3'}});
    },
    close:async()=>{log('closed');stream.end();},
  };
}

test('only valid native iPhone target and bounds reach the inspector',async t=>{
  const {run}=await fixture(t);
  for(const bad of [{serial:'any'},{app:'any'},{origin:'file:///'},{path:'//wrong'},{rect:{...request.rect,y:99}}]){
    await assert.rejects(run({...request,...bad},assert.fail),error('unbound'));
  }
});
test('pairing, optional driver and cancellation failures are distinct',async t=>{
  for(const [mode,code,reason] of [['missing','unavailable','ios_adapter_missing'],['closed','unavailable','ios_inspector_unavailable'],
    ['timeout','timeout','ios_timeout']]){
    const {run}=await fixture(t,mode);
    await assert.rejects(run({...request,signal:AbortSignal.timeout(mode==='timeout'?150:3000)},assert.fail),error(code,reason));
  }
});
test('foreign app, ambiguous pages, occupied socket, hidden or wrong-sized views fail closed',async t=>{
  for(const mode of ['other','background','origin','path','multiple','busy','malformed','hidden','size']){
    const {run,events}=await fixture(t,mode);
    await assert.rejects(run(request,assert.fail),error('unbound'));
    if(!['hidden','size'].includes(mode))assert.doesNotMatch(await events(),/attached/);
  }
});
test('one leased page, value-only JS, callback result and cleanup',async t=>{
  const {run,events}=await fixture(t);
  let old;
  assert.equal(await run(request,async page=>{
    old=page;
    assert.equal(await page.recheck(),true);
    return await page.evaluate('6 * 7');
  }),42);
  assert.equal(await old.recheck(),false);
  await assert.rejects(old.evaluate('6 * 7'),error('changed'));
  assert.match(await events(),/attached\nused\n_rpc_forwardDidClose:\nclosed/);
});
test('a replaced target or changed URL invalidates the handle without replay',async t=>{
  for(const mode of ['changed','reload','epoch']){
    const {run,events}=await fixture(t,mode);
    await assert.rejects(run(request,async page=>{
      await assert.rejects(page.evaluate('6 * 7'),error('changed'));
      assert.equal(await page.recheck(),false);
      await assert.rejects(page.evaluate('6 * 7'),error('changed'));
    }),error('changed'));
    assert.equal((await events()).match(/used/g)?.length,1);
  }
});

test('exploration resolves the project adapter and abort invalidates the callback result',async t=>{
  const {run,events,projectDir}=await fixture(t,'explore');
  const controller=new AbortController();
  await assert.rejects(run({...request,projectDir,signal:controller.signal},async page=>{
    assert.equal(await page.evaluate('6 * 7'),42);
    controller.abort();
    return 42;
  }),error('timeout','ios_timeout'));
  assert.match(await events(),/attached\nused\n_rpc_forwardDidClose:\nclosed/);
});

test('a device lease reuses transport but detaches and rechecks every target',async t=>{
  const {run,events}=await fixture(t);
  const lease={};
  const config={...request,iosPageLease:lease};
  try{
    let old;
    for(let i=0;i<3;i++){
      await run(config,async page=>{
        if(old)await assert.rejects(old.evaluate('42'),error('changed'));
        old=page;
        await assert.rejects(run(config,assert.fail),error('unbound','ios_inspector_busy'));
        assert.equal(await page.evaluate('6*7'),42);
      });
    }
    assert.equal(await events(),'attached\nused\n_rpc_forwardDidClose:\n'.repeat(3));
    await assert.rejects(run({...config,path:'/wrong'},assert.fail),error('unbound','ios_page_not_listed'));
  }finally{await lease.close?.();}
  assert.equal((await events()).match(/closed/g)?.length,1);
  await assert.rejects(run(config,assert.fail),error('changed'));
});

test('a lease cannot be redirected to a different device or reused after cancellation',async t=>{
  const {run,events}=await fixture(t);
  const lease={},controller=new AbortController(),config={...request,iosPageLease:lease};
  try{
    await run(config,async()=>{});
    await assert.rejects(run({...config,serial:'00000000-0000000000000002'},assert.fail),error('changed'));
    assert.match(await events(),/closed/);
    await assert.rejects(run(config,assert.fail),error('changed'));
    const another={};
    await assert.rejects(run({...config,iosPageLease:another,signal:controller.signal},async page=>{
      assert.equal(await page.evaluate('6*7'),42);
      controller.abort();
    }),error('timeout'));
    assert.equal((await events()).match(/closed/g)?.length,2);
    await another.close();
  }finally{await lease.close?.();}
});

test('closing a device during an operation revokes its existing handle',async t=>{
  const {run,events}=await fixture(t);
  const lease={};
  await assert.rejects(run({...request,iosPageLease:lease},async page=>{
    await lease.close();
    assert.equal(await page.recheck(),false);
    await assert.rejects(page.evaluate('42'),error('changed'));
  }),error('changed'));
  assert.equal(await events(),'attached\n_rpc_forwardDidClose:\nclosed\n');
});
