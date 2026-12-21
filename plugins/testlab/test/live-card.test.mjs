import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Runs} from '../packages/plugin/dist/runs.mjs';

async function session(t, params) {
  const dir=await mkdtemp(join(tmpdir(),'testlab-live-card-'));
  const service=new Runs(dir, join(dir,'data'));
  t.after(async()=>{service.db.close();await rm(dir,{recursive:true,force:true});});
  const id=randomUUID();
  service.db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,NULL)').run(
    id,randomUUID(),JSON.stringify(params),'running',process.pid,new Date().toISOString());
  return {service,id,emit:event=>service.append(id,event),read:()=>service.progress(id).progress};
}

test('live card projects active business steps, nested rules and device names without evidence bodies', async t=>{
  const {service,id,emit,read}=await session(t,{projects:['ios','android']});
  const first=()=>read().cases[0];
  const step=()=>first().attempts[0]?.steps[0];
  const action=(kind,details={})=>emit({kind,caseId:'a',attempt:0,...details});
  action('case.begin',{project:'ios',deviceLabel:'Test phone',title:'Checkout'});
  assert.equal(first().deviceLabel,'Test phone');
  action('step.begin',{stepId:'1',category:'test.step',title:'Checkout amount'});
  action('step.begin',{stepId:'2',category:'pw:api',title:'Private internal operation'});
  assert.equal(step().title,'Checkout amount');
  action('step.end',{stepId:'2'});
  action('step.begin',{stepId:'3',category:'test.step',title:'Discount'});
  action('step.end',{stepId:'4',evidenceStepId:'3',evidence:[
    {kind:'http',data:{request:'Private HTTP request'}},
    {kind:'check',data:{rule:'DISCOUNT',expected:10,actual:9,other:'Private context'}}
  ]});
  assert.deepEqual(step().evidence,[{kind:'check',data:{rule:'DISCOUNT'}}]);
  assert.doesNotMatch(JSON.stringify(read()), /Private|actual|expected/);
  assert.equal(first().attempts[0].steps.length,1);
  action('step.end',{stepId:'3'});
  assert.equal(step().title,'Checkout amount');
  action('case.end',{outcome:'unexpected'});
  assert.equal(first().attempts.length,0);
  assert.equal(read().summary.failed,1);
  action('case.begin',{attempt:1,project:'ios',title:'Checkout',deviceLabel:'Test phone'});
  action('step.begin',{title:'Stale step',category:'test.step',stepId:'5'});
  assert.equal(step(),undefined);
  action('step.begin',{attempt:1,title:'New step',category:'test.step',stepId:'6'});
  assert.equal(step().title,'New step');
  emit({kind:'case.begin',caseId:'b',project:'android',title:'Second device'});
  emit({kind:'step.begin',caseId:'b',category:'test.step',title:'Second step',stepId:'7'});
  assert.equal(read().cases[1].attempts[0].steps[0].title,'Second step');
  assert.equal(step().title,'New step');
  service.progressCache.clear();
  assert.equal(step().title,'New step');
  action('case.end',{attempt:1,outcome:'expected'});
  assert.equal(read().summary.passed,1);
  service.finish(id,'passed');
  assert.equal(read(),undefined);
  assert.equal(service.progressCache.has(id),false);
});

test('live source receipts expose only completed installs and omit commands, local paths and device ids',async t=>{
  const source={app:'App',revision:'main',commit:'112233',repository:'/private/example',platforms:{ios:{command:['private command']}}};
  const {emit,read}=await session(t,{projects:['ios','android'],source});
  assert.deepEqual(read().run.source.builds,[]);
  emit({kind:'source.install',platform:'ios',commit:'112233',repository:'mobile',revision:'main',device:'private serial'});
  emit({kind:'run.phase',phase:'building',title:'android · main · 44cc'});
  const progress=read();
  assert.equal(progress.phaseTitle,'android · main · 44cc');
  assert.deepEqual(progress.run.source.builds,[{platform:'ios',commit:'112233',repository:'mobile',revision:'main'}]);
  assert.doesNotMatch(JSON.stringify(progress),/private/);
});

test('a queued card names a local occupying run but does not leak serials or invent external owners',async t=>{
  const {service,id,read}=await session(t,{projects:['ios']});
  const key='ios:private-serial';
  service.db.prepare("UPDATE runs SET state='queued' WHERE id=?").run(id);
  service.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,1)').run(key,JSON.stringify({name:'Test Phone'}));
  service.waiting.set(id,{deviceIds:[key]});
  service.active.set('01234567-hidden-run',{deviceIds:[key]});
  assert.equal(read().queuePosition,1);
  assert.equal(read().phaseTitle,'Test Phone 正被运行 01234567 占用，等待设备释放。');
  assert.equal(service.report(id).phaseTitle,read().phaseTitle);
  service.active.clear();
  assert.equal(read().phaseTitle,undefined);
  service.capacity=1;
  service.active.set('00000000-other',{deviceIds:[]});
  assert.match(read().phaseTitle,/并发上限/);
  service.waiting.clear();
  assert.equal(read().phaseTitle,undefined);
});
