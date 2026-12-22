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

test('two lanes advance independently, expose only image references and rebuild after a cold open',async t=>{
  const {service,emit,read}=await session(t,{projects:['android','ios']});
  for(const project of ['android','ios']){
    const action={caseId:project,project,title:'example'};
    emit({...action,kind:'case.begin'});
    for(let i=0;i<(project==='ios'?3:2);i++){
      const stepId=project+i;
      emit({...action,kind:'step.begin',category:'test.step',stepId,title:stepId});
      if(i===0)emit({...action,kind:'artifact',stepId,name:'picture.png',contentType:'image/png',body:Buffer.from('frame').toString('base64')});
      emit({...action,kind:'step.end',stepId});
    }
  }
  for(let i=0;i<2;i++){
    const p=read();
    assert.deepEqual(p.cases.map(c=>[c.stepCount,c.lastStep,c.frames[0].title]),[[2,'android1','android0'],[3,'ios2','ios0']]);
    assert.doesNotMatch(JSON.stringify(p),/ZnJhbWU=/);
    service.progressCache.clear();
  }
});

test('history respects case, purpose, team, time, origin and environment',async t=>{
  const params={projects:['ios'],grep:'@demo',environment:'local',purpose:'debug'};
  const {service,id}=await session(t,params);
  const origin=randomUUID();
  const tag=(run,conversation)=>service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(run,conversation);
  tag(id,origin);
  const add=(patch,conversation=origin,at=0)=>{
    const run=randomUUID();
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(run,run,JSON.stringify({...params,...patch}),'failed',1,new Date(at).toISOString(),new Date(at+1).toISOString());
    tag(run,conversation);
    return run;
  };
  const previous=add({projects:['android'],catalogKey:'old'});
  add({purpose:'regression'});add({team:{scope:'x'}});add({grep:'@other'});add({environment:'different'});
  add({},randomUUID());add({},origin,Date.now()+3600000);
  assert.deepEqual(service.debugHistory(id).map(r=>r.runId),[id,previous]);
});

test('step colours survive title eviction, nested steps, retries and cold reads',async t=>{
  const {service,emit,read}=await session(t,{projects:['android']});
  const send=(kind,stepId,extra={})=>emit({kind,stepId,caseId:'a',title:'Step',project:'android',category:'test.step',...extra});
  send('case.begin',undefined,{plannedSteps:140});
  send('step.begin','outer');
  for(let i=1;i<=130;i++){
    send('step.begin',String(i));
    send('step.end',String(i),{skipped:i===3,error:i===4?'failed':undefined});
  }
  assert.equal(read().cases[0].stepStates[0],'running');
  send('step.end','outer',{durationMs:0});
  for(let i=0;i<2;i++){
    const item=read().cases[0];
    assert.equal(item.trace.length,128);
    assert.equal(item.stepStates.length,131);
    assert.equal(item.plannedSteps,140);
    assert.deepEqual(item.stepStates.slice(0,5),['passed','passed','passed','skipped','failed']);
    service.progressCache.clear();
  }
  send('case.end',undefined,{outcome:'unexpected'});
  send('case.begin',undefined,{attempt:1});
  send('step.begin','again',{attempt:1});
  assert.deepEqual(read().cases[0].stepStates,['running']);
  assert.equal(read().cases[0].plannedSteps,undefined);
});

test('a declared step count reaches the live card and the stored report without using case totals',async t=>{
  const {default:Reporter}=await import('../packages/plugin/dist/reporter.mjs');
  const {service,id,emit,read}=await session(t,{projects:['ios']});
  const reporter=new Reporter();
  reporter.root='/fixture';
  reporter.emit=(kind,data)=>emit({kind,...data});
  const project=()=>({name:'ios'});
  for(const [name,count] of [['fixed','24'],['dynamic','unknown']]){
    reporter.onTestBegin({id:name,title:name,parent:{project},location:{file:'/fixture/tests.ts',line:1},
      annotations:[{type:'testlab.steps',description:count}]},{retry:0,startTime:new Date()});
  }
  assert.deepEqual(read().cases.map(c=>c.plannedSteps),[24,undefined]);
  assert.deepEqual(service.report(id).cases.map(c=>c.plannedSteps),[24,undefined]);
});

test('standalone evidence contributes one cell while attached evidence shares its owner',async t=>{
  const {emit,read}=await session(t,{projects:['ios']});
  const send=(kind,stepId,extra={})=>emit({kind,caseId:'a',stepId,project:'ios',title:'flow',...extra});
  const evidence=[{kind:'observe',data:{label:'state',value:'private body'}}];
  send('case.begin');
  send('step.begin','1',{category:'test.attach'});
  send('step.end','1',{evidence,durationMs:0});
  send('step.begin','2',{category:'test.step'});
  send('step.begin','3',{category:'test.attach'});
  send('step.end','3',{evidence,evidenceStepId:'2'});
  assert.deepEqual(read().cases[0].stepStates,['passed','running']);
  assert.doesNotMatch(JSON.stringify(read()),/private body/);
});

test('opening history projects each platform separately, drops old attempts and excludes private evidence',async t=>{
  const {id,service,emit}=await session(t,{purpose:'debug',grep:'checkout',projects:['android','ios']});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(id,randomUUID());
  for(const project of ['ios','android']){
    const send=(kind,props={})=>emit({kind,caseId:project,project,title:'Example',...props});
    send('case.begin');
    send('step.begin',{category:'test.step',title:'Open',stepId:'1'});
    send('step.end',{stepId:'1',durationMs:1});
    if(project==='ios'){
      send('step.begin',{category:'test.step',title:'Confirm',stepId:'2'});
      send('step.end',{stepId:'2',error:'private error'});
      send('case.end',{outcome:'unexpected'});
    }else send('case.end',{outcome:'expected'});
  }
  assert.equal(service.debugHistory(id)[0].lanes,undefined);
  const [entry]=service.debugHistory(id,true);
  assert.deepEqual(entry.lanes,[{project:'ios',steps:2,state:'failed',failure:{step:2,title:'Confirm'}},
    {project:'android',steps:1,state:'passed'}]);
  assert.doesNotMatch(JSON.stringify(entry),/private error/);
  const retry={caseId:'ios',attempt:1,project:'ios',title:'Retry'};
  emit({...retry,kind:'case.begin'});
  emit({...retry,kind:'step.begin',category:'test.step',stepId:'3'});
  emit({...retry,kind:'step.end',stepId:'3',durationMs:0});
  emit({...retry,kind:'case.end',outcome:'expected'});
  assert.deepEqual(service.debugHistory(id,true)[0].lanes[0],{project:'ios',steps:1,state:'passed'});
});
