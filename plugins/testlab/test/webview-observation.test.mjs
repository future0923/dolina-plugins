import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {openDevice}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
const app='fixture.app';
const ids={app,page:'details',context:'embedded',frame:'main',step:'check',generation:'doc1'};
const at=()=>performance.now();
const binding=()=>({...ids,at:at(),foreground:true,unique:true,unobscured:true});
const sample=()=>({before:binding(),dom:{readyState:'complete',target:'visible'},after:binding()});
const check=()=>({page:ids.page,context:ids.context,frame:ids.frame,step:ids.step,samePage:tree=>tree.nodes[0].identifier==='details',startedAt:at(),timeoutMs:1000});
const ios={index:1,type:'XCUIElementTypeWebView',identifier:'details'};
const android={...ios,type:'android.webkit.WebView'};
const tree={nodes:[ios]};

async function phone(t,observeWebView,{platform='ios',screenshots=true}={}) {
  let current=platform==='ios'?tree:{nodes:[android]};
  const mutations=[];
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}},
    capture:{snapshot:async()=>current,screenshot:async()=>mutations.push('screenshot')},
    interactions:{press:async()=>mutations.push('tap'),scroll:async()=>mutations.push('scroll')},
  })};
  const device=await openDevice({platform,serial:'fixture',sdk,app,screenshots,
    dialogs:[{app,title:'Update',button:'Later',kind:'update'}],fallback:{observeWebView}});
  t.after(async()=>{await device.close();assert.deepEqual(mutations,[]);});
  return {device,replace:next=>{current=next;}};
}

test('native container and missing reader never imply a DOM, blank display or fault',async t=>{
  const {device}=await phone(t);
  assert.deepEqual(await device.observeWebView(check()),{native:{state:'stable',webViews:1},status:'unavailable'});
  const noDOM=await phone(t,async()=>({before:binding(),after:binding()}));
  assert.deepEqual(await noDOM.device.observeWebView(check()),{native:{state:'stable',webViews:1},status:'observed',
    target:'unknown',readyState:'unknown',render:'unknown',networkFailure:'unknown',display:'unverified'});
});

test('incomplete, ambiguous, covered and wrong native contexts never invoke a reader or dismiss a dialog',async t=>{
  let reads=0;
  const {device,replace}=await phone(t,async()=>{reads++;return sample();});
  for(const next of [{nodes:[]},{nodes:[ios,android]},{nodes:[{...ios,identifier:'other'}]},
    {nodes:[{...ios,bundleId:'other'}]},{nodes:[{...ios,interactionBlocked:'covered'}]},{nodes:[ios,{index:2,type:'Alert',label:'Update'},
      {index:3,parentIndex:2,ref:'later',type:'Button',label:'Later'}]},
    {...tree,truncated:true},{...tree,visibility:{partial:true}},{...tree,postGestureOutcome:'loading'}]){
    replace(next);
    assert.equal((await device.observeWebView(check())).status,'unbound');
  }
  assert.equal(reads,0);
});

test('re-navigation or a changed native page discards the entire sample',async t=>{
  let produce;
  const {device,replace}=await phone(t,async()=>produce());
  for(const change of [{app:'other'},{page:'other'},{frame:'other'},{context:'other'},{step:'other'},
    {generation:'doc2'},{at:0},{at:Infinity},{unique:false},{unobscured:false},{foreground:false}]){
    produce=()=>({...sample(),after:{...binding(),...change}});
    assert.equal((await device.observeWebView(check())).status,'unbound');
  }
  produce=()=>{replace({nodes:[ios,{index:2,type:'Text',text:'new'}]});return sample();};
  assert.deepEqual(await device.observeWebView(check()),{native:{state:'stable',webViews:1},status:'changed'});
});

test('only attributed, authorized failures in this step are hints, never proof of rendering or cause',async t=>{
  let change={},args;
  const {device}=await phone(t,async input=>{
    args=input;
    return {...sample(),dom:{readyState:'complete',target:'covered',html:'secret'},
      networkFailure:{...ids,at:at(),kind:'http',url:'secret',...change},after:binding()};
  },{platform:'android'});
  const read=async(includeNetwork=true)=>device.observeWebView({...check(),includeNetwork});
  assert.equal((await read(false)).networkFailure,'unknown');
  assert.equal(args.includeNetwork,false);
  for(change of [{app:'other'},{page:'other'},{frame:'other'},{step:'other'},{context:'other'},
    {generation:'doc0'},{at:0},{at:at()+10000},{kind:'secret'}]){
    assert.equal((await read()).networkFailure,'unknown');
  }
  change={};
  assert.deepEqual(await read(),{native:{state:'stable',webViews:1},status:'observed',target:'covered',
    readyState:'complete',render:'unknown',display:'unverified',networkFailure:'http'});
  assert.equal(args.platform,'android');
  assert.equal(args.includeNetwork,true);
});

test('independent render channel supports a late load and a measured continuous blank with or without a business limit',async t=>{
  let render={state:'blank'};
  const {device}=await phone(t,async()=>({before:binding(),render:{...ids,region:'body',at:at(),...render},after:binding()}));
  const query={...check(),region:'body',blankLimitMs:2};
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal((await device.observeWebView(query)).display,'unverified');
  render={state:'blank',blankSince:query.startedAt};
  for(const stale of [{region:'other'},{generation:'other'},{at:0},{step:'other'}]){
    render={state:'blank',blankSince:query.startedAt,...stale};
    assert.equal((await device.observeWebView(query)).render,'unknown');
  }
  render={state:'blank',blankSince:query.startedAt};
  const noLimit=await device.observeWebView({...query,blankLimitMs:undefined});
  assert.equal(noLimit.display,'unverified');
  assert.ok(noLimit.blankMs>=query.blankLimitMs);
  const observed=await device.observeWebView(query);
  assert.equal(observed.display,'blank-limit-exceeded');
  assert.equal(observed.networkFailure,'unknown');
  render={state:'content'};
  const loaded=await device.observeWebView(query);
  assert.equal(loaded.render,'content');
  assert.equal(loaded.display,'unverified');
  assert.equal(observed.display,'blank-limit-exceeded');
});

test('disabling screenshots also suppresses render observations',async t=>{
  let allow;
  const {device}=await phone(t,async({allowRender})=>{
    allow=allowRender;
    return {...sample(),render:{...ids,region:'body',at:at(),state:'blank',blankSince:0},after:binding()};
  },{screenshots:false});
  const result=await device.observeWebView({...check(),region:'body',blankLimitMs:1});
  assert.equal(allow,false);
  assert.equal(result.target,'visible');
  assert.equal(result.render,'unknown');
  assert.equal(result.display,'unverified');
});

test('reader errors are redacted, timeouts quarantine a non-cancellable reader',async t=>{
  let finish,signal;
  const {device}=await phone(t,async input=>{
    if(!signal){signal=input.signal;throw Error('secret');}
    signal=input.signal;
    await new Promise(resolve=>{finish=resolve;});
    return sample();
  });
  assert.deepEqual(await device.observeWebView(check()),{native:{state:'stable',webViews:1},status:'unavailable'});
  const keepAlive=setTimeout(()=>finish?.(),2000);
  try{
    assert.equal((await device.observeWebView({...check(),timeoutMs:20})).status,'timeout');
    assert.equal(signal.aborted,true);
    await assert.rejects(device.snapshot(),/DEVICE_BUSY/);
  }finally{clearTimeout(keepAlive);finish?.();}
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await device.snapshot(),tree);
});

test('local Playwright iframe exposes real DOM visibility and occlusion, without a phone or network',
  {skip:!process.env.TESTLAB_FRAME_BROWSER},async t=>{
    const {chromium}=await import('@playwright/test');
    const browser=await chromium.launch({executablePath:process.env.TESTLAB_FRAME_BROWSER,headless:true});
    t.after(()=>browser.close());
    const page=await browser.newPage({offline:true});
    await page.setContent(`<iframe name="main" srcdoc="<button>Target</button>"></iframe>`);
    const frame=page.frame({name:'main'});
    const {device}=await phone(t,async()=>{
      const observe=()=>({...binding(),frame:frame.name(),unique:page.frames().filter(f=>f.name()==='main').length===1});
      const before=observe();
      const dom=await frame.getByRole('button').evaluate(node=>{
        const box=node.getBoundingClientRect();
        const top=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);
        return {readyState:document.readyState,target:node.contains(top)?'visible':'covered'};
      });
      return {before,dom,after:observe()};
    });
    assert.equal((await device.observeWebView(check())).target,'visible');
    await frame.addStyleTag({content:'body::after{content:"";position:fixed;inset:0;background:white}'});
    assert.equal((await device.observeWebView(check())).target,'covered');
  });
