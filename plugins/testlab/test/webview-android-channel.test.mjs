import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import utils from 'playwright-core/lib/utilsBundle';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {withAndroidPage,androidProcess}=await import(pathToFileURL(plugin+'/templates/project/kit/webview-android.mjs'));
const viewport={width:1080,height:2400},rect={x:0,y:110,width:1080,height:2290};
const target={serial:'fixture',app:'org.example.app',origin:'https://example.test',path:'/help',viewport,rect};
const view={attached:true,visible:true,screenX:0,screenY:0,...viewport};
const url=target.origin+target.path+'?not-for-report';
const page={type:'page',id:'ABC',url,description:JSON.stringify(view),webSocketDebuggerUrl:'ws://untrusted.invalid/'};
const focus=' mCurrentFocus=Window{acf u0 org.example.app/.Details}';
const processes='PID UID NAME\n42 10000 org.example.app\n43 10000 org.example.app:renderer  \n44 110000 org.example.app';
const socket=id=>'0000000000: 00000002 00000000 00010000 0001 01 '+(id+300)+' @webview_devtools_remote_'+id;
const header='Num RefCount Protocol Flags Type St Inode Path';
const listener=[header,socket(43),socket(44)].join('\n');
const error=code=>e=>e.code===code&&!/not-for-report/.test(e.message);

test('process continuity ignores jittering ps times and detects PID reuse even within one second',async()=>{
  const read=(stime,ticks,extra='')=>androidProcess(target.serial,target.app,async(_,args)=>{
    if(args.at(-1)==='PID,UID,STIME,NAME')return {stdout:'PID UID STIME NAME\n180 10110 '+stime+' org.example.app'};
    if(args.at(-1)==='PID,UID,NAME')return {stdout:'PID UID NAME\n180 10110 org.example.app'+extra};
    assert.deepEqual(args,['-s','fixture','shell','cat','/proc/180/stat']);
    return {stdout:'180 (app) S '+('0 '.repeat(18))+ticks+' 99'};
  });
  const first=await read('12:34:00','65000');
  assert.equal(first,'180 10110 ticks 65000');
  assert.equal(await read('12:34:01','65000','\n181 10110 org.example.app:web'),first);
  assert.equal(await read('12:34:00','65061'),'180 10110 ticks 65061');
  assert.equal(await read('12:34:00','65000','\n182 110110 org.example.app'),undefined);
  assert.equal(await read('12:34:00','?'),undefined);
  let calls=0;
  assert.equal(await androidProcess('-s',target.app,()=>calls++),undefined);
  assert.equal(await androidProcess('test','bad name',()=>calls++),undefined);
  assert.equal(calls,0);
});

test('reject invalid device, URL and geometry before discovery',async()=>{
  let calls=0;
  for(const invalid of [{app:'bad name'},{serial:'-s'},{origin:'file:///'},{path:'//external.invalid'},
      {origin:target.origin+'/help'},{rect:{...rect,width:1081}}]){
    await assert.rejects(withAndroidPage({...target,...invalid},assert.fail,async()=>calls++),error('unbound'));
  }
  await assert.rejects(withAndroidPage({...target,signal:AbortSignal.abort()},assert.fail,async()=>calls++),error('timeout'));
  assert.equal(calls,0);
});

// The ADB boundary is simulated, the loopback HTTP and WebSocket are real.
async function fixture(t){
  const state={focus,processes,listener,commands:[],pages:[page],allocations:0,removed:[],evaluations:[],
    frame:{id:'root',loaderId:'first',url},contexts:[{id:7,auxData:{isDefault:true,frameId:'root'}},
      {id:8,auxData:{isDefault:true,frameId:'frame-2'}},{id:9,auxData:{isDefault:false,frameId:'root'}}]};
  const server=createServer((request,response)=>{
    assert.equal(request.url,'/json/list');
    response.end(JSON.stringify(state.pages));
  });
  const ws=new utils.wsServer({server,path:'/devtools/page/ABC'});
  ws.on('connection',socket=>{
    const send=data=>{if(socket.readyState===1)socket.send(JSON.stringify(data));};
    if(state.cdp){
      const events=['Runtime.executionContextCreated','Runtime.executionContextDestroyed','Runtime.exceptionThrown',
        'Network.requestWillBeSent','Network.responseReceived','Network.loadingFailed','Network.loadingFinished'];
      for(const method of events)state.cdp.on(method,params=>send({method,params}));
    }
    socket.on('message',data=>{
      const {id,method,params}=JSON.parse(data);
      state.commands.push(method);
      if(state.cdp){
        state.cdp.send(method,params).then(result=>send({id,result}),()=>send({id,error:{}}));
        return;
      }
      let result={};
      if(method==='Page.getFrameTree')result={frameTree:{frame:state.frame}};
      else if(method==='Runtime.enable'){
        for(const context of state.contexts)send({method:'Runtime.executionContextCreated',params:{context}});
      }else if(method==='Network.enable'){
        if(state.unsupported)return send({id,error:{message:'not-for-report'}});
        for(const event of state.buffered||[])send(event);
      }else if(method==='Performance.getMetrics'){
        result={metrics:state.noClock?[]:[{name:'Timestamp',value:10}]};
      }else if(method==='Runtime.evaluate'){
        state.evaluations.push(params);
        if(state.disconnect)return socket.terminate();
        for(const event of state.events||[])send(event);
        result={result:{type:'boolean',value:true}};
      }else assert.ok(['Page.enable','Performance.enable','Performance.disable','Network.disable'].includes(method));
      send({id,result});
    });
  });
  t.after(()=>{
    for(const client of ws.clients)client.terminate();
    ws.close();
    server.close();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  state.local='tcp:'+server.address().port;
  const remote='localabstract:webview_devtools_remote_43';
  state.run=async (bin,args)=>{
    assert.deepEqual(args.slice(0,2),['-s',target.serial]);
    const command=args.slice(2).join(' ');
    if(command.startsWith('shell dumpsys window'))return {stdout:state.focus};
    if(command==='shell ps -A -o PID,UID,NAME')return {stdout:state.processes};
    if(command==='shell cat /proc/net/unix')return {stdout:state.listener};
    if(command==='forward --no-rebind tcp:0 '+remote){
      state.allocations++;
      state.onAllocate?.();
      return {stdout:server.address().port+'\n'};
    }
    if(command==='forward --list')return {stdout:'fixture tcp:9876 '+remote+'\n'+
      (state.other?'another':'fixture')+' '+state.local+' '+remote+'\n'};
    if(command.startsWith('forward --remove ')){
      state.removed.push(args[4]);
      return {stdout:''};
    }
    assert.fail(command);
  };
  return state;
}
test('only bind the target main context and preserve other forwards',async t=>{
  const state=await fixture(t);
  state.pages.push({...page,id:'hidden',description:JSON.stringify({...view,visible:false})});
  state.events=[7,8].map(executionContextId=>({method:'Runtime.exceptionThrown',params:{exceptionDetails:{executionContextId}}}));
  let retained;
  const result=await withAndroidPage(target,async ({evaluate,recheck,scriptErrors})=>{
    retained=evaluate;
    const ok=await evaluate('document.readyState==="complete"');
    return {ok,verified:await recheck(),errors:scriptErrors()};
  },state.run);
  assert.deepEqual(result,{ok:true,verified:true,errors:1});
  await assert.rejects(retained('true'),error('changed'));
  assert.equal(state.evaluations.length,1);
  const [params]=state.evaluations;
  assert.equal(params.contextId,7);
  assert.equal(params.returnByValue,true);
  assert.match(params.expression,/visibilityState.*location.href.*document.readyState/);
  assert.deepEqual(state.removed,[state.local]);
});

test('no forwarding on a mismatched foreground, missing or ambiguous listener',async t=>{
  const state=await fixture(t);
  for(const change of [{focus:focus.replace('.app/','.other/')},{listener:listener+'\n'+socket(42)},
      {processes:processes.replace('10000 org.example.app:','10001 org.example.app:')}]){
    Object.assign(state,{focus,listener,processes},change);
    await assert.rejects(withAndroidPage(target,assert.fail,state.run),error('unbound'));
  }
  Object.assign(state,{processes,listener:header+'\n'+socket(44)});
  await assert.rejects(withAndroidPage(target,assert.fail,state.run),error('unavailable'));
  assert.equal(state.allocations,0);
});

test('WebView dispatch guard rechecks after binding and fails closed without evaluating or leaking a forward',async t=>{
  const state=await fixture(t);
  let calls=0;
  await assert.rejects(withAndroidPage(target,async({evaluate})=>evaluate('true',()=>{
    calls++;
    throw Error('stopped');
  }),state.run));
  assert.equal(calls,1);
  assert.equal(state.evaluations.length,0);
  assert.deepEqual(state.removed,[state.local]);
});

test('reject ambiguous, moved, hidden, wrong-origin and mismatched context before any evaluation',async t=>{
  const state=await fixture(t);
  for(const pages of [[page,{...page,id:'DEF'}],[{...page,url:'https://other.test/help'}],
      [{...page,description:JSON.stringify({...view,screenX:11})}],
      [{...page,description:JSON.stringify({...view,attached:false})}],
      [{...page,id:'../other'}]]){
    state.pages=pages;
    await assert.rejects(withAndroidPage(target,assert.fail,state.run),error('unbound'));
  }
  state.pages=[page];
  state.contexts.shift();
  await assert.rejects(withAndroidPage(target,assert.fail,state.run),error('unbound'));
  assert.equal(state.evaluations.length,0);
  assert.deepEqual(state.removed,Array(6).fill(state.local));
});

test('recheck invalidates old page after foreground, socket, loader or same-document URL change',async t=>{
  const state=await fixture(t);
  for(const mutate of [()=>state.focus=focus.replace('acf','bcd'),()=>state.listener=listener.replace('343','345'),
      ()=>state.frame.loaderId='second',()=>state.pages=[{...page,url:url+'-changed'}]]){
    state.focus=focus;state.listener=listener;state.frame.loaderId='first';state.pages=[page];
    await assert.rejects(withAndroidPage(target,async ({evaluate})=>{
      mutate();
      await evaluate('true');
    },state.run),error('changed'));
  }
  assert.equal(state.evaluations.length,0);
  assert.deepEqual(state.removed,Array(4).fill(state.local));
});

test('never replay after navigation, context loss or disconnect mid-operation',async t=>{
  const state=await fixture(t);
  for(const event of [{method:'Page.navigatedWithinDocument',params:{frameId:'root'}},
      {method:'Runtime.executionContextDestroyed',params:{executionContextId:7}},null]){
    state.events=[event];state.disconnect=!event;
    await assert.rejects(withAndroidPage(target,({evaluate})=>evaluate('true'),state.run),
      error(event?'changed':'unavailable'));
  }
  assert.equal(state.evaluations.length,3);
  assert.deepEqual(state.removed,Array(3).fill(state.local));
});

test('clean up after late allocation on cancellation, preserve replaced mapping',async t=>{
  const state=await fixture(t);
  const controller=new AbortController();
  state.onAllocate=()=>controller.abort();
  await assert.rejects(withAndroidPage({...target,signal:controller.signal},assert.fail,state.run),error('timeout'));
  state.other=true;
  await assert.rejects(withAndroidPage(target,assert.fail,state.run),error('changed'));
  assert.equal(state.allocations,2);
  assert.deepEqual(state.removed,[state.local]);
});

const scope={frameId:'root',loaderId:'first',type:'Script'};
const req=(requestId,extra={})=>({method:'Network.requestWillBeSent',
  params:{...scope,requestId,timestamp:11,request:{url},...extra}});
const res=(requestId,status,extra={})=>({method:'Network.responseReceived',
  params:{...scope,requestId,timestamp:12,response:{url,status},...extra}});
const lost=(requestId,extra={})=>({method:'Network.loadingFailed',
  params:{requestId,type:scope.type,timestamp:13,errorText:'not-for-report',...extra}});
const empty={requests:0,resourceFailures:0,documentFailures:0,httpFailures:0,transportFailures:0};
const observe=async ({evaluate,network})=>{
  await evaluate('true');
  return network();
};
const opted={...target,includeNetwork:true};

test('network diagnostics require exact opt-in, no CDP collection otherwise',async t=>{
  const state=await fixture(t);
  state.events=[req('1'),res('1',500)];
  for(const includeNetwork of [undefined,false,1,'true']){
    assert.equal(await withAndroidPage({...target,includeNetwork},observe,state.run),undefined);
  }
  assert.ok(!state.commands.some(cmd=>/^(Network|Performance)\./.test(cmd)));
  state.unsupported=true;
  assert.equal(await withAndroidPage(opted,observe,state.run),undefined);
  state.unsupported=false;
  state.noClock=true;
  assert.equal(await withAndroidPage(opted,observe,state.run),undefined);
  assert.equal(state.commands.at(-1),'Page.getFrameTree');
  assert.ok(state.commands.includes('Network.disable'));
});

test('attribute failures once, distinguish document, HTTP and resource transport without exposing event data',async t=>{
  const state=await fixture(t);
  const doc={type:'Document'};
  state.events=[req('not-for-report',doc),res('not-for-report',502,doc),lost('not-for-report',doc),
    req('a'),res('a',200),lost('a'),lost('a'),req('b'),res('b',429),res('b',429),req('c'),lost('c',{canceled:true})];
  let retained;
  const summary=await withAndroidPage(opted,async page=>{
    retained=page.network;
    const first=await observe(page);
    first.requests=999;
    return page.network();
  },state.run);
  assert.deepEqual(summary,{requests:4,documentFailures:1,resourceFailures:2,httpFailures:2,transportFailures:1});
  assert.equal(retained(),undefined);
  assert.equal(state.commands.filter(cmd=>cmd==='Network.enable').length,1);
});

test('discard historical, unrelated, wrong-loader and wrong-frame diagnostics',async t=>{
  const state=await fixture(t);
  state.buffered=[req('buffered'),res('buffered',500)];
  state.events=[req('old',{timestamp:9}),lost('old'),req('other',{frameId:'child'}),lost('other'),
    req('prior',{loaderId:'prior'}),res('prior',500),req('bad',{frameId:undefined}),lost('bad'),lost('orphan')];
  assert.deepEqual(await withAndroidPage(opted,observe,state.run),empty);
  state.events=[req('current'),res('current',500,{loaderId:'old'}),res('current',500,{frameId:'child'}),
    res('current',502,{timestamp:10}),lost('current',{type:'Document'}),lost('current',{frameId:'child'})];
  assert.deepEqual(await withAndroidPage(opted,observe,state.run),{...empty,requests:1});
});

test('redirects require a known chain and a matching final response, never count stale hops',async t=>{
  const state=await fixture(t);
  const dest=url+'-redirected';
  const redirect={timestamp:12,redirectResponse:{url,status:302},request:{url:dest}};
  const final={timestamp:15,response:{url:dest,status:500}};
  state.events=[req('r'),req('r',redirect),res('r',500,{timestamp:13}),lost('r',{timestamp:11}),
    res('r',500,final),req('never-started',redirect),res('never-started',500,final),
    req('wrong'),req('wrong',{...redirect,redirectResponse:{url:dest,status:302}}),res('wrong',500,final)];
  assert.deepEqual(await withAndroidPage(opted,observe,state.run),
    {...empty,requests:2,httpFailures:1,resourceFailures:1});
});

test('real Chromium CDP attributes only new top-level requests in the inspection window',
  {skip:!process.env.TESTLAB_FRAME_BROWSER},async t=>{
    const {chromium}=await import('playwright');
    const browser=await chromium.launch({executablePath:process.env.TESTLAB_FRAME_BROWSER});
    t.after(()=>browser.close());
    const source=createServer((request,response)=>{
      if(request.url==='/help')return response.end('<!doctype html><title>Probe</title><iframe src="/child"></iframe>');
      if(request.url==='/child')return response.end('<!doctype html><title>Child</title>');
      if(request.url==='/redirect')response.writeHead(302,{Location:'/failed'});
      else if(request.url==='/failed')response.writeHead(502);
      response.end();
    });
    source.listen(0,'127.0.0.1');
    await once(source,'listening');
    t.after(()=>source.close());
    const origin='http://127.0.0.1:'+source.address().port;
    const tab=await browser.newPage();
    await tab.goto(origin+'/help');
    await tab.evaluate(()=>fetch('/failed'));
    const uncaught=async frame=>{
      const error=tab.waitForEvent('pageerror',{timeout:3000});
      await frame.evaluate(()=>{setTimeout(()=>{throw Error('not-for-report');},0);});
      await error;
    };
    await uncaught(tab);
    const state=await fixture(t);
    state.pages=[{...page,url:tab.url()}];
    state.cdp=await tab.context().newCDPSession(tab);
    const stats=await withAndroidPage({...opted,origin},async ({network,evaluate,scriptErrors})=>{
      await uncaught(tab.frames()[1]);
      await uncaught(tab);
      await tab.evaluate(async ()=>{
        await window.frames[0].fetch('/failed');
        await fetch('/redirect');
      });
      await evaluate('document.readyState');
      return {counts:network(),errors:scriptErrors()};
    },state.run);
    assert.deepEqual(stats,{counts:{...empty,requests:1,httpFailures:1,resourceFailures:1},errors:1});
  });

test('require kernel start ticks and the same unique package before and after',async()=>{
  const binding='PID UID NAME\n42 10000 org.example.app';
  const stat='42 (name with ) space) S '+('0 '.repeat(18))+'4321 99';
  const probe=(last=binding,line=stat)=> {
    let count=0;
    return androidProcess(target.serial,target.app,async(_,args)=>{
      if(args.at(-1)==='PID,UID,NAME')return {stdout:count++?last:binding};
      assert.equal(args.at(-1),'/proc/42/stat');
      return {stdout:line};
    });
  };
  assert.equal(await probe(),'42 10000 ticks 4321');
  for(const last of [binding+'\n48 11200 org.example.app',binding.replace('42','52'),binding.replace('10000','12000')])
    assert.equal(await probe(last),undefined);
  for(const bad of ['permission denied',stat.replace('4321','0'),stat.replace('42','51')])
    assert.equal(await probe(binding,bad),undefined);
});
