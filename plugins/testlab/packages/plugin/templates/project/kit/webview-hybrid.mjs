import {setTimeout as delay} from 'node:timers/promises';

const keys=(value,allowed)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).every(key=>allowed.includes(key));
const name=v=>typeof v==='string'&&!!v.trim()&&v.length<=256;
const path=v=>name(v)&&v.startsWith('/')&&!v.startsWith('//')&&!/[?#\\\s]/.test(v)&&new URL(v,'https://example.org').pathname===v;
const locator=v=>keys(v,['strategy','value','role'])&&['id','label','text'].includes(v.strategy)&&
  name(v.value)&&(v.role===undefined||name(v.role));
function validWeb(w){
  try{
    return keys(w,['origin','path','locator','frame'])&&name(w.origin)&&/^https?:\/\//.test(w.origin)&&
      new URL(w.origin).origin===w.origin&&path(w.path)&&locator(w.locator)&&
      (w.frame===undefined||keys(w.frame,['id','path'])&&name(w.frame.id)&&(path(w.frame.path)||w.frame.path==='about:srcdoc'));
  }catch{return false;}
}
const short=v=>typeof v==='string'&&v.length<=4096;
function validAfter(a){
  return typeof a==='function'||keys(a,['locator','text','value'])&&locator(a.locator)&&
    (short(a.text)&&a.value===undefined||short(a.value)&&a.text===undefined);
}

// Serialized into the bound main world. No page handles, source, user input
// or document content are returned to the caller. Check again inside the
// same JS turn that dispatches the action.
function probe({web,action,after,text,generation,send,verify}){
  const stop=status=>({status});
  if(window.top!==window||document.visibilityState!=='visible'||location.origin!==web.origin||
    location.pathname!==web.path)return stop('changed');
  const interactive=(el,win)=>{
    if(!el.isConnected)return 'changed';
    for(let n=el;n;n=n.parentElement){
      const style=win.getComputedStyle(n);
      if(style.display==='none'||style.visibility!=='visible'||Number(style.opacity)===0)return 'hidden';
      if(n.inert||n.getAttribute('aria-disabled')==='true')return 'disabled';
    }
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    if(!r.width||!r.height||x<0||y<0||x>=win.innerWidth||y>=win.innerHeight)return 'hidden';
    return el.contains(win.document.elementFromPoint(x,y))?'ready':'covered';
  };
  let win=window,frame;
  if(web.frame){
    const frames=Array.from(document.querySelectorAll('iframe')).filter(f=>f.id===web.frame.id);
    if(frames.length!==1)return stop('unbound');
    frame=frames[0];
    if(interactive(frame,window)!=='ready'||!frame.contentDocument)return stop('unbound');
    win=frame.contentWindow;
    if(web.frame.path==='about:srcdoc'?win.location.href!=='about:srcdoc'||!frame.hasAttribute('srcdoc'):
      win.location.origin!==web.origin||win.location.pathname!==web.frame.path)return stop('changed');
  }
  const doc=win.document;
  const epoch=win.performance.timeOrigin;
  if(!Number.isFinite(epoch)||generation!==undefined&&epoch!==generation)return stop('changed');
  if(doc.readyState==='loading')return stop('loading');
  function find({strategy,value,role}){
    const matches=[];
    for(const el of doc.querySelectorAll('*')){
      if(!(el instanceof win.HTMLElement))continue;
      if(role&&(el.getAttribute('role')||el.localName)!==role)continue;
      const ok=strategy==='id'?el.id===value:strategy==='label'?
        el.getAttribute('aria-label')===value||Array.from(el.labels||[]).some(l=>l.innerText.trim()===value):
        !['html','head','body','script','style','template'].includes(el.localName)&&el.textContent.trim()===value;
      if(ok)matches.push(el);
      if(matches.length===2)break;
    }
    const [el]=matches;
    if(matches.length!==1)return stop(matches.length?'ambiguous':'missing');
    let status=interactive(el,win);
    if(status==='ready'&&frame){
      const outer=frame.getBoundingClientRect(),r=el.getBoundingClientRect();
      const x=outer.x+(frame.clientLeft+r.x+r.width/2)*outer.width/frame.offsetWidth;
      const y=outer.y+(frame.clientTop+r.y+r.height/2)*outer.height/frame.offsetHeight;
      if(document.elementFromPoint(x,y)!==frame)status='covered';
    }
    return {el,status};
  }
  const result={generation:epoch,readyState:doc.readyState,resources:win.performance.getEntriesByType('resource').length};
  if(after){
    const {el,status}=find(after.locator);
    if(status!=='ready'&&status!=='missing')return stop(status);
    result.reached=!!el&&(after.value!==undefined?el.value===after.value:el.innerText.trim()===after.text);
    if(verify)return {...result,status:'checked'};
    if(result.reached)return stop('already');
  }
  const found=find(web.locator),el=found.el;
  if(found.status!=='ready')return {...result,status:found.status};
  if(el.matches(':disabled')||action==='fill'&&(el.readOnly||
    !(el instanceof win.HTMLTextAreaElement||el instanceof win.HTMLInputElement&&
      ['text','search','tel','email','url','password','number'].includes(el.type))))return stop('disabled');
  if(!send)return {...result,status:'ready'};
  if(action==='tap')win.HTMLElement.prototype.click.call(el);
  else{
    const proto=el instanceof win.HTMLTextAreaElement?win.HTMLTextAreaElement.prototype:win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text);
    el.dispatchEvent(new win.Event('input',{bubbles:true}));
    el.dispatchEvent(new win.Event('change',{bubbles:true}));
  }
  return stop('sent');
}

const statuses=['ready','missing','ambiguous','hidden','covered','disabled','loading','unbound','changed','already','unknown'];
const reasons=['ios_target_invalid','ios_adapter_missing','ios_inspector_unavailable','ios_app_not_listed','ios_page_not_listed',
  'ios_inspector_busy','ios_ambiguous','ios_geometry_mismatch','ios_page_changed','ios_timeout'];
const uncertain=observed=>Object.assign(Error('ACTION_UNCERTAIN · 操作回执或结果未确认，请先回读，勿重复操作'),
  {code:'ACTION_UNCERTAIN',effect:observed?'observed':'unverified'});
const blocked=status=>Object.assign(Error('HYBRID_BLOCKED · '+status),{code:'HYBRID_BLOCKED',status});

const count=n=>Number.isSafeInteger(n)&&n>=0;
function networkSummary(source){
  if(!source)return;
  const {requests,documentFailures,resourceFailures,httpFailures,transportFailures}=source;
  const failures=documentFailures+resourceFailures;
  if(![requests,documentFailures,resourceFailures,httpFailures,transportFailures].every(count)||
    failures>requests||failures!==httpFailures+transportFailures)return;
  return {requests,documentFailures,resourceFailures,httpFailures,transportFailures};
}

// This is also the report boundary for observations supplied by project code.
// Neither the locator, page text nor the requested data goes into the report.
export function webTargetSummary(source){
  if(source?.channel!=='web'||![...statuses,'verified','timeout','unavailable','cancelled'].includes(source.status))return;
  const result={channel:'web',status:source.status};
  if(reasons.includes(source.reason))result.reason=source.reason;
  if(['interactive','complete'].includes(source.readyState))result.readyState=source.readyState;
  for(const key of ['resources','scriptErrors'])if(count(source[key]))result[key]=source[key];
  if(source.networkState==='observed'){
    const network=networkSummary(source.network);
    if(network)Object.assign(result,{networkState:'observed',network});
    else result.networkState='unavailable';
  }else if(['disabled','unavailable','unsupported'].includes(source.networkState))result.networkState=source.networkState;
  return result;
}

async function connect(opts,use){
  const open=opts.platform==='android'?(await import('./webview-android.mjs')).withAndroidPage:
    (await import('./webview-ios.mjs')).withIOSPage;
  return open(opts,use);
}
export async function runHybrid(request,io){
  const {samePage,action='inspect',text,timeoutMs=15000,signal:caller}=request;
  // Freeze the intent before the first asynchronous device read.
  const {native,web,after:expected}=structuredClone({native:request.native,web:request.web,
    after:typeof request.after==='function'?undefined:request.after});
  const after=typeof request.after==='function'?request.after:expected;
  const write=action!=='inspect';
  const {includeNetwork=false,observeMs=0}=request;
  if(typeof samePage!=='function'||!['inspect','tap','fill'].includes(action)||
    typeof includeNetwork!=='boolean'||!Number.isInteger(observeMs)||observeMs<0||observeMs>5000||
    observeMs>0&&(write||!web||observeMs>=timeoutMs)||
    !native&&!web||web!==undefined&&!validWeb(web)||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000||
    (action==='fill'?!short(text):text!==undefined)||(write?!validAfter(after):after!==undefined)||
    (caller!==undefined&&!(caller instanceof AbortSignal)))throw Error('INVALID_HYBRID · 核对页面、目标、结果与时限');
  const timeout=AbortSignal.timeout(timeoutMs), signal=caller?AbortSignal.any([timeout,caller]):timeout;
  const end=performance.now()+timeoutMs;
  let channel='none',sent=false,observed=false;
  const check=()=>{
    io.active?.();
    if(signal.aborted||performance.now()>=end)throw blocked(caller?.aborted?'cancelled':'timeout');
  };
  const read=async()=>{
    check();
    const tree=await io.snapshot(end,signal);
    check();
    if(!io.valid(tree))throw blocked(tree.postGestureOutcome==='loading'?'loading':'unbound');
    return tree;
  };
  const effect=async()=>{
    const tree=await read();
    return after(tree)===true;
  };
  async function dispatch(send,verify){
    check();
    sent=true;
    let reply;
    try{reply=await send();}
    catch{/* Delivery is unknown. Only an independent read is safe. */}
    if(reply&&statuses.includes(reply.status)){
      sent=false;
      return {channel,status:reply.status};
    }
    do{
      check();
      observed=await verify();
      check();
      if(observed)break;
      await delay(200,undefined,{signal});
    }while(true);
    if(reply?.status!=='sent')throw uncertain(observed);
    return {channel,status:'verified'};
  }
  async function execute(){
    const tree=await read();
    if(samePage(tree)!==true)return {channel,status:'unbound'};
    if(native){
      channel='native';
      const found=io.match(tree,native);
      if(found.status!=='missing'||!web){
        if(!write||found.status!=='ready')return {channel,status:found.status};
        if(action==='fill'&&found.node.editable===false)return {channel,status:'disabled'};
        if(typeof after!=='function'||found.matchedBy==='word-separators')return {channel,status:'unbound'};
        if(after(tree)!==false)return {channel,status:'already'};
        return dispatch(()=>io.send(found,action,text,end,signal),effect);
      }
    }
    channel='web';
    const region=io.region(tree);
    if(!region.revision)return {channel,status:region.gap||'unbound'};
    const current=async()=>{
      const fresh=await read();
      if(samePage(fresh)!==true||io.region(fresh).revision!==region.revision||
        native&&io.match(fresh,native).status!=='missing')throw Object.assign(Error('changed'),{code:'changed'});
      return fresh;
    };
    const allowed=()=>io.allowNetwork?.()===true;
    const supported=io.platform==='android'&&!web.frame;
    const collect=includeNetwork&&supported&&allowed();
    const opts={includeNetwork:collect,platform:io.platform,app:io.app,serial:io.serial,projectDir:io.projectDir,
      iosPageLease:io.iosPageLease,origin:web.origin,path:web.path,active:io.active,
      rect:region.rect,viewport:tree.viewport,signal};
    return (io.connect||connect)(opts,async page=>{
      let generation;
      const evaluate=(send=false,verify=false)=>{
        check();
        const data={web,action,generation,send,verify,after:typeof after==='function'?undefined:after,text:send?text:undefined};
        const dispatch=send&&io.webDispatch?submit=>io.webDispatch(action,submit):undefined;
        return page.evaluate('('+probe.toString()+')('+JSON.stringify(data)+')',dispatch);
      };
      let sample=await evaluate();
      generation=sample?.generation;
      if(observeMs&&Number.isFinite(generation)){
        await current();
        await delay(observeMs,undefined,{signal});
        sample=await evaluate();
        if(sample?.generation!==generation)return {channel,status:'changed'};
      }
      const fresh=await current();
      if(!statuses.includes(sample?.status))return {channel,status:'unbound'};
      const finish=result=>{
        if(['unbound','changed'].includes(result.status))return result;
        const facts={...result,readyState:sample.readyState,resources:sample.resources};
        if(!web.frame)facts.scriptErrors=page.scriptErrors?.();
        if(includeNetwork){
          facts.networkState=!supported?'unsupported':!collect||!allowed()?'disabled':'observed';
          if(facts.networkState==='observed')facts.network=page.network?.();
        }
        return webTargetSummary(facts);
      };
      if(!write||sample.status!=='ready')return finish({channel,status:sample.status});
      if(!Number.isFinite(generation)||!await page.recheck())return {channel,status:'changed'};
      if(typeof after==='function'&&after(fresh)!==false)return {channel,status:'already'};
      return finish(await dispatch(()=>evaluate(true),typeof after==='function'?effect:async()=>{
        const value=await evaluate(false,true);
        const latest=await read();
        if(samePage(latest)!==true||!io.region(latest).revision)throw Object.assign(Error('changed'),{code:'changed'});
        return value?.status==='checked'&&value.reached===true;
      }));
    });
  }
  let result;
  try{result=await execute();check();}
  catch(error){
    if(sent)throw uncertain(observed);
    const status=caller?.aborted?'cancelled':signal.aborted||error?.code==='WAIT_TIMEOUT'?'timeout':
      error?.code==='HYBRID_BLOCKED'?error.status:
      ['timeout','unbound','changed'].includes(error?.code)?error.code:'unavailable';
    result={channel,status};
    if(reasons.includes(error?.reason))result.reason=error.reason;
  }
  if(write&&result.status!=='verified')throw Object.assign(blocked(result.status),{reason:result.reason,diagnostic:webTargetSummary(result)});
  return result;
}
