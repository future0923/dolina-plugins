import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {copyFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const {stateReview}=await import(pathToFileURL(join(dist,'workflow.mjs')));
const {probeSharedPolicy,probeSharedFlow}=await import(pathToFileURL(join(dist,'state-probe.mjs')));
const readers={one:t=>t.loggedIn?{count:t.complete?t.total:null}:{guest:true},
  two:t=>t.user?{count:t.loaded?t.rows.length:null}:{guest:true}};
const decide=(goal,facts)=>{
  if(facts.guest)return goal==='guest'?'stay':'sign-in';
  if(facts.count==null)return 'observe';
  if(goal==='view')return 'view';
  return facts.count===2?'check-limit':facts.count?'check-existing':'check-empty';
};
function sample(goal,count,expected){
  const loggedIn=count!==undefined,complete=count!==null;
  return {goal,expected,facts:loggedIn?{count}:{guest:true},frames:{
    one:{loggedIn,complete,total:count},two:{user:loggedIn,loaded:complete,rows:Array(count??0).fill('private')}
  }};
}
const cases=[sample('guest',undefined,'stay'),sample('add',undefined,'sign-in'),sample('add',null,'observe'),
  sample('add',0,'check-empty'),sample('add',1,'check-existing'),sample('add',2,'check-limit'),sample('view',2,'view')];

test('shared policy compares both readers to independent facts before choosing a path',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'tl-policy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const candidate={flowId:'alternative',platform:'ios',title:'private-peer-title'};
  const plan=stateReview({scope:'flow',coverage:'partial',peerReview:{candidates:[candidate]},items:[{probe:'late-ready'}]});
  assert.deepEqual(plan.compare,[{flowId:'alternative',platform:'ios'}]);
  assert.doesNotMatch(JSON.stringify(plan),/private-peer-title/);
  assert.equal(stateReview({scope:'suite'}),undefined);
  assert.equal(stateReview({coverage:'unavailable'}),undefined);
  const copy=join(dir,'policy.mjs');
  copyFileSync(plan.probeFile,copy);
  const probe=await import(pathToFileURL(copy));
  assert.deepEqual(await probe.probeSharedPolicy({readers,decide,cases}),{samples:7,readers:2,checked:14});
});

test('one flow preserves guest intent, checks capacity before mutation and reads back uncertain changes',async()=>{
  const step=(action,reply,...args)=>({action,reply,args});
  const flow=async(goal,phone)=>{
    let state=await phone.read();
    if(state.guest){
      if(goal==='browse')return 'guest';
      await phone.login();
      state=await phone.read();
      if(state.guest)return 'blocked';
    }
    if(!state.complete)return 'observe';
    if(state.count>=state.capacity)return await phone.checkLimit()?'full':'failure';
    await phone.add('new');
    return await phone.contains('new')?'added':'pending';
  };
  const guest=step('read',{guest:true});
  const read=count=>step('read',{complete:true,count,capacity:2});
  const add=step('add','unknown','new');
  const cases=[
    {goal:'browse',steps:[guest],expected:'guest'},
    {goal:'add',steps:[guest,step('login'),guest],expected:'blocked'},
    {goal:'add',steps:[guest,step('login'),read(0),add,step('contains',true,'new')],expected:'added'},
    {goal:'add',steps:[read(1),add,step('contains',false,'new')],expected:'pending'},
    {goal:'add',steps:[read(2),step('checkLimit',true)],expected:'full'},
    {goal:'add',steps:[step('read',{complete:false})],expected:'observe'}
  ];
  assert.deepEqual(await probeSharedFlow({flow,cases}),{samples:6,actions:15});
  const run=fn=>probeSharedFlow({flow:fn,cases:[cases[4]]});
  await assert.rejects(run(async(g,p)=>{try{await p.remove('private')}catch{}return flow(g,p)}),/UNEXPECTED/);
  await assert.rejects(run(async()=> 'full'),/MISSING/);
  await assert.rejects(run(async(g,p)=>{await flow(g,p);return 'added'}),/RESULT/);
  await assert.rejects(run(async()=>{throw Error('private')}),{message:'FLOW_PROBE_ERROR · sample 0 / step 0'});
});
test('reject missing, incomplete, divergent and jointly wrong policies without disclosing inputs',async()=>{
  const run=extra=>probeSharedPolicy({readers,decide,cases,...extra});
  await assert.rejects(run({readers:{one:readers.one}}),/INVALID/);
  await assert.rejects(run({cases:[{...cases[0],frames:{one:{}}}]}),/INVALID/);
  await assert.rejects(run({readers:{...readers,two:t=>t.loaded?readers.two(t):{count:0}}}),/FACTS · sample 2/);
  await assert.rejects(run({decide:(g,f)=>f.count===2?'delete':decide(g,f)}),/DECISION · sample 5/);
  await assert.rejects(run({decide:()=>{throw Error('private')}}),{message:'STATE_PROBE_DECIDE · sample 0 / reader 0'});
});
