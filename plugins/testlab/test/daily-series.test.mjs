import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const cli=fileURLToPath(new URL('../script/check-daily-series.mjs',import.meta.url));
const digest='a'.repeat(64);
const other='b'.repeat(64);
const projects=['android','ios'];
const date=i=>new Date(Date.UTC(2026,0,1,0,0,i)).toISOString();
const flows=[
  {title:'privateFlow',projects,requiredChecks:['open','add'],requiredChecksByProject:{android:['close']}},
  {title:'privateOther',projects,requiredChecks:['another']}
];
function report(i,flow,selected){
  const n=selected.length;
  const run={runId:randomUUID(),projects:selected,planTitle:flow.title,requiredChecks:flow.requiredChecks,
    requiredChecksByProject:flow.requiredChecksByProject,environment:'privateEnvironment',purpose:'regression',
    startedAt:date(i*2),endedAt:date(i*2+1),state:'passed',outcome:'passed',inputDigest:digest,
    codePinned:true,codeSummary:{matched:n,changed:0,unknown:0},targets:{}};
  const acceptance={asserted:n,missing:0,missingProjects:[],missingChecks:[],byProject:{},unresolved:[],retried:0,
    notRun:0,unverified:0,allVerified:true,fullRegression:n===2,
    ...(n===1&&{selectedRegression:true,unselectedProjects:projects.filter(p=>!selected.includes(p))})};
  const verification=[],cases=[],plannedByProject={};
  for(const p of selected){
    const caseId=flow.title+'-'+p;
    run.targets[p]={state:'installed',deviceKind:'device',device:'privateDevice-'+p,appId:'privateApp',build:'42'};
    const labels=[...flow.requiredChecks,...(flow.requiredChecksByProject?.[p]??[])];
    const checks=labels.concat('extra').map(label=>({label,actual:['privateAssertion'],expected:['privateAssertion']}));
    const restoration=['pending','verified'].map(value=>({label:'privateData',value}));
    const attempt={status:'passed',steps:[],checks,restoration,observations:restoration.map(o=>({kind:'restore',...o})),
      code:{state:'matched',spec:other,kit:digest,workerDigest:digest}};
    cases.push({caseId,logicalCaseId:flow.title,project:p,result:'passed',attempts:[attempt]});
    plannedByProject[p]=1;
    acceptance.byProject[p]={cases:1,missing:0,passed:1,asserted:1,required:labels.length,invalidChecks:[],missingChecks:[]};
    verification.push({caseId,status:'assertion_recorded',attempts:1,checks:checks.length});
  }
  return {sourceConversation:'privateConversation',planned:n,plannedByProject,run,acceptance,verification,cases,errors:[],
    summary:{total:n,passed:n,skipped:0,failed:0,flaky:0,notRun:0}};
}
function plan(split=false,rounds=2,withReceipt=true){
  const reports=[];
  for(let round=0;round<rounds;round++)for(const flow of flows){
    for(const selected of split?projects.map(p=>[p]):[projects])reports.push(report(reports.length,flow,selected));
  }
  if(withReceipt)for(const r of reports)r.executionReview={assistance:{enabled:true},total:0};
  return {projects,flows,rounds,startedAt:date(0),inputDigest:'first',runIds:reports.map(r=>r.run.runId),reports};
}
function check(input,status,reason){
  const result=spawnSync(process.execPath,['--no-warnings','--permission','--allow-fs-read=*',cli],
    {encoding:'utf8',input:typeof input==='string'?input:JSON.stringify(input),timeout:10000,windowsHide:true});
  assert.equal(result.stderr,'');
  assert.equal(result.status,{invalid:2,incomplete:1,complete:0}[status],result.stdout);
  assert.doesNotMatch(result.stdout,/private|[0-9a-f]{64}/);
  const review=JSON.parse(result.stdout);
  assert.equal(review.status,status);
  assert.equal(review.reason,reason);
  return review;
}

test('offline daily review counts declared checks from full MCP reports, not extra checks or strict batches',()=>{
  const input=plan();
  input.reports=input.reports.reverse().map(r=>({content:[{type:'text',text:JSON.stringify(r)}]}));
  const result=check(input,'complete');
  assert.equal(result.scope,'daily-reports');
  assert.equal(result.checked,14);
  assert.deepEqual(result.completed,[{android:2,ios:2},{android:2,ios:2}]);
  assert.ok(result.rows.every(row=>row.scope==='full'));
  assert.ok(result.externalReview.includes('initialStates'));
});

test('two independently selected platforms keep distinct receipts and cannot form a full run',()=>{
  const input=plan(true);
  input.inputDigest=digest;
  const result=check(input,'complete');
  assert.ok(result.rows.every(r=>r.scope==='selected'));
  const last=input.reports.at(-1);
  last.acceptance.fullRegression=true;
  check(input,'incomplete','formal');
  input.reports.pop();
  check(input,'incomplete','missing-report');
  input.runIds.pop();
  const incomplete=check(input,'incomplete','missing-rounds');
  assert.deepEqual(incomplete.completed[1],{android:2,ios:1});
});

test('the declared window and run inventory retain failures and missing evidence, with no later green substitution',()=>{
  const input=plan();
  input.reports[1].run.state='failed';
  const result=check(input,'incomplete','interrupted');
  assert.equal(result.position,2);
  assert.deepEqual(result.completed,[{android:1,ios:1},{android:0,ios:0}]);
  input.reports.splice(1,1);
  check(input,'incomplete','missing-report');
  const first=plan();
  first.startedAt=date(1);
  check(first,'incomplete','time');
  first.runIds.push(first.runIds[0]);
  check(first,'incomplete','duplicate-run');
  const copies=plan();
  copies.reports.push(copies.reports[0]);
  check(copies,'incomplete','duplicate-report');
  copies.runIds.shift();
  check(copies,'incomplete','unlisted-report');
});

test('daily evidence rejects code changes, environment changes, restarts and unsupported substitutions',()=>{
  for(const [reason,change] of [
    ['origin',r=>r.sourceConversation='different'],['code',r=>r.run.inputDigest=other],
    ['target-change',r=>r.run.targets.ios.build='43'],['target',r=>r.run.targets.ios.deviceKind='simulator'],
    ['lane-change',r=>r.cases[0].attempts[0].code.spec=digest],
    ['formal',r=>r.run.purpose='debug'],['formal',r=>r.acceptance.stability={status:'complete'}],
    ['formal',r=>r.acceptance.retried=1],['coverage',r=>r.cases.pop()],
    ['attempt-code',r=>r.cases[0].attempts[0].code.state='unknown'],
    ['attempt-code',r=>r.cases[0].attempts[0].code.incomplete=true],
    ['attempt',r=>r.cases[0].attempts[0].observations.push({kind:'appRestart'})],
    ['recovery',r=>r.cases[0].attempts[0].restoration.pop()],
    ['recovery',r=>r.cases[0].attempts[0].observations[1].value='unverified'],
    ['checks',r=>r.cases[0].attempts[0].checks[0].actual=[]],
    ['checks',r=>r.cases[0].attempts[0].checks[1].label='open'],
    ['verification',r=>r.verification[0].checks=0]
  ]){
    const input=plan();
    change(input.reports[2]);
    const result=check(input,'incomplete',reason);
    assert.equal(result.position,3);
  }
  check({...plan(),inputDigest:other},'incomplete','code');
});

test('invalid or ambiguous plans fail closed without sending data to stderr',()=>{
  for(const input of ['private {',{rounds:2},{...plan(),inputDigest:''},{...plan(),startedAt:'2026-01-01'},
    {...plan(),projects:['ios','ios']},{...plan(),flows:[flows[0],flows[0]]},{...plan(),flows:[{title:'private'}]}])
    check(input,'invalid','input');
});

function interrupted(input,position){
  const r=input.reports[position-1];
  r.run.state='failed';
  r.run.outcome='case_error';
  r.acceptance.allVerified=false;
  r.acceptance.fullRegression=false;
  if(r.acceptance.unselectedProjects)r.acceptance.selectedRegression=false;
  r.cases[0].result='failed';
  r.cases[0].attempts[0].status='failed';
  r.summary.failed++;
  r.summary.passed--;
  return r;
}
function scopedPlan(split=true,rounds=2){
  const input=plan(split,rounds,false);
  input.modes=input.runIds.map(()=>'conversation');
  return input;
}
function append(input,index,selected,mode='conversation'){
  const next=report(input.reports.length,flows[index],selected);
  input.reports.push(next);
  input.runIds.push(next.run.runId);
  input.modes.push(mode);
  return next;
}
test('per-series suffixes preserve the strict failure and restart only the independently selected lane',()=>{
  const input=scopedPlan();
  interrupted(input,3);
  append(input,1,['android']);
  input.reports.reverse();
  const result=check(input,'incomplete','interrupted');
  assert.equal(result.position,3);
  assert.deepEqual(result.completed,[{android:1,ios:1},{android:0,ios:0}]);
  assert.equal(result.seriesReview.status,'reviewed');
  const lanes=result.seriesReview.series;
  assert.deepEqual(lanes.map(l=>l.positions),[[1,5],[2,6],[7,9],[4,8]]);
  assert.deepEqual(lanes[2].breaks,[{position:3,reason:'interrupted',prior:[],unresolved:0,
    scope:'selected',mode:'conversation',state:'failed'}]);
  assert.ok(lanes.every(l=>l.atTarget&&l.count===2));
  assert.equal(lanes.filter(l=>!l.breaks.length).length,3);
});

test('a failed joint report interrupts both platforms even when one passed; every break remains visible',()=>{
  const input=scopedPlan(false);
  interrupted(input,3);
  append(input,0,projects);
  append(input,0,projects);
  interrupted(input,6);
  append(input,0,projects);
  delete input.modes;
  for(const r of input.reports)r.executionReview={assistance:{enabled:true}};
  const {series}=check(input,'incomplete','interrupted').seriesReview;
  for(const lane of series.slice(0,2)){
    assert.deepEqual(lane.positions,[7]);
    assert.deepEqual(lane.breaks.map(b=>[b.position,b.prior]),[[3,[1]],[6,[5]]]);
    assert.equal(lane.count,1);
    assert.equal(lane.atTarget,false);
  }
  assert.ok(series.slice(2).every(l=>l.atTarget&&!l.breaks.length));
});

test('a hole, an ambiguous single-platform failure or a changed candidate cannot be excluded after an interruption',()=>{
  for(const [reason,mutate] of [
    ['missing-report',input=>input.reports.pop()],
    ['interruption-scope',input=>delete input.reports[2].acceptance.unselectedProjects],
    ['interruption-scope',input=>input.reports[2].run.purpose='debug'],
    ['interruption-scope',input=>input.reports[2].run.state='running'],
    ['code',input=>input.reports[2].run.inputDigest=other],
    ['code',input=>input.reports[6].run.inputDigest=other],
    ['target-change',input=>input.reports[2].run.targets.android.build='43'],
    ['mode',input=>{
      delete input.modes;
      for(const r of input.reports.slice(0,2))r.executionReview={assistance:{enabled:true}};
    }],
    ['mode',input=>input.reports[4].executionReview={assistance:{enabled:false}}],
    ['origin',input=>input.reports[6].sourceConversation='other'],
    ['checks',input=>input.reports[7].cases[0].attempts[0].checks.shift()]
  ]){
    const input=scopedPlan();
    interrupted(input,3);
    mutate(input);
    const result=check(input,'incomplete','interrupted');
    assert.equal(result.position,3);
    assert.equal(result.seriesReview.status,'unavailable');
    assert.equal(result.seriesReview.reason,reason);
    assert.ok(!result.seriesReview.series);
  }
});

test('mode changes in a lane start a fresh suffix and do not combine pre-change and post-change counts',()=>{
  const input=scopedPlan();
  interrupted(input,3);
  input.modes[4]='script';
  append(input,0,['android'],'conversation');
  const {series}=check(input,'incomplete','interrupted').seriesReview;
  assert.deepEqual(series[0].breaks.map(b=>[b.position,b.reason,b.prior]),[[5,'mode-change',[1]],[9,'mode-change',[5]]]);
  assert.deepEqual(series[0].positions,[9]);
  assert.equal(series[0].atTarget,false);
  assert.deepEqual(series[1].positions,[2,6]);
});

test('strict review rejects a mode switch even with all checks green and keeps independent suffixes',()=>{
  const input=scopedPlan();
  input.modes[4]='script';
  const result=check(input,'incomplete','mode-change');
  assert.equal(result.position,5);
  assert.deepEqual(result.completed,[{android:1,ios:1},{android:1,ios:1}]);
  const {series}=result.seriesReview;
  assert.deepEqual(series[0].positions,[5]);
  assert.deepEqual(series[0].breaks,[{position:5,reason:'mode-change',mode:'conversation',scope:'selected',prior:[1]}]);
  assert.ok(series.slice(1).every(l=>l.atTarget));

  const mixed=plan();
  for(const i of [1,3])mixed.reports[i].executionReview.assistance.enabled=false;
  const review=check(mixed,'incomplete','mode-change');
  assert.equal(review.position,2);
  assert.ok(review.seriesReview.series.every(l=>l.atTarget));
});

test('missing, invalid or conflicting mode evidence cannot certify an otherwise complete window',()=>{
  for(const [position,mutate] of [
    [1,input=>delete input.modes],
    [1,input=>input.modes.pop()],
    [1,input=>input.modes='privateMode'],
    [5,input=>input.modes[4]='privateMode'],
    [5,input=>input.reports[4].executionReview={assistance:{enabled:false}}],
    [5,input=>input.reports[4].executionReview={assistance:{enabled:'true'}}]
  ]){
    const input=scopedPlan();
    mutate(input);
    const result=check(input,'incomplete','mode');
    assert.equal(result.position,position);
    assert.deepEqual(result.seriesReview,{status:'unavailable',reason:'mode',position});
  }
});

test('five Android rounds accept matching parameter evidence when some reports omit the mode',()=>{
  const input=scopedPlan(true,5);
  input.projects=['android'];
  input.reports=input.reports.filter(r=>r.run.projects[0]==='android');
  input.runIds=input.reports.map(r=>r.run.runId);
  input.modes=input.runIds.map(()=>'script');
  input.reports[0].executionReview={assistance:{enabled:false}};
  input.reports[0].run.endedAt=input.reports[1].run.endedAt;
  input.reports.reverse();
  const result=check(input,'complete');
  assert.deepEqual(result.completed,[{android:5},{android:5}]);
  assert.ok(result.seriesReview.series.every(l=>l.atTarget&&l.mode==='script'&&l.scope==='selected'));
});
