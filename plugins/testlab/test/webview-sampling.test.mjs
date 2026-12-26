import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {writeFile} from 'node:fs/promises';
import {crc32,deflateSync} from 'node:zlib';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {openDevice}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
const app='fixture.app';
const view={index:1,type:'android.webkit.WebView',packageName:app,rect:{x:0,y:1,width:2,height:1}};
const current={appId:app,viewport:{width:2,height:2},nodes:[view]};
const check={samePage:t=>t.nodes[0].index===1,timeoutMs:3000};

function chunk(name,data=Buffer.alloc(0)){
  const b=Buffer.alloc(data.length+12);
  b.writeUInt32BE(data.length);
  b.write(name,4);
  data.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}
function frame(value=255){
  const header=Buffer.alloc(13);
  header.writeUInt32BE(2);
  header.writeUInt32BE(2,4);
  header[8]=8;header[9]=2;
  const raw=Buffer.from([0,0,0,0,0,0,0,0,value,255,255,255,255,255]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(raw)),chunk('IEND')]);
}

async function phone(t,{screenshots=true,snapshot=()=>current,image=()=>frame()}={}){
  let shots=0,reads=0,writes=0;
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}},
    capture:{snapshot:async()=>snapshot(++reads),screenshot:async({path})=>writeFile(path,await image(++shots))},
    interactions:{press:async()=>writes++},command:{back:async()=>writes++},
  })};
  const device=await openDevice({platform:'android',app,serial:'fixture',sdk,dialogs:[],screenshots});
  t.after(async()=>{await device.close();assert.equal(writes,0);});
  return {device,shots:()=>shots,reads:()=>reads};
}

test('sample only the nested visible region, with independent, bounded spacing',async t=>{
  const nested={...current,nodes:[view,{...view,parentIndex:1,index:2}]};
  const {device,shots}=await phone(t,{snapshot:()=>nested});
  const result=await device.sampleWebView(check);
  assert.deepEqual(result,{status:'repeated-white',samples:2,whiteSamples:2,spanMs:result.spanMs});
  assert.ok(result.spanMs>=500);
  assert.equal(shots(),2);
});

test('a nonwhite first frame ends immediately, white then nonwhite is a change',async t=>{
  for(const startWhite of [false,true]){
    const {device,shots}=await phone(t,{image:i=>frame(startWhite&&i===1?255:254)});
    const result=await device.sampleWebView(check);
    assert.equal(result.status,startWhite?'changed':'content-sample');
    assert.equal(shots(),startWhite?2:1);
  }
});

test('loading, ambiguous, covered, background and stale pages cannot supply white evidence',async t=>{
  let tree;
  const {device,shots}=await phone(t,{snapshot:()=>tree});
  tree={...current,postGestureOutcome:'loading'};
  assert.equal((await device.sampleWebView(check)).status,'loading');
  for(const extra of [{appId:'other'},{foreground:false},{locked:true},{truncated:true},{visibility:{partial:true}},
    {viewport:undefined},{postGestureOutcome:'unsettled'},{nodes:[view,{...view,index:2}]},
    {nodes:[view,{index:2,type:'android.widget.ImageView',rect:view.rect}]},
    {nodes:[view,{index:2,parentIndex:9,inputMethodWindow:true,rect:view.rect}]},
    {nodes:[view,{...view,index:2,parentIndex:1,rect:{...view.rect,width:1}}]},
    {nodes:[{...view,interactionBlocked:'covered'}]},{nodes:[view,{type:'Dialog'}]},
    {keyboard:{frame:{x:1,y:1,width:2,height:1}}},{appId:null,nodes:[{...view,packageName:null}]}]){
    tree={...current,...extra};
    assert.equal((await device.sampleWebView(check)).status,'unbound',JSON.stringify(extra));
  }
  tree=current;
  assert.equal((await device.sampleWebView({samePage:()=>false})).status,'unbound');
  assert.equal(shots(),0);
  const switched=await phone(t,{snapshot:i=>i===1?current:{...current,nodes:[{...view,label:'elsewhere'}]}});
  assert.deepEqual(await switched.device.sampleWebView(check),{status:'unbound',samples:0,whiteSamples:0,spanMs:0});
});

test('disabled, failure-only and sensitive policies take no diagnostic screenshots',async t=>{
  for(const screenshots of [false,'failures']){
    const {device,shots,reads}=await phone(t,{screenshots});
    assert.equal((await device.sampleWebView(check)).status,'unavailable');
    assert.equal(shots()+reads(),0);
  }
  const key=Symbol.for('testlab.mobile.evidence');
  const events=[];
  let blocked=true;
  globalThis[key]={blocked:()=>blocked,register:()=>()=>{},webView:async e=>events.push(e)};
  try{
    const {device,shots}=await phone(t,{image:()=>frame(0)});
    assert.equal((await device.sampleWebView(check)).status,'unavailable');
    assert.equal(shots(),0);
    blocked=false;
    const summary=await device.sampleWebView(check);
    assert.equal(summary.status,'content-sample');
    assert.deepEqual(events.at(-1),{status:'content-sample',samples:1,whiteSamples:0,spanMs:0});
  }finally{delete globalThis[key];}
});

test('timeout quarantines an unresponsive driver, without replay or parallel gestures',async t=>{
  let release;
  const held=new Promise(r=>{release=r;});
  const {device,shots}=await phone(t,{image:()=>held});
  try{
    const work=device.sampleWebView({...check,timeoutMs:90});
    await assert.rejects(device.back(),/DEVICE_BUSY/);
    await assert.rejects(device.sampleWebView(check),/DEVICE_BUSY/);
    const result=await work;
    assert.equal(result.status,'timeout');
    await assert.rejects(device.snapshot(),/DEVICE_BUSY/);
    assert.equal(shots(),1);
  }finally{release(frame());}
});

test('unreadable images and incompatible coordinate systems do not imply white',async t=>{
  const {device}=await phone(t,{image:()=>Buffer.from('not a PNG')});
  assert.equal((await device.sampleWebView(check)).status,'unknown');
  const mismatch=await phone(t,{snapshot:()=>({...current,viewport:{width:2,height:4}})});
  assert.equal((await mismatch.device.sampleWebView(check)).status,'unknown');
  const failed=await phone(t,{image:()=>{throw Error('do not forward');}});
  assert.equal((await failed.device.sampleWebView(check)).status,'unavailable');
});

test('a diagnostic cannot extend its budget to complete a pair or change the business check',async t=>{
  const {device,shots}=await phone(t);
  const result=await device.sampleWebView({...check,timeoutMs:400});
  assert.deepEqual(result,{status:'timeout',samples:0,whiteSamples:0,spanMs:0});
  assert.equal(shots(),1);
  await assert.rejects(device.waitUntil(()=>false,{timeoutMs:80,intervalMs:20}),{code:'WAIT_TIMEOUT'});
});
