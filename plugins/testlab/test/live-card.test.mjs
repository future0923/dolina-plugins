import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const dist=process.env.TESTLAB_STAGED_PLUGIN
  ?pathToFileURL(join(process.env.TESTLAB_STAGED_PLUGIN,'dist')+'/'):new URL('../packages/plugin/dist/',import.meta.url);
const {Runs}=await import(new URL('runs.mjs',dist));
const {briefReport}=await import(new URL('workflow.mjs',dist));
const {sharedReport}=await import(new URL('team-report.mjs',dist));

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

test('device display is per run and platform, survives driver updates, source install and live cache eviction',async t=>{
  const spec={appId:'org.example.app',revision:'main',commit:'c'.repeat(40)};
  const {service,id,emit,read}=await session(t,{projects:['ios','android','api'],source:{app:'test',platforms:{android:spec}}});
  emit({kind:'device.target',platform:'android',device:'private-avd',deviceLabel:'Pixel 7',deviceKind:'emulator'});
  emit({kind:'device.target',platform:'ios',device:'private-udid',deviceLabel:'iPhone 16',deviceKind:'device'});
  assert.equal(read().cases.length,0);
  emit({kind:'device.target',platform:'ios',device:'private-udid',snapshot:'verified'});
  emit({kind:'source.install',platform:'android',device:'emulator-5554',...spec,version:'1.0 (23)',sha256:'a'.repeat(64)});
  emit({kind:'case.begin',caseId:'a',project:'android',deviceLabel:'private-avd'});
  emit({kind:'case.begin',caseId:'b',project:'ios',deviceKind:'simulator'});
  emit({kind:'case.begin',caseId:'c',project:'android',deviceLabel:'Checkout phone'});
  emit({kind:'case.begin',caseId:'d',project:'api'});
  const verify=({cases})=>assert.deepEqual(cases.map(c=>[c.deviceLabel,c.deviceKind]),
    [['Pixel 7','emulator'],['iPhone 16','device'],['Checkout phone','emulator'],[undefined,undefined]]);
  verify(read());
  service.progressCache.clear();
  verify(read());
  assert.doesNotMatch(JSON.stringify(read()),/private-|emulator-5554/);
  service.finish(id,'passed');
  const report=service.report(id);
  verify(report);
  assert.equal(report.run.targets.android.deviceLabel,'Pixel 7');
  assert.equal(report.run.targets.android.revisionVerified,true);
  assert.equal(report.run.targets.android.device,'private-avd');
  assert.equal(report.run.targets.android.sha256,'a'.repeat(64));
  assert.doesNotMatch(JSON.stringify(sharedReport(report,{})),/deviceKind|deviceLabel|Checkout phone|iPhone|Pixel|private-|emulator-5554/);
});

test('only installed app scope can pass without the selected source receipt',async t=>{
  for(const mode of ['installed','legacy','missing','wrong','verified']){
    const spec={appId:'org.example.app',revision:'main',commit:'c'.repeat(40)};
    const target={platform:'ios',device:'sim',revisionVerified:false};
    const installed=mode==='installed'||mode==='legacy';
    const {service,id,emit}=await session(t,{projects:['ios'],requiredChecks:['Ready'],
      ...(installed?{appId:spec.appId}:{source:{app:'app',platforms:{ios:spec}}})});
    if(mode!=='missing')emit({kind:'device.target',...target,
      ...(mode==='legacy'?{requestedRevision:'main'}:{configuredRevision:'main'})});
    if(mode==='wrong'||mode==='verified')emit({kind:'source.install',platform:'ios',device:'sim',...spec,
      version:'1.0 (1)',sha256:'a'.repeat(64),commit:mode==='wrong'?'d'.repeat(40):spec.commit});
    emit({kind:'case.begin',caseId:'a',project:'ios'});
    emit({kind:'check',caseId:'a',data:{label:'Ready',actual:true,expected:true}});
    emit({kind:'case.end',caseId:'a',result:'passed',outcome:'expected'});
    service.finish(id,'passed');
    const {acceptance}=service.report(id);
    const eligible=mode==='installed'||mode==='verified';
    assert.equal(acceptance.fullRegression,eligible,mode);
    assert.deepEqual(acceptance.unverifiedRevisions,eligible?undefined:['ios'],mode);
  }
});

test('legacy reports never infer device type from an id or accept credentials as display labels',async t=>{
  const {service,id,emit,read}=await session(t,{projects:['ios','android']});
  emit({kind:'device.target',platform:'ios',device:'private-id'});
  for(const deviceLabel of ['private-id','00000000-1234567890ABCDEF','Bearer xyz','abc@example.org','emulator-5554']) {
    emit({kind:'case.begin',caseId:randomUUID(),project:'ios',deviceLabel});
  }
  emit({kind:'case.begin',caseId:'other',project:'android'});
  for(const {cases} of [read(),service.report(id)])for(const c of cases){
    assert.equal(c.deviceLabel,undefined);
    assert.equal(c.deviceKind,undefined);
  }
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

test('late and case images never borrow the last step, even after title eviction',async t=>{
  const {service,emit,read}=await session(t,{projects:['android']});
  const send=(kind,stepId,extra={})=>emit({caseId:'a',kind,stepId,...extra});
  send('case.begin',undefined,{title:'Case',project:'android'});
  const image={name:'capture.png',contentType:'image/png',body:Buffer.from('frame').toString('base64')};
  for(let i=1;i<=131;i++){
    send('step.begin',String(i),{title:'Step '+i,category:'test.step'});
    send('step.end',String(i));
    if(i===2)send('artifact','1',image);
  }
  send('artifact','129',image);
  send('artifact',undefined,image);
  for(let i=0;i<2;i++){
    const item=read().cases[0];
    assert.equal(item.frameCount,3);
    assert.deepEqual(item.frames.map(f=>[f.stepNumber,f.title]),[[1,'Step 1'],[129,'Step 129'],[undefined,'Case']]);
    service.progressCache.clear();
  }
});

test('named plans stay aligned across nested failures, retries, skipped phases, platforms and cold reads',async t=>{
  const {default:Reporter}=await import('../packages/plugin/dist/reporter.mjs');
  const {service,id,emit,read}=await session(t,{projects:['ios','android']});
  const reporter=new Reporter();
  reporter.root='/fixture';
  reporter.emit=(kind,data)=>emit({kind,...data});
  const begin=(project,titles,attempt=0)=>reporter.onTestBegin({
    id:project,title:'flow',parent:{project:()=>({name:project})},location:{file:'/fixture/tests.ts',line:1},
    annotations:[{type:'testlab.steps',description:JSON.stringify(titles)}]},{retry:attempt,startTime:new Date()});
  const titles=['Open','Login','Checkout','Save'];
  begin('ios',titles);
  begin('android',['Open','Save']);
  assert.deepEqual(read().cases.map(c=>c.plannedSteps),[4,2]);
  const verify=(states,ids)=>{
    service.progressCache.clear();
    for(const {cases} of [read(),service.report(id)]){
      assert.deepEqual(cases[0].stepPlan,titles.map((title,i)=>({
        title,state:states[i],...(ids[i]&&{stepId:ids[i]})
      })));
      assert.equal(cases[1].stepPlan.length,2);
      assert.ok(cases[1].stepPlan.every(s=>s.state==='pending'));
    }
  };
  verify(Array(4).fill('pending'),[]);
  const send=(kind,stepId,extra={})=>emit({kind,caseId:'ios',stepId,category:'test.step',...extra});
  send('step.begin','a',{title:'Open'});
  send('step.end','a');
  send('step.begin','b',{title:'Checkout'});
  send('step.begin','c',{title:'Save',parentId:'b'});
  send('step.end','c',{error:'nested failure'});
  verify(['passed','pending','running','pending'],['a',null,'b']);
  send('step.end','b',{error:'parent error'});
  send('case.end',undefined,{outcome:'unexpected',result:'failed'});
  verify(['passed','pending','failed','pending'],['a',null,'b']);
  begin('ios',titles,1);
  send('step.begin','late',{title:'Login',attempt:0});
  send('case.end',undefined,{outcome:'unexpected',attempt:0});
  const retry=service.report(id).cases[0];
  assert.equal(retry.result,undefined);
  assert.deepEqual(retry.attempts[1].steps,[]);
  send('step.begin','d',{title:'Open',attempt:1});
  send('step.end','d',{attempt:1,skipped:true});
  send('step.begin','e',{title:'Checkout',attempt:1});
  send('step.end','e',{attempt:1,error:'transient'});
  send('step.begin','f',{title:'Checkout',attempt:1});
  send('step.end','f',{attempt:1,durationMs:0});
  verify(['skipped','pending','passed','pending'],['d',null,'f']);
  send('step.begin','g',{title:'Save',attempt:1});
  send('case.end',undefined,{attempt:1,outcome:'unexpected',result:'timedOut'});
  verify(['skipped','pending','passed','failed'],['d',null,'f','g']);
});

test('live and brief observations count the same nine of twelve even if the enclosing case fails',async t=>{
  const requiredChecks=Array.from({length:12},(_,i)=>'Check '+i);
  const {service,id,emit,read}=await session(t,{projects:['android'],requiredChecks});
  const send=(kind,data)=>emit({kind,caseId:'a',project:'android',attempt:0,...data});
  const verify=matched=>{
    const report=service.report(id);
    for(const view of [read(),report,briefReport(report)]){
      assert.deepEqual(view.checkProgress.byProject.android,
        {required:12,matched,mismatched:0,incomplete:0,unobserved:12-matched});
      assert.equal(view.summary.passed,0);
      assert.doesNotMatch(JSON.stringify(view.checkProgress),/private/);
    }
    assert.equal(report.acceptance.fullRegression,false);
    assert.deepEqual(report.acceptance.missingChecks,requiredChecks);
  };
  verify(0);
  send('case.begin',{title:'Trip',plannedSteps:2,plannedStepTitles:['Prepare','Work']});
  send('step.begin',{category:'test.step',title:'Work',stepId:'work'});
  const observations=requiredChecks.slice(0,9).map(label=>({label,actual:{id:'private'},expected:{id:'private'}}));
  for(const [i,data] of observations.entries()){
    send('step.end',{stepId:'attach'+i,evidenceStepId:'work',evidence:[{kind:'check',data}]});
    verify(i+1);
  }
  assert.equal(service.report(id).cases[0].attempts[0].checks.length,0);
  send('step.end',{stepId:'work',error:'incomplete run'});
  for(const data of observations)send('check',{data});
  send('case.end',{result:'failed',outcome:'unexpected'});
  send('check',{data:{...observations[0],label:requiredChecks[9]}});
  verify(9);
  service.progressCache.clear();
  verify(9);
  assert.equal(read().summary.failed,1);
});

test('observations isolate platforms, conflicts, multiple cases and the most recent attempt',async t=>{
  const {service,id,emit,read}=await session(t,{projects:['ios','android'],requiredChecks:['A'],
    requiredChecksByProject:{android:['A','B','C','D']}});
  const send=(caseId,kind,data)=>emit({kind,caseId,attempt:0,...data});
  const verdict=(caseId,label,actual,attempt=0)=>send(caseId,'check',{attempt,data:{label,actual,expected:true}});
  for(const caseId of ['a','b','c'])send(caseId,'case.begin',{project:caseId==='a'?'ios':'android',title:'Flow'});
  verdict('a','A',true);
  verdict('b','A',false);
  verdict('c','A',true);
  verdict('b','B',true);
  verdict('b','C',true);
  verdict('c','C',undefined);
  verdict('b','Other',true);
  send('c','step.end',{stepId:'skip',skipped:true,evidence:[{kind:'check',data:{label:'D',actual:1,expected:1}}]});
  const verify=android=>{
    for(const view of [read(),briefReport(service.report(id))]){
      assert.deepEqual(view.checkProgress.byProject.ios,{required:1,matched:1,mismatched:0,incomplete:0,unobserved:0});
      assert.deepEqual(view.checkProgress.byProject.android,{required:4,...android});
    }
  };
  verify({matched:1,mismatched:1,incomplete:1,unobserved:1});
  send('b','case.end',{result:'failed',outcome:'unexpected'});
  send('b','case.begin',{attempt:1,project:'android',title:'Retry'});
  verdict('b','A',false,0);
  verdict('b','D',true,1);
  verify({matched:2,mismatched:0,incomplete:1,unobserved:1});
});

test('saved check plans stay pending before launch, follow evidence by platform and reset on retry',async t=>{
  const projects=['ios','android','api'];
  const {service,id,emit,read}=await session(t,{projects});
  const views=()=>[read(),service.report(id)];
  emit({kind:'run.stepPlans',projects,requiredChecks:['One','Two'],
    requiredChecksByProject:{android:['Two','Three'],ios:['Four']}});
  for(const view of views()) {
    assert.deepEqual(view.cases,[]);
    assert.equal(view.summary.total,0);
    assert.deepEqual(view.stepPlansByProject.android.map(s=>s.title),['One','Two','Three']);
    assert.deepEqual(view.stepPlansByProject.ios.map(s=>s.title),['One','Two','Four']);
    assert.ok(Object.values(view.stepPlansByProject).flat().every(s=>s.state==='pending'&&!s.stepId));
    assert.equal(view.stepPlanKindsByProject.android,'checks');
  }
  emit({kind:'run.begin',total:4,plannedByProject:{ios:1,android:1,api:2}});
  for(const view of views())assert.equal(view.stepPlansByProject.api,undefined);
  const send=(kind,data={})=>emit({kind,project:'ios',caseId:'ios',...data});
  for(const project of projects)send('case.begin',{caseId:project,project,title:'Flow'});
  send('step.begin',{title:'One',category:'test.step',stepId:'setup',atMs:100});
  for(const view of views()){
    assert.equal(view.cases[0].stepPlanKind,'checks');
    assert.equal(view.cases[0].stepPlan[0].state,'pending');
    assert.equal(view.cases[0].attempts[0].steps[0].atMs,100);
    assert.equal(view.cases[2].stepPlan,undefined);
  }
  send('step.begin',{title:'Nested',category:'test.step',stepId:'assert',parentId:'setup',atMs:120});
  send('step.end',{stepId:'attach',evidenceStepId:'assert',evidence:[
    {kind:'check',data:{label:'Two',actual:{n:1},expected:{n:1}}},
    {kind:'check',data:{label:'Other',actual:0,expected:0}}]});
  send('step.end',{stepId:'assert'});
  send('step.end',{stepId:'setup',error:'not a failed check'});
  send('check',{data:{label:'Two',actual:{n:1},expected:{n:1}}});
  send('check',{data:{label:'Four',actual:false,expected:true}});
  send('check',{data:{label:'Four',actual:true,expected:true}});
  send('case.end',{result:'failed',outcome:'unexpected'});
  service.progressCache.clear();
  for(const view of views()){
    assert.deepEqual(view.cases[0].stepPlan,[{title:'One',state:'pending'},
      {title:'Two',stepId:'assert',state:'passed'},{title:'Four',state:'failed'}]);
    assert.ok(view.cases[1].stepPlan.every(s=>s.state==='pending'));
  }
  assert.equal(read().cases[0].trace[1].atMs,120);
  send('case.begin',{attempt:1});
  send('check',{attempt:0,data:{label:'One',actual:true,expected:true}});
  send('check',{attempt:1,data:{label:'One',actual:true,expected:true}});
  for(const view of views())assert.deepEqual(view.cases[0].stepPlan.map(s=>s.state),['passed','pending','pending']);
});

test('parallel worker discoveries do not discard a companion platform plan before its case starts',async t=>{
  const projects=['ios','android'];
  const {service,id,emit,read}=await session(t,{projects});
  emit({kind:'run.stepPlans',projects,requiredChecks:['Common']});
  emit({kind:'run.begin',unitProject:'ios',total:1,plannedByProject:{ios:1},
    singlePlans:{ios:{plannedSteps:1,plannedStepTitles:['Open']}}});
  emit({kind:'run.begin',unitProject:'android',total:2,plannedByProject:{android:1,ios:1}});
  for(const view of [read(),service.report(id)]){
    assert.deepEqual(view.stepPlansByProject.ios,[{title:'Open',state:'pending'}]);
    assert.deepEqual(view.stepPlansByProject.android,[{title:'Common',state:'pending'}]);
    assert.deepEqual(view.stepPlanKindsByProject,{android:'checks'});
  }
});

test('runner declarations precede cases, take priority and do not backfill historic runs',async t=>{
  const {default:Reporter}=await import('../packages/plugin/dist/reporter.mjs');
  const {service,id,emit,read}=await session(t,{projects:['api','web'],requiredChecks:['Legacy']});
  const reporter=new Reporter();
  reporter.emit=(kind,data)=>emit({kind,...data});
  const entry=(project,titles)=>({id:project,parent:{project:()=>({name:project})},location:{file:'/fixture/tests.ts',line:1},
    annotations:titles?[{type:'testlab.steps',description:JSON.stringify(titles)}]:[]});
  const tests=[entry('api',['Open','Close']),entry('web')];
  reporter.onBegin({rootDir:'/fixture',projects:[]},{allTests:()=>tests});
  for(const view of [read(),service.report(id)]){
    assert.deepEqual(view.stepPlansByProject.api.map(s=>s.title),['Open','Close']);
    assert.equal(view.stepPlansByProject.web,undefined);
    assert.equal(view.cases.length,0);
  }
  for(const item of tests)reporter.onTestBegin(item,{retry:0,startTime:new Date()});
  for(const view of [read(),service.report(id)]){
    assert.equal(view.cases[0].plannedSteps,2);
    assert.equal(view.cases[1].stepPlan,undefined);
  }
});

test('numeric totals count outer steps only, invalid declarations and overruns stay indeterminate',async t=>{
  const {service,id,emit,read}=await session(t,{projects:['ios']});
  const send=(kind,stepId,extra={})=>emit({kind,stepId,caseId:'a',project:'ios',category:'test.step',title:'Title',...extra});
  send('case.begin',undefined,{plannedSteps:1});
  send('step.begin','outer');
  send('step.begin','inner',{parentId:'outer'});
  send('step.end','inner');
  send('step.end','outer');
  assert.deepEqual(read().cases[0].stepPlan,[{stepId:'outer',state:'passed',title:'Title'}]);
  send('step.begin','second');
  const unknown=()=>{
    for(const {cases} of [read(),service.report(id)]){
      assert.equal(cases[0].plannedSteps,undefined);
      assert.equal(cases[0].stepPlan,undefined);
    }
  };
  unknown();
  for(const plannedStepTitles of [['A','A'],['A'],['','B'],[42,'A']]){
    send('case.begin',undefined,{plannedSteps:2,plannedStepTitles});
    unknown();
  }
});

test('coarse wrapper steps cannot replace a more detailed single-case checklist at discovery or on retry',async t=>{
  const projects=['android','web'];
  const checks=Array.from({length:12},(_,i)=>'Condition '+i);
  const {service,id,emit,read}=await session(t,{projects});
  const views=()=>[read(),service.report(id)];
  const outer={plannedSteps:2,plannedStepTitles:['Connect','Exercise all groups']};
  emit({kind:'run.stepPlans',projects,requiredChecks:[],requiredChecksByProject:{android:checks,web:['Only']}});
  emit({kind:'run.begin',total:2,plannedByProject:{android:1,web:1},singlePlans:{android:outer,web:outer}});
  for(const view of views()){
    assert.deepEqual(view.stepPlansByProject.android.map(x=>x.title),checks);
    assert.deepEqual(view.stepPlansByProject.web.map(x=>x.title),outer.plannedStepTitles);
  }
  const send=(kind,data)=>emit({kind,project:'android',caseId:'flow',...data});
  send('case.begin',{title:'Flow',...outer});
  send('step.begin',{title:outer.plannedStepTitles[1],stepId:'wrapper',category:'test.step'});
  send('step.begin',{title:checks[0],stepId:'nested',parentId:'wrapper',category:'test.step'});
  for(const view of views())assert.ok(view.cases[0].stepPlan.every(x=>x.state==='pending'));
  send('step.end',{stepId:'attach',evidenceStepId:'nested',evidence:[
    {kind:'check',data:{label:checks[0],actual:'ok',expected:'ok'}}]});
  send('step.end',{stepId:'nested'});
  send('step.end',{stepId:'wrapper',error:'connection lost'});
  send('case.end',{outcome:'unexpected',result:'failed'});
  service.progressCache.clear();
  for(const view of views()){
    const item=view.cases[0];
    assert.equal(item.plannedSteps,12);
    assert.equal(item.stepPlanKind,'checks');
    assert.equal(item.stepPlan[0].stepId,'nested');
    assert.equal(item.stepPlan[0].state,'passed');
    assert.ok(item.stepPlan.slice(1).every(x=>x.state==='pending'));
  }
  send('case.begin',{title:'Flow',attempt:1,plannedSteps:2});
  send('check',{attempt:1,data:{label:checks[5],actual:'no',expected:'ok'}});
  for(const view of views()){
    assert.equal(view.cases[0].stepPlan.length,12);
    assert.equal(view.cases[0].stepPlan[0].state,'pending');
    assert.equal(view.cases[0].stepPlan[5].state,'failed');
  }
});
