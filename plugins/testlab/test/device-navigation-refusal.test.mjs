import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const kit=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','templates/project/kit');
const {openDevice}=await import(pathToFileURL(kit+'/device.mjs'));
const app='sample.app';
const source=n=>({appId:app,nodes:[{index:1,type:'Button',identifier:'route',label:'private row',
  enabled:true,hittable:true,pid:8,ref:'frame'+n,rect:{x:12,y:22,width:80,height:30}}]});
const destination={appId:app,nodes:[{identifier:'destination'}]};
const checks={navigation:true,timeoutMs:1200,intervalMs:250,
  before:t=>t.nodes[0]?.identifier==='route',after:t=>t.nodes[0]?.identifier==='destination'};
const refusal=(reason='target_covered',dispatched='no')=>Object.assign(Error('private driver text'),{
  details:{reason,dispatched,hint:'private target'}
});
const disconnect=()=>{throw Object.assign(Error('private endpoint'),{code:'ECONNRESET'});};

async function fixture(t,platform,{read,press}={}){
  const events=[],notes=[],refs=[];
  const key=Symbol.for('testlab.mobile.evidence'),old=globalThis[key];
  let stopped=false,reads=0;
  globalThis[key]={register:()=>()=>{},note:(...args)=>notes.push(args),
    assertActive(){if(stopped)throw Error('stopped');},auditDevice:e=>events.push(e)};
  t.after(()=>{if(old===undefined)delete globalThis[key];else globalThis[key]=old;});
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{},close:async()=>{}},sessions:{close:async()=>{}},
    capture:{snapshot:async()=>{reads++;return read?read(reads,refs.length):refs.length<2?source(reads):destination;}},
    interactions:{press:async({ref})=>{refs.push(ref);if(press)return press(refs.length);
      if(refs.length===1)throw refusal();}}
  })};
  const device=await openDevice({sdk,platform,serial:'fixture',app});
  t.after(()=>device.close());
  return {tap:(options={})=>device.tapVerified('route',{...checks,...options}),
    events,notes,refs,stop:()=>{stopped=true;},reads:()=>reads};
}

for(const platform of ['ios','android']){
  test(platform+' only retries a refused navigation on two matching fresh frames',async t=>{
    const times=[];
    const f=await fixture(t,platform,{press:n=>{
      times.push(performance.now());
      if(n===1)throw refusal(platform==='ios'?'target_not_hittable':'target_covered');
    }});
    assert.equal(await f.tap(),destination);
    assert.ok(times[1]-times[0]>=250);
    assert.ok(f.reads()>=4);
    assert.deepEqual(f.refs,['@frame1','@frame'+(f.reads()-1)]);
    assert.deepEqual(f.events.filter(e=>e.kind==='tap').map(e=>e.phase),['start','blocked','start','done']);
    assert.ok(f.notes.some(n=>n[3]==='navigation-refused'&&n[0].includes('未派发')));
    assert.doesNotMatch(JSON.stringify(f.notes),/private|frame/);
  });
  test(platform+' no repeated tap for writes or unknown dispatch',async t=>{
    let mode='write';
    const f=await fixture(t,platform,{read:(n,count)=>count>1?destination:source(n),
      press:()=>{throw refusal('target_covered',mode==='write'?'no':'unknown');}});
    await assert.rejects(f.tap({navigation:false}),/ACTION_BLOCKED/);
    assert.equal(f.reads(),1);
    mode='unknown';
    assert.equal(await f.tap({intervalMs:10}),destination);
    assert.equal(f.refs.length,2);
    assert.ok(!f.notes.some(n=>n[3]==='navigation-refused'));
  });
  test(platform+' never issues a third request and records the first refusal',async t=>{
    const f=await fixture(t,platform,{press:n=>{throw refusal(n===1?'target_covered':'target_not_hittable');}});
    await assert.rejects(f.tap(),e=>e.code==='ACTION_BLOCKED'&&e.targetDispatch==='not-started'&&
      e.readTiming.navigationRefusal==='target_covered'&&!e.message.includes('private'));
    assert.equal(f.refs.length,2);
  });
}
test('identity, page, receiver, dialog and foreground changes permanently cancel redispatch',async t=>{
  let change;
  const f=await fixture(t,'ios',{read:n=>{const tree=source(n);if(change&&n===change.at)change.edit(tree);return tree;},
    press:()=>{throw refusal();}});
  for(const edit of [
    tree=>tree.appId='other',tree=>tree.foreground=false,tree=>tree.busy=true,tree=>tree.truncated=true,
    tree=>tree.keyboard={frame:{}},tree=>tree.nodes[0].label='other',tree=>tree.nodes[0].pid++,
    tree=>tree.nodes[0].parentIndex=7,tree=>tree.nodes[0].enabled=false,
    tree=>tree.nodes.push({type:'Alert'}),tree=>tree.nodes.push({type:'WebView'}),
    tree=>tree.nodes.push({...tree.nodes[0],identifier:'another'}),tree=>tree.nodes[0].identifier='destination'
  ]){
    const attempts=f.refs.length;
    change={edit,at:f.reads()+3};
    await assert.rejects(f.tap({intervalMs:10}),{code:'ACTION_BLOCKED',targetDispatch:'not-started'});
    assert.equal(f.refs.length,attempts+1);
  }
  change=undefined;
  for(const predicate of ['before','after']){
    const at=f.reads()+1;
    const count=f.refs.length;
    await assert.rejects(f.tap({[predicate]:()=>(f.reads()===at)===(predicate==='before')}),{code:'ACTION_BLOCKED'});
    assert.equal(f.refs.length,count+1);
  }
});
test('a transient hit-test failure resets stability; only a new unblocked frame can dispatch',async t=>{
  const f=await fixture(t,'ios',{read:(n,count)=>{
    if(count===2)return destination;
    const tree=source(n);
    if(n===2)tree.nodes[0].hittable=false;
    if(n===4)tree.nodes[0].interactionBlocked='covered';
    return tree;
  }});
  assert.equal(await f.tap({timeoutMs:2000,intervalMs:125}),destination);
  assert.ok(f.reads()>=8);
  assert.deepEqual(f.refs,['@frame1','@frame'+(f.reads()-1)]);
});
test('a persistently obstructed receiver gets no second press',async t=>{
  const f=await fixture(t,'android',{read:n=>{
    const tree=source(n);
    if(n>1)tree.nodes[0].coveredBy=2;
    return tree;
  }});
  await assert.rejects(f.tap({timeoutMs:340,intervalMs:100}),{code:'ACTION_BLOCKED'});
  assert.ok(f.reads()>2);
  assert.equal(f.refs.length,1);
});
test('only the two specific refusal reasons are eligible; cancellation and other errors fail closed',async t=>{
  let problem;
  const f=await fixture(t,'android',{read:n=>source(n),press:()=>{throw problem;}});
  for(problem of [refusal('ref_not_found'),refusal('target_disabled'),refusal('target_still_moving'),
    refusal('covered_by_interactive_descendants'),Object.assign(refusal(),{name:'AbortError'})]){
    const count=f.reads();
    await assert.rejects(f.tap(),/ACTION_BLOCKED/);
    assert.equal(f.reads(),count+1);
  }
});
test('stopping during the second observation prevents a new gesture',async t=>{
  const f=await fixture(t,'ios',{read:n=>{if(n===3)f.stop();return source(n);}});
  await assert.rejects(f.tap({intervalMs:10}),{code:'DEVICE_STOPPED'});
  assert.equal(f.refs.length,1);
});
test('the refresh cannot extend the first deadline',async t=>{
  const f=await fixture(t,'android',{read:n=>source(n)});
  await assert.rejects(f.tap({timeoutMs:50,intervalMs:100}),{code:'ACTION_BLOCKED'});
  assert.equal(f.refs.length,1);
});
for(const phase of ['before','recheck','after']){
  test('private snapshot failure is classified during '+phase,async t=>{
    const f=await fixture(t,'ios',{read:n=>phase==='before'||n>1?disconnect():source(n),
      press:()=>{if(phase==='recheck')throw refusal();}});
    await assert.rejects(f.tap(),e=>{
      assert.equal(e.code,{before:'READ_FAILED',recheck:'ACTION_BLOCKED',after:'ACTION_UNCERTAIN'}[phase]);
      assert.equal(e.readTiming.failure,'disconnected');
      assert.equal(e.readTiming.failurePhase,phase);
      assert.doesNotMatch(e.message+JSON.stringify(e)+String(e.cause),/private/);
      return true;
    });
    assert.equal(f.refs.length,phase==='before'?0:1);
  });
}
