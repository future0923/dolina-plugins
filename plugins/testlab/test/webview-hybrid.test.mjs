import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from '@playwright/test';

const kit=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','templates/project/kit');
const {openDevice}=await import(pathToFileURL(kit+'/device.mjs'));
const app='fixture.app', origin='https://fixture.test';
const view={index:1,type:'android.webkit.WebView',packageName:app,rect:{x:0,y:0,width:300,height:500}};
const tree={appId:app,viewport:{width:300,height:500},nodes:[view]};
const id=value=>({strategy:'id',value});
const web={origin,path:'/checkout',locator:id('apply')};
const inspect={samePage:t=>t.appId===app,web,native:{strategy:'text',value:'Apply'},timeoutMs:3000};
const after={locator:id('counter'),text:'1'};
const tap={...inspect,action:'tap',after};

async function phone(t,read,press=()=>assert.fail()){
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}},
    capture:{snapshot:async()=>read()},interactions:{press},
  })};
  const d=await openDevice({platform:'android',app,serial:'fixture',sdk,dialogs:[]});
  t.after(()=>d.close());
  return d;
}

test('native ready, blocked and ambiguous states take precedence, even after a lost receipt',async t=>{
  const button={ref:'x',index:2,text:'Apply'};
  let nodes=[button],count=0;
  const d=await phone(t,()=>({...tree,nodes:[view,...nodes]}),()=>{count++;throw Error('secret');});
  assert.equal((await d.hybrid(inspect)).channel,'native');
  nodes=[button, {...button,index:3}];
  assert.equal((await d.hybrid(inspect)).status,'ambiguous');
  nodes=[{...button,enabled:false}];
  await assert.rejects(d.hybrid(tap),/disabled/);
  nodes=[button];
  await assert.rejects(d.hybrid({...tap,after:()=>count>0}),e=>e.code==='ACTION_UNCERTAIN'&&e.effect==='observed'&&!e.message.includes('secret'));
  assert.equal(count,1);
});

test('inspect is exclusive, respects cancellation, and never acts on a changed or obscured app',async t=>{
  let resume,read=()=>new Promise(resolve=>{resume=resolve;});
  const d=await phone(t,()=>read());
  const controller=new AbortController();
  const work=d.hybrid({...inspect,signal:controller.signal});
  await new Promise(r=>setImmediate(r));
  await assert.rejects(d.snapshot(),/DEVICE_BUSY/);
  controller.abort();
  resume(tree);
  assert.equal((await work).status,'cancelled');
  for(const change of [{locked:true},{appId:'other'},{truncated:true},{foreground:false}]){
    read=()=>({...tree,...change});
    assert.equal((await d.hybrid(inspect)).status,'unbound');
  }
  for(const bad of [{path:'/?key=secret'},{origin:'https://secret@fixture.test'},{script:'alert(1)'},{locator:{...id('x'),css:'*'}}])
    await assert.rejects(d.hybrid({...inspect,web:{...web,...bad}}),/INVALID_HYBRID/);
});

test('real DOM only accepts a bound, actionable, unique target and verifies changes once', {skip:!process.env.TESTLAB_FRAME_BROWSER},async t=>{
  const {runHybrid}=await import(pathToFileURL(kit+'/webview-hybrid.mjs'));
  const browser=await chromium.launch({executablePath:process.env.TESTLAB_FRAME_BROWSER});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:r.request().url().endsWith('/child')?
    '<button id="inner">Inside</button>':`
    <input aria-label="Search" id="query"><input readonly id="readonly">
    <button id="apply" onclick="counter.textContent++">Apply</button><output id="counter">0</output>
    <button hidden id="hide">Hide</button><button disabled id="off">Off</button>
    <button>Same</button><button>Same</button><div style="position:relative"><button id="covered">Covered</button>
    <div style="position:absolute;inset:0"></div></div>
    <iframe id="frame" src="/child"></iframe>`}));
  await page.goto(origin+'/checkout');
  let lost=false,changed=false;
  const channel={evaluate:async expr=>{
    const value=await page.evaluate(expr);
    if(lost&&value.status==='sent')throw Error('private');
    return value;
  },recheck:async()=>!changed,scriptErrors:()=>0};
  const run=(opts={})=>runHybrid({...inspect,...opts},{
    platform:'android',app,serial:'fixture',snapshot:async()=>tree,
    valid:()=>true,match:()=>({status:'missing'}),region:()=>({revision:'1',rect:view.rect}),
    connect:async(_,use)=>use(channel)
  });
  for(const [locator,status] of [[id('none'),'missing'],[id('hide'),'hidden'],[id('off'),'disabled'],
    [id('covered'),'covered'],[{strategy:'text',value:'Same'},'ambiguous'],[id('apply'),'ready']])
    assert.equal((await run({web:{...web,locator}})).status,status);
  assert.equal((await run({web:{...web,path:'/other'}})).status,'changed');
  assert.equal((await run({web:{...web,frame:{id:'frame',path:'/child'},locator:id('inner')}})).status,'ready');
  await assert.rejects(run({...tap,web:{...web,locator:id('covered')}}),/covered/);
  await assert.rejects(run({...tap,action:'fill',text:'x',web:{...web,locator:id('readonly')}}),/disabled/);
  const fill={action:'fill',text:'private',web:{...web,locator:{strategy:'label',value:'Search'}},after:{locator:id('query'),value:'private'}};
  const receipt=await run(fill);
  assert.equal(receipt.status,'verified');
  assert.ok(!JSON.stringify(receipt).includes('private'));
  await assert.rejects(run(fill),/already/);
  changed=true;
  await assert.rejects(run(tap),/changed/);
  changed=false;
  lost=true;
  await assert.rejects(run(tap),e=>e.code==='ACTION_UNCERTAIN'&&e.effect==='observed');
  assert.equal(await page.locator('#counter').innerText(),'1');
});

test('native preconditions and their readback are independent of DOM availability',async t=>{
  const node={index:2,ref:'x',text:'Apply'};
  let tapped=0,button={...node,visible:false};
  const d=await phone(t,()=>({...tree,nodes:[view,button],result:tapped}),()=>tapped++);
  const request={...tap,after:t=>t.result===1};
  await assert.rejects(d.hybrid(request),/hidden/);
  button=node;
  await assert.rejects(d.hybrid({...request,samePage:()=>false}),/unbound/);
  await assert.rejects(d.hybrid({...request,after:()=>true}),/already/);
  assert.equal(tapped,0);
  assert.deepEqual(await d.hybrid(request),{channel:'native',status:'verified'});
  await assert.rejects(d.hybrid(request),/already/);
  assert.equal(tapped,1);
});

test('only a bound WebView write enters the dispatch audit, never inspection or readback',async()=>{
  const {runHybrid}=await import(pathToFileURL(kit+'/webview-hybrid.mjs'));
  const kinds=[];
  let sent=false;
  const result=await runHybrid(tap,{
    platform:'android',app,serial:'fixture',snapshot:async()=>tree,valid:()=>true,
    match:()=>({status:'missing'}),region:()=>({revision:'ok',rect:view.rect}),
    webDispatch(action,call){kinds.push(action);return call();},
    connect:async(_,use)=>use({recheck:async()=>true,evaluate:async(_,dispatch)=>{
      if(dispatch)return dispatch(()=>{sent=true;return {status:'sent'};});
      return sent?{status:'checked',reached:true}:{status:'ready',generation:123};
    }})
  });
  assert.equal(result.status,'verified');
  assert.deepEqual(kinds,['tap']);
});

test('a slow snapshot consumes the whole budget, without dispatching after timeout',async t=>{
  let tapped=0;
  const d=await phone(t,async()=>{
    await new Promise(resolve=>setTimeout(resolve,80));
    return {...tree,nodes:[view,{index:2,ref:'x',text:'Apply'}]};
  },()=>tapped++);
  await assert.rejects(d.hybrid({...tap,after:()=>false,timeoutMs:15}),/timeout/);
  await d.close();
  assert.equal(tapped,0);
});

test('recheck native ownership and hold the original target even when the caller edits it',async()=>{
  const {runHybrid}=await import(pathToFileURL(kit+'/webview-hybrid.mjs'));
  let reads=0,sends=0;
  const request=structuredClone(web);
  const result=await runHybrid({...inspect,web:request},{
    platform:'android',app,serial:'fixture',snapshot:async()=>{request.locator.value='different';return tree;},
    valid:()=>true,match:()=>({status:++reads===1?'missing':'ready'}),region:()=>({revision:'ok',rect:view.rect}),
    connect:async(_,use)=>use({evaluate:async expr=>{
      sends++;
      assert.ok(expr.includes('"value":"apply"')&&!expr.includes('different'));
      return {status:'ready'};
    }})
  });
  assert.equal(result.status,'changed');
  assert.equal(sends,1);
});

test('withdrawal stops a pending web action, and late success cannot trigger replay',async()=>{
  const {runHybrid}=await import(pathToFileURL(kit+'/webview-hybrid.mjs'));
  for(const phase of ['before','after']){
    const controller=new AbortController();
    let events=0;
    const run=runHybrid({...tap,signal:controller.signal},{
      platform:'android',app,serial:'fixture',snapshot:async()=>tree,
      valid:()=>true,match:()=>({status:'missing'}),region:()=>({revision:'ok',rect:view.rect}),
      connect:async(_,use)=>use({recheck:async()=>{if(phase==='before')controller.abort();return true;},
        evaluate:async expr=>{
          if(!expr.includes('"send":true'))return {status:'ready',generation:1};
          events++;controller.abort();return {status:'sent'};
        }})
    });
    await assert.rejects(run,phase==='before'?/cancelled/:/ACTION_UNCERTAIN/);
    assert.equal(events,phase==='before'?0:1);
  }
});

test('XCTest geometry dictionary ordering cannot change a scene, moved controls still do',async()=>{
  const {scene}=await import(pathToFileURL(kit+'/device.mjs'));
  const sorted=scene(tree);
  const rect={height:500,width:300,y:0,x:0};
  const reordered={...tree,viewport:{height:500,width:300},nodes:[{...view,rect}]};
  assert.equal(scene(reordered),sorted);
  for(const field of Object.keys(rect))
    assert.notEqual(scene({...reordered,nodes:[{...view,rect:{...rect,[field]:rect[field]+1}}]}),sorted);
  assert.notEqual(scene({...reordered,viewport:{height:501,width:300}}),sorted);
});

test('stability waits accept reordered geometry and do not keep scrolling a stationary view',async t=>{
  let reads=0,scrolls=0;
  const button={identifier:'apply',ref:'item',type:'Button',index:0};
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}},
    capture:{snapshot:async()=>({nodes:[{...button,rect:++reads%2?
      {width:200,height:80,x:20,y:20}:{x:20,y:20,height:80,width:200}}]})},
    interactions:{scroll:async()=>{scrolls++;}}
  })};
  const d=await openDevice({platform:'ios',app,serial:'fixture',sdk,dialogs:[]});
  t.after(()=>d.close());
  assert.equal((await d.waitFor('apply',{stableMs:25,intervalMs:10,timeoutMs:1000})).identifier,'apply');
  await assert.rejects(d.scrollTo('absent',{maxScrolls:5,intervalMs:10,timeoutMs:1000}),/SCROLL_STOPPED/);
  assert.equal(scrolls,1);
});
