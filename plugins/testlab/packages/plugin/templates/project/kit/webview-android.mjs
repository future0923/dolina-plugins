// Internal, lease-bound transport. The kit supplies fixed expressions, never
// an address or JavaScript from an MCP argument or the page being inspected.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {get} from 'node:http';
import {hash} from 'node:crypto';

const exec=promisify(execFile);
const failure=code=>Object.assign(Error('WEBVIEW_ANDROID · '+code),{code});
function requireBound(ok,code='unbound'){if(!ok)throw failure(code);}
// The service, agent-device daemon and direct WebView probes must agree.
export function androidSdkRoot(env=process.env){
  return env.ANDROID_HOME||env.ANDROID_SDK_ROOT||
    (process.platform==='win32'?join(env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'Android','Sdk'):
      process.platform==='darwin'?join(homedir(),'Library','Android','sdk'):join(homedir(),'Android','Sdk'));
}
function executable(){
  const name=process.platform==='win32'?'adb.exe':'adb';
  const path=join(androidSdkRoot(),'platform-tools',name);
  return existsSync(path)?path:name;
}

const validSerial=serial=>typeof serial==='string'&&/^(?!-)[a-zA-Z0-9_.:\[\]-]{1,255}$/.test(serial);
const validPackage=app=>typeof app==='string'&&/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(app);
const shellOptions=(timeout,maxBuffer=1024*1024)=>({windowsHide:true,timeout,maxBuffer});

// Whether the package owns the resumed activity. Undefined when adb or the
// dumpsys format cannot prove either answer.
export async function androidForeground(serial,app,run=exec){
  if(!validSerial(serial)||!validPackage(app))return;
  try{
    const {stdout}=await run(executable(),['-s',serial,'shell','dumpsys','activity','activities'],shellOptions(5000,16*1024*1024));
    const resumed=/(?:topResumedActivity|mResumedActivity|ResumedActivity)[:=]\s*ActivityRecord\{\S+ u\d+ ([\w.]+)\//.exec(stdout);
    return resumed?resumed[1]===app:undefined;
  }catch{return;}
}

// Same intent as tapping the launcher icon: an existing task returns to the
// front unchanged and only a missing process is started. The caller verifies
// the resulting foreground before attaching a driver session.
export async function androidBringToFront(serial,app,{timeoutMs=20000,signal}={},run=exec){
  if(!validSerial(serial)||!validPackage(app))return false;
  const shell=(...args)=>run(executable(),['-s',serial,'shell',...args],shellOptions(8000));
  let component;
  try{
    const {stdout}=await shell('cmd','package','resolve-activity','--brief','-a','android.intent.action.MAIN',
      '-c','android.intent.category.LAUNCHER',app);
    component=stdout.trim().split(/\r?\n/).at(-1);
    if(!/^[\w.]+\/[\w.$]+$/.test(component??'')||!component.startsWith(app+'/'))component=undefined;
  }catch{}
  try{
    if(component)await shell('am','start','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER',
      '-f','0x10200000','-n',component);
    else await shell('monkey','-p',app,'-c','android.intent.category.LAUNCHER','1');
  }catch{return false;}
  const end=performance.now()+timeoutMs;
  while(performance.now()<end){
    if(signal?.aborted)return false;
    if(await androidForeground(serial,app,run))return true;
    await new Promise(resolve=>setTimeout(resolve,400));
  }
  return false;
}

// Only the presence of a default network. Connected does not prove that the
// app's backend is reachable, so callers report offline and never online.
export async function androidNetwork(serial,run=exec){
  if(!validSerial(serial))return;
  try{
    const {stdout}=await run(executable(),['-s',serial,'shell','dumpsys','connectivity'],shellOptions(5000,16*1024*1024));
    const active=/Active default network:\s*(\S+)/.exec(stdout)?.[1];
    if(!active)return;
    return active==='none'?'offline':'connected';
  }catch{return;}
}

// A single Android package may be running under more than one profile.
// Only a unique main process is useful. Nothing from ps leaves this worker.
export async function androidProcess(serial,app,run=exec){
  if(typeof serial!=='string'||!/^(?!-)[a-zA-Z0-9_.:\[\]-]{1,255}$/.test(serial)||
    typeof app!=='string'||!/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(app))return;
  try{
    const {stdout}=await run(executable(),['-s',serial,'shell','ps','-A','-o','PID,UID,STIME,NAME'],
      {windowsHide:true,timeout:3000,maxBuffer:1024*1024});
    const [heading,...lines]=stdout.trim().split(/\r?\n/);
    if(!/^PID\s+UID\s+STIME\s+NAME$/.test(heading.trim()))throw failure('ps-format');
    const candidates=lines.map(row=>row.trim().split(/\s+/)).filter(row=>row.at(-1)===app);
    if(candidates.length!==1)return;
    const [pid,uid,...start]=candidates[0];
    start.pop();
    if(/^[1-9]\d*$/.test(pid)&&/^\d+$/.test(uid)&&start.length&&start.some(v=>/\d/.test(v)))
      return [pid,uid,...start].join(' ');
  }catch{/* Some Android ps builds lack STIME. Try a kernel start tick. */}
  // Do not use a PID alone. Bracket the stat read with matching, unique
  // package bindings. A restricted /proc or a racing process stays unknown.
  try{
    const shell=async(...args)=>(await run(executable(),['-s',serial,'shell',...args],
      {windowsHide:true,timeout:1500,maxBuffer:1024*1024})).stdout.trim();
    async function main(){
      const [heading,...rows]=(await shell('ps','-A','-o','PID,UID,NAME')).split(/\r?\n/);
      if(!/^PID\s+UID\s+NAME$/.test(heading.trim()))return;
      const matches=rows.map(row=>row.trim().split(/\s+/)).filter(parts=>parts.at(-1)===app);
      const [pid,uid]=matches[0]??[];
      if(matches.length===1&&matches[0].length===3&&/^[1-9]\d*$/.test(pid)&&/^\d+$/.test(uid))
        return {pid,uid};
    }
    const first=await main();
    if(!first)return;
    const stat=await shell('cat','/proc/'+first.pid+'/stat');
    if(!stat.startsWith(first.pid+' (')||!stat.includes(') '))return;
    const ticks=stat.slice(stat.lastIndexOf(') ')+2).split(/\s+/)[19];
    if(!/^[1-9]\d*$/.test(ticks))return;
    const last=await main();
    if(last?.pid===first.pid&&last.uid===first.uid)return [first.pid,first.uid,'ticks',ticks].join(' ');
  }catch{/* No process proof. */}
}

function valid({serial,app,origin,path,viewport,rect}) {
  const {width:w,height:h}=viewport??{}, {x,y,width,height}=rect??{};
  if(typeof serial!=='string'||!/^(?!-)[a-zA-Z0-9_.:\[\]-]{1,255}$/.test(serial)||
    typeof app!=='string'||!/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(app)||
    typeof origin!=='string'||typeof path!=='string'||!/^\/(?!\/)/.test(path)||
    ![x,y,w,h,width,height].every(Number.isFinite)||x<0||y<0||width<=0||height<=0||
    x+width>w||y+height>h)return false;
  const parsed=URL.parse(origin+path);
  return parsed&&['https:','http:'].includes(parsed.protocol)&&parsed.origin===origin&&parsed.pathname===path;
}

// Preserve the foreground window, user, process membership and socket inode
// across the read. An unrelated profile may have the same package name.
async function binding(adb,app){
  const [focus,ps,table]=await Promise.all([
    adb('shell',"dumpsys window | grep 'mCurrentFocus='"),
    adb('shell','ps','-A','-o','PID,UID,NAME'),
    adb('shell','cat','/proc/net/unix'),
  ]);
  const window=focus.trim();
  const match=/^mCurrentFocus=Window\{\S+\s+u(\d+)\s+([^\s/]+)\/[^}\r\n]+\}$/.exec(window);
  requireBound(match?.[2]===app);
  const [heading,...rows]=ps.trim().split(/\r?\n/);
  requireBound(/^PID\s+UID\s+NAME$/.test(heading.trim()));
  const processes=[];
  for(const row of rows){
    const proc=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row.trimEnd());
    requireBound(proc);
    const [,pid,uid,name]=proc;
    if(Math.floor(Number(uid)/100000)!==Number(match[1])||!(name===app||name.startsWith(app+':')))continue;
    requireBound(!processes.some(p=>p.pid===pid||p.uid!==uid));
    processes.push({pid,uid,name});
  }
  requireBound(processes.length);
  const [header,...lines]=table.trim().split(/\r?\n/);
  requireBound(/^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path$/.test(header),'unavailable');
  const listeners=[];
  for(const line of lines){
    const fields=line.trim().split(/\s+/);
    requireBound(fields.length>=7&&fields[0].endsWith(':')&&/^\d+$/.test(fields[6]),'unavailable');
    const [,,,flags,type,state,inode,path]=fields;
    if(fields.length!==8||flags!=='00010000'||type!=='0001'||state!=='01')continue;
    const pid=/^@webview_devtools_remote_(\d+)$/.exec(path)?.[1];
    if(pid&&processes.some(p=>p.pid===pid))listeners.push({pid,inode});
  }
  requireBound(listeners.length,'unavailable');
  requireBound(listeners.length===1);
  const order=(a,b)=>Number(a.pid)-Number(b.pid);
  return {window,processes:processes.sort(order),listener:listeners[0]};
}

function matches(page,{origin,path,viewport,rect}) {
  if(page?.type!=='page'||typeof page.url!=='string')return false;
  const url=URL.parse(page.url);
  if(!url||url.origin!==origin||url.pathname!==path||url.username||url.password)return false;
  let info;
  try{info=JSON.parse(page.description);}catch{throw failure('unbound');}
  if(info?.visible===false||info?.attached===false)return false;
  requireBound(info?.visible===true&&info.attached===true&&!info.empty);
  const {screenX:x,screenY:y,width,height}=info;
  requireBound([x,y,width,height].every(Number.isFinite));
  const exact=x===rect.x&&y===rect.y&&width===rect.width&&height===rect.height;
  // Android sometimes reports a full-viewport surface while the native tree
  // clips just the top status bar. Never use this exception to derive taps.
  const inset=x===0&&y===0&&width===viewport.width&&height===viewport.height&&
    rect.x===0&&rect.width===width&&rect.height+rect.y===height&&rect.y<=height*.12;
  return exact||inset;
}

// Do not follow redirects, use system proxies or trust webSocketDebuggerUrl.
function list(port,signal){
  return new Promise((resolve,reject)=>{
    const request=get({host:'127.0.0.1',port,path:'/json/list',agent:false,signal},response=>{
      if(response.statusCode!==200){response.destroy();reject(failure('unavailable'));return;}
      let size=0;
      const parts=[];
      response.on('error',reject);
      response.on('data',part=>{
        size+=part.length;
        if(size>1024*1024)response.destroy(failure('unavailable'));
        else parts.push(part);
      });
      response.on('end',()=>{
        try{
          const pages=JSON.parse(Buffer.concat(parts).toString());
          requireBound(Array.isArray(pages)&&pages.length<=128);
          resolve(pages);
        }catch{reject(failure('unavailable'));}
      });
    });
    request.on('error',reject);
  });
}

// CDP reuses a request ID across redirects. Keep a fingerprint of the
// current hop, never retain the request, headers, response or error text.
function networkWindow(root,loader,start){
  const counts={requests:0,documentFailures:0,resourceFailures:0,httpFailures:0,transportFailures:0};
  const chains=new Map();
  const fingerprint=url=>typeof url==='string'&&url?hash('sha256',url):undefined;
  let overflow=false;
  function event(method,p){
    if(overflow||!Number.isFinite(p?.timestamp)||p.timestamp<start)return;
    const {requestId:id,type,timestamp}=p;
    if(!id||typeof id!=='string')return;
    const bound=p.frameId===root&&p.loaderId===loader;
    const chain=chains.get(id);
    if(method==='Network.requestWillBeSent'){
      const key=fingerprint(p.request?.url);
      if(!bound||!key||!type||typeof type!=='string'){
        chains.delete(id);
        return;
      }
      if(chain||p.redirectResponse){
        const prior=p.redirectResponse;
        if(!chain||chain.finished||chain.received||type!==chain.type||timestamp<chain.timestamp||
          !prior||![301,302,303,307,308].includes(prior.status)||fingerprint(prior.url)!==chain.key){
          chains.delete(id);
          return;
        }
      }else{
        if(chains.size>=4096){overflow=true;chains.clear();return;}
        counts.requests++;
      }
      chains.set(id,{type,key,timestamp});
      return;
    }
    if(!chain||chain.finished||timestamp<chain.timestamp)return;
    if(method==='Network.loadingFinished'){chain.finished=true;return;}
    if(chain.type!==type)return;
    if(method==='Network.responseReceived'){
      const status=p.response?.status;
      if(!bound||chain.received||fingerprint(p.response?.url)!==chain.key||
        !Number.isInteger(status)||status<100||status>599)return;
      chain.received=true;
      chain.timestamp=timestamp;
      if(status<400)return;
      counts.httpFailures++;
    }else if(method==='Network.loadingFailed'){
      // loadingFailed normally omits frame and loader. Its ID must match
      // the current hop; reject contradictory metadata and cancellations.
      if(p.frameId!==undefined&&p.frameId!==root||p.loaderId!==undefined&&p.loaderId!==loader)return;
      if(p.canceled){chain.finished=true;return;}
      counts.transportFailures++;
    }else return;
    chain.finished=true;
    if(type==='Document')counts.documentFailures++;
    else counts.resourceFailures++;
  }
  return {event,summary:()=>overflow?undefined:{...counts}};
}

function session({port,id},signal){
  const ws=new WebSocket('ws://127.0.0.1:'+port+'/devtools/page/'+id);
  const opened=Promise.withResolvers(),pending=new Map(),contexts=new Map();
  let seq=0,invalid,context,root,scriptErrors=0,traffic;
  function close(code='changed'){
    if(invalid)return;
    invalid=failure(code);
    opened.reject(invalid);
    for(const p of pending.values())p.reject(invalid);
    pending.clear();
    signal.removeEventListener('abort',abort);
    ws.close();
  }
  const abort=()=>close('timeout');
  signal.addEventListener('abort',abort,{once:true});
  ws.onopen=()=>opened.resolve();
  ws.onerror=ws.onclose=()=>close('unavailable');
  ws.onmessage=event=>{
    try{
      if(typeof event.data!=='string'||event.data.length>2*1024*1024)return close('unavailable');
      const {id,result,error,method,params}=JSON.parse(event.data);
      if(id!==undefined){
        const p=pending.get(id);
        if(!p)return close();
        pending.delete(id);
        if(error)p.reject(failure('unavailable'));
        else p.resolve(result);
      }else if(method==='Runtime.executionContextCreated'){
        const ctx=params.context;
        if(ctx.auxData?.isDefault){
          if(context&&ctx.auxData.frameId===root)return close();
          contexts.set(ctx.id,ctx.auxData.frameId);
        }
      }else if(method==='Runtime.executionContextDestroyed'){
        contexts.delete(params.executionContextId);
        if(context===params.executionContextId)close();
      }else if(method==='Runtime.executionContextsCleared'||method==='Inspector.detached'||
        (method==='Page.frameNavigated'&&!params.frame.parentId)||
        (root&&params?.frameId===root&&['Page.frameDetached','Page.navigatedWithinDocument','Page.frameStartedLoading'].includes(method))){
        close();
      }else if(method==='Runtime.exceptionThrown'&&context&&params.exceptionDetails.executionContextId===context){
        scriptErrors++;
      }else if(traffic&&method?.startsWith('Network.'))traffic.event(method,params);
    }catch{close('unavailable');}
  };
  async function send(method,params={}){
    await opened.promise;
    if(invalid)throw invalid;
    const id=++seq,reply=Promise.withResolvers();
    pending.set(id,reply);
    try{ws.send(JSON.stringify({id,method,params}));}catch{close('unavailable');}
    return reply.promise;
  }
  async function frame(){
    const f=(await send('Page.getFrameTree')).frameTree.frame;
    requireBound(f.id&&f.loaderId&&!f.parentId&&f.url&&f.url+(f.urlFragment??'')===targetUrl,'changed');
    return f;
  }
  let targetUrl,loader;
  async function init(url){
    targetUrl=url;
    await send('Page.enable');
    const f=await frame();
    root=f.id;loader=f.loaderId;
    await send('Runtime.enable');
    const matching=[...contexts.keys()].filter(k=>contexts.get(k)===root);
    requireBound(matching.length===1&&Number.isSafeInteger(matching[0])&&matching[0]>0);
    context=matching[0];
  }
  async function observeNetwork(){
    // The host and phone have unrelated monotonic clocks. Capture a CDP
    // watermark after enabling events, excluding buffered older activity.
    try{
      await send('Performance.enable');
      try{
        await send('Network.enable',{maxPostDataSize:0});
        const {metrics}=await send('Performance.getMetrics');
        const start=metrics.find(metric=>metric.name==='Timestamp')?.value;
        if(Number.isFinite(start)&&start>=0)traffic=networkWindow(root,loader,start);
      }finally{
        await send('Performance.disable');
      }
    }catch{
      if(invalid)throw invalid;
      // Older engines may not implement the optional domains.
    }
    if(!traffic)await send('Network.disable').catch(()=>{});
  }
  async function verify(){
    const f=await frame();
    requireBound(f.id===root&&f.loaderId===loader&&contexts.get(context)===root&&!invalid,'changed');
  }
  async function evaluate(expression){
    const guard='globalThis===globalThis.top&&document.visibilityState==="visible"&&location.href==='+JSON.stringify(targetUrl);
    const response=await send('Runtime.evaluate',{contextId:context,returnByValue:true,
      expression:'('+guard+')?('+expression+'):undefined'});
    requireBound(!invalid&&!response.exceptionDetails&&Object.hasOwn(response.result,'value'),'changed');
    return response.result.value;
  }
  return {init,verify,evaluate,close,observeNetwork,scriptErrors:()=>invalid?undefined:scriptErrors,
    network:()=>invalid?undefined:traffic?.summary()};
}

export async function withAndroidPage(request,use,run=exec){
  requireBound(request&&valid(request));
  const config={...request,viewport:{...request.viewport},rect:{...request.rect}};
  const {serial,app}=config;
  const signal=AbortSignal.any([AbortSignal.timeout(120000),...(config.signal?[config.signal]:[])]);
  const stop=()=>{config.active?.();requireBound(!signal.aborted,'timeout');};
  const bin=executable();
  let link;
  async function command(args,observe=true){
    if(observe)stop();
    const {stdout}=await run(bin,['-s',serial,...args],{windowsHide:true,timeout:5000,maxBuffer:2*1024*1024,
      ...(observe&&{signal})});
    return stdout;
  }
  const adb=(...args)=>command(args);
  const owns=(listing,{port,remote})=>listing.split(/\r?\n/).some(line=>{
    const fields=line.trim().split(/\s+/);
    return fields.length===3&&fields[0]===serial&&fields[1]==='tcp:'+port&&fields[2]===remote;
  });
  async function select(){
    const mappings=await adb('forward','--list');
    requireBound(owns(mappings,link),'changed');
    const pages=await list(link.port,signal);
    const candidates=pages.filter(page=>matches(page,config));
    requireBound(candidates.length===1);
    const {id,url,description}=candidates[0];
    requireBound(typeof id==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(id)&&pages.filter(p=>p?.id===id).length===1);
    return {port:link.port,id,url,description};
  }
  let cdp,expired=false;
  try{
    stop();
    const original=await binding(adb,app);
    stop();
    const remote='localabstract:webview_devtools_remote_'+original.listener.pid;
    // A late successful allocation still has to deliver its port for cleanup.
    const port=(await command(['forward','--no-rebind','tcp:0',remote],false)).trim();
    requireBound(/^[1-9]\d{0,4}$/.test(port)&&Number(port)<=65535,'unavailable');
    link={port,remote};
    stop();
    const page=await select();
    stop();
    cdp=session(page,signal);
    await cdp.init(page.url);
    async function recheck(){
      if(signal.aborted||expired)return false;
      try{
        requireBound(JSON.stringify(await binding(adb,app))===JSON.stringify(original),'changed');
        requireBound(JSON.stringify(await select())===JSON.stringify(page),'changed');
        await cdp.verify();
        stop();
        return true;
      }catch{expired=true;return false;}
    }
    async function evaluate(expression,dispatch){
      requireBound(typeof expression==='string'&&await recheck(),'changed');
      stop();
      const value=await (dispatch?dispatch(()=>cdp.evaluate(expression)):cdp.evaluate(expression));
      requireBound(await recheck(),'changed');
      return value;
    }
    requireBound(await recheck(),'changed');
    if(config.includeNetwork===true)await cdp.observeNetwork();
    const result=await use({evaluate,recheck,scriptErrors:cdp.scriptErrors,network:cdp.network});
    requireBound(await recheck(),'changed');
    return result;
  }catch(error){
    throw failure(signal.aborted?'timeout':['unbound','changed','timeout'].includes(error?.code)?error.code:'unavailable');
  }finally{
    expired=true;
    cdp?.close();
    if(link){
      try{
        const mappings=await command(['forward','--list'],false);
        if(owns(mappings,link))await command(['forward','--remove','tcp:'+link.port],false);
      }catch{throw failure('unavailable');}
    }
  }
}
