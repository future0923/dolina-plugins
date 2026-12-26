// Optional, lease-bound Web Inspector transport. Keep Appium's device logs and
// asynchronous lockdown sockets in a disposable worker, even during cancellation.
import {Worker,workerData,parentPort} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';

const failure=(code,reason)=>Object.assign(Error('WEBVIEW_IOS · '+reason),{code,reason});
const changed=()=>failure('changed','ios_page_changed');
const unavailable=()=>failure('unavailable','ios_inspector_unavailable');
const timeout=()=>failure('timeout','ios_timeout');
function requireBound(ok,reason='ios_target_invalid'){
  if(!ok)throw failure('unbound',reason);
}

function validate({serial,app,origin,path,viewport,rect,projectDir}){
  const {width:w,height:h}=viewport??{},{x,y,width,height}=rect??{};
  const url=typeof origin==='string'&&typeof path==='string'&&URL.parse(origin+path);
  requireBound(typeof serial==='string'&&/^(?:[a-f0-9]{8}-[a-f0-9]{16}|[a-f0-9]{40})$/i.test(serial)&&
    typeof app==='string'&&/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(app)&&
    url&&['http:','https:'].includes(url.protocol)&&url.origin===origin&&url.pathname===path&&/^\/(?!\/)/.test(path)&&
    [x,y,width,height,w,h].every(Number.isFinite)&&x>=0&&y>=0&&width>0&&height>0&&x+width<=w&&y+height<=h&&
    (projectDir===undefined||typeof projectDir==='string'&&isAbsolute(projectDir)));
}

async function transport({serial,projectDir}){
  let service;
  try{
    // The optional ESM driver exports only an "import" entry. Exploration
    // loads the same pinned driver as a copied project's kit (6.2.13).
    const specifier=projectDir?pathToFileURL(join(projectDir,'node_modules','appium-ios-remotexpc','build','src','index.js')).href:
      'appium-ios-remotexpc';
    const {Services}=await import(specifier).catch(()=>{throw failure('unavailable','ios_adapter_missing');});
    service=await Services.startWebInspectorService(serial,{transport:'usbmux'});
    await service.connect();
    parentPort.postMessage({connection:service.getConnectionId()});
    parentPort.on('message',async({method,args})=>{
      try{
        if(method==='detach'){
          await service.sendMessage('_rpc_forwardDidClose:',args);
          parentPort.postMessage({detached:true});
        }else if(method==='close'){
          if(args)await service.sendMessage('_rpc_forwardDidClose:',args).catch(()=>{});
          await service.close();
          parentPort.postMessage({closed:true});
        }else await service[method](...args);
      }catch{parentPort.postMessage({failed:true});}
    });
    for await(const frame of service.listenMessage())parentPort.postMessage({frame});
  }catch(e){
    if(e.reason==='ios_adapter_missing')return parentPort.postMessage({missing:true});
  }
  parentPort.postMessage({failed:true});
}
if(workerData?.kind==='testlab-ios-webinspector')await transport(workerData);

// Some phones delay the next lockdown handshake for ten seconds after
// disconnect. Share only the transport within one openDevice lease. Every
// action still acquires a new sender, app listing, target and document epoch.
const leases=new WeakMap();
function openTransport({serial,projectDir,app,iosPageLease:lease}){
  if(lease&&leases.has(lease)){
    const shared=leases.get(lease);
    if(shared.closed)throw changed();
    requireBound(!shared.active,'ios_inspector_busy');
    if(shared.socket&&!shared.socket.failed)return shared.socket;
  }
  const owner=lease&&leases.get(lease)||{serial,projectDir,app};
  if(lease&&!leases.has(lease)){
    owner.close=lease.close=async()=>{
      owner.closed=true;
      await owner.socket?.close();
    };
    leases.set(lease,owner);
  }
  const worker=new Worker(new URL(import.meta.url),{workerData:{kind:'testlab-ios-webinspector',serial,projectDir},
    env:{...process.env,APPIUM_IOS_REMOTEXPC_LOG_LEVEL:'silent'},execArgv:[],stdout:true,stderr:true});
  worker.stdout.resume();worker.stderr.resume();
  const closed=Promise.withResolvers();
  const socket=owner.socket={worker,owner,close};
  function fail(e){
    socket.failed=true;
    socket.fail?.(e);
    socket.detach?.resolve(false);
    if(!owner.active&&!socket.closing)void close();
  }
  worker.on('error',()=>fail(unavailable()));
  worker.on('exit',()=>{closed.resolve();fail(unavailable());});
  worker.on('message',({frame,failed,missing,connection,closed:done,detached})=>{
    if(done)return closed.resolve();
    if(detached)return socket.detach?.resolve(true);
    if(failed)return fail(unavailable());
    if(missing)return fail(failure('unavailable','ios_adapter_missing'));
    if(connection){socket.connection=connection;return;}
    socket.receive?.(frame);
  });
  function close(){
    if(socket.closing)return socket.closing;
    const timer=setTimeout(closed.resolve,350);
    socket.closing=closed.promise.finally(()=>{clearTimeout(timer);return worker.terminate();});
    fail(changed());
    worker.postMessage({method:'close',args:socket.binding});
    return socket.closing;
  }
  return socket;
}

// One outstanding command. Inspect invalidations even between commands, so a
// same-URL reload cannot silently carry a handle over to the new document.
function session(config,signal){
  const {origin,path,app,rect,viewport}=config;
  const socket=openTransport(config);
  const {worker,owner}=socket;
  owner.active=true;
  const sender=randomUUID().toUpperCase();
  let appId,pageId,href,targetId,epoch,binding,invalid,waiting,sequence=0;
  function fail(e){
    invalid??=e;
    waiting?.reject(invalid);
  }
  const abort=()=>fail(timeout());
  signal.addEventListener('abort',abort,{once:true});
  socket.fail=fail;
  function selectApp(dict){
    const apps=Object.values(dict??{}).filter(a=>a.WIRApplicationBundleIdentifierKey===app);
    requireBound(apps.length,'ios_app_not_listed');
    requireBound(apps.length===1,'ios_ambiguous');
    const a=apps[0];
    requireBound([1,2,true].includes(a.WIRIsApplicationActiveKey)&&typeof a.WIRApplicationIdentifierKey==='string'&&
      !!a.WIRApplicationIdentifierKey,'ios_app_not_listed');
    return a.WIRApplicationIdentifierKey;
  }
  function selectPage(list){
    const pages=Object.values(list??{}).filter(p=>{
      if(!['WIRTypePage','WIRTypeWebPage','WIRTypeWeb'].includes(p.WIRTypeKey))return false;
      const url=URL.parse(p.WIRURLKey);
      return url&&url.origin===origin&&url.pathname===path&&!url.username&&!url.password;
    });
    requireBound(pages.length,'ios_page_not_listed');
    requireBound(pages.length===1,'ios_ambiguous');
    const p=pages[0];
    requireBound(!p.WIRConnectionIdentifierKey||p.WIRConnectionIdentifierKey===socket.connection,'ios_inspector_busy');
    requireBound(Number.isSafeInteger(p.WIRPageIdentifierKey)&&p.WIRPageIdentifierKey>0,'ios_page_not_listed');
    requireBound(Object.values(list).filter(item=>item.WIRPageIdentifierKey===p.WIRPageIdentifierKey).length===1,'ios_ambiguous');
    return p;
  }
  function dispatch({__selector:key,__argument:a}){
    const id=a.WIRApplicationIdentifierKey;
    if(key==='_rpc_reportConnectedApplicationList:'){
      const current=selectApp(a.WIRApplicationDictionaryKey);
      if(appId&&current!==appId)throw changed();
      return ['apps',current];
    }
    if(!appId)return;
    if(key==='_rpc_applicationConnected:'&&a.WIRApplicationBundleIdentifierKey===app&&id!==appId)throw changed();
    if(id!==appId)return;
    if(key==='_rpc_applicationDisconnected:')throw changed();
    if(key==='_rpc_applicationUpdated:'&&selectApp([a])!==appId)throw changed();
    if(key==='_rpc_applicationSentListing:'){
      const p=selectPage(a.WIRListingKey);
      if(pageId&&(p.WIRPageIdentifierKey!==pageId||p.WIRURLKey!==href))throw changed();
      return ['listing',p];
    }
    if(!binding||key!=='_rpc_applicationSentData:'||a.WIRDestinationKey!==sender||
       (a.WIRPageIdentifierKey!==undefined&&a.WIRPageIdentifierKey!==pageId))return;
    const msg=JSON.parse(Buffer.from(a.WIRMessageDataKey).toString('utf8'));
    if(msg.error||['Target.targetDestroyed','Target.didCommitProvisionalTarget'].includes(msg.method))throw changed();
    if(msg.method==='Target.targetCreated'){
      const info=msg.params.targetInfo;
      if(info.type!=='page')return;
      if(targetId||info.isProvisional||typeof info.targetId!=='string'||!info.targetId)throw changed();
      targetId=info.targetId;
      return ['target',targetId];
    }
    if(msg.method!=='Target.dispatchMessageFromTarget'||msg.params.targetId!==targetId)return;
    const reply=JSON.parse(msg.params.message);
    if(reply.error||['Page.frameNavigated','Page.navigatedWithinDocument','Runtime.executionContextsCleared'].includes(reply.method))throw changed();
    if(reply.id)return [reply.id,reply.result];
  }
  socket.receive=frame=>{
    if(invalid)return;
    try{
      const reply=dispatch(frame);
      if(reply&&waiting?.key===reply[0])waiting.resolve(reply[1]);
    }catch(e){fail(binding?changed():e.code==='unbound'?e:unavailable());}
  };
  async function ask(key,method,...args){
    if(signal.aborted)throw timeout();
    if(invalid)throw invalid;
    if(waiting)throw changed();
    waiting={key,...Promise.withResolvers()};
    const timer=setTimeout(()=>fail(timeout()),6000);
    try{
      if(method)worker.postMessage({method,args});
      return await waiting.promise;
    }finally{clearTimeout(timer);waiting=null;}
  }
  function command(method,params={}){
    const id=++sequence;
    return ask(id,'forwardSocketData',sender,appId,pageId,{id,method:'Target.sendMessageToTarget',
      params:{targetId,message:JSON.stringify({id,method,params})}});
  }
  async function evaluate(expression){
    // XCUITest reports points. WebKit reports CSS pixels and page scale.
    // Native placement remains the caller's responsibility. No JS tap mapping.
    const guard='globalThis===globalThis.top&&document.visibilityState==="visible"&&location.href==='+JSON.stringify(href)+
      (epoch===undefined?'':'&&performance.timeOrigin==='+epoch)+
      '&&screen.width==='+viewport.width+'&&screen.height==='+viewport.height+
      '&&Math.abs(visualViewport.width*visualViewport.scale-'+rect.width+')<1'+
      '&&Math.abs(visualViewport.height*visualViewport.scale-'+rect.height+')<1';
    const result=await command('Runtime.evaluate',{returnByValue:true,emulateUserGesture:false,
      expression:'('+guard+')?('+expression+'):undefined'});
    if(result?.wasThrown||!Object.hasOwn(result?.result??{},'value'))throw changed();
    return result.result.value;
  }
  async function init(){
    appId=await ask('apps',socket.connection?'getConnectedApplications':undefined);
    const p=await ask('listing','forwardGetListing',appId);
    pageId=p.WIRPageIdentifierKey;href=p.WIRURLKey;
    socket.binding=binding={WIRSenderKey:sender,WIRPageIdentifierKey:pageId,WIRApplicationIdentifierKey:appId};
    await ask('target','forwardSocketSetup',sender,appId,pageId,false);
    await command('Page.enable');
    try{
      epoch=await evaluate('performance.timeOrigin');
      requireBound(Number.isFinite(epoch),'ios_geometry_mismatch');
    }
    catch(e){if(e.code==='changed'&&!invalid)throw failure('unbound','ios_geometry_mismatch');throw e;}
  }
  async function recheck(){
    try{
      await ask('apps','getConnectedApplications');
      await ask('listing','forwardGetListing',appId);
      if(await evaluate('true')!==true)throw changed();
      return true;
    }catch{fail(changed());return false;}
  }
  async function close(){
    const reusable=config.iosPageLease&&!invalid&&!signal.aborted;
    fail(changed());
    signal.removeEventListener('abort',abort);
    socket.receive=socket.fail=undefined;
    try{
      if(!reusable||socket.failed)return await socket.close();
      if(binding){
        const pending=socket.detach=Promise.withResolvers();
        const timer=setTimeout(()=>pending.resolve(false),500);
        worker.postMessage({method:'detach',args:binding});
        const detached=await pending.promise.finally(()=>clearTimeout(timer));
        socket.detach=socket.binding=undefined;
        if(!detached||signal.aborted)await socket.close();
      }
    }finally{owner.active=false;}
  }
  return {init,evaluate,recheck,close};
}

export async function withIOSPage(request,use){
  validate(request??{});
  const lease=leases.get(request.iosPageLease);
  if(lease&&(lease.serial!==request.serial||lease.projectDir!==request.projectDir||lease.app!==request.app)){
    await lease.close();
    throw changed();
  }
  const signal=AbortSignal.any([AbortSignal.timeout(120000),...(request.signal?[request.signal]:[])]);
  if(signal.aborted)throw timeout();
  const page=session({...request,rect:{...request.rect},viewport:{...request.viewport}},signal);
  try{
    await page.init();
    async function verify(){
      if(!await page.recheck())throw signal.aborted?timeout():changed();
    }
    async function evaluate(expression,dispatch){
      if(typeof expression!=='string')throw changed();
      await verify();
      request.active?.();
      const value=await (dispatch?dispatch(()=>page.evaluate(expression)):page.evaluate(expression));
      await verify();
      return value;
    }
    await verify();
    const result=await use({evaluate,recheck:page.recheck});
    await verify();
    return result;
  }finally{await page.close();}
}
