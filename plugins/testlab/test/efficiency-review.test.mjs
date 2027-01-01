import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=name=>import(pathToFileURL(resolve(dist,name+'.mjs')));
const {efficiencyReview,executionReview}=await load('workflow');
const run={startedAt:new Date(0).toISOString(),endedAt:new Date(20000).toISOString()};
const step=(stepId,atMs,durationMs,parentId)=>({stepId,atMs,durationMs,parentId,category:'test.step'});
const review=(steps,observations=[])=>efficiencyReview({run,cases:[{project:'android',attempts:[{steps,observations}]}]});
const wait=(phase,frames=4,route='native')=>({kind:'pageWait',phase,frames,route});

test('a restored retry does not erase a mismatch, a dependency or an uncertain action',()=>{
  const attempts=[{status:'failed',checks:[{actual:'private-actual',expected:'private-wanted'}],observations:[
    {kind:'groupCheck',value:'blocked',label:'private-item'}, {kind:'incident',value:'action-uncertain',phase:'work'},
    {kind:'deviceNetwork',value:'offline'},wait('timeout'),{kind:'pageDecision',reason:'undeclared'}
  ]},{status:'passed',observations:[wait('sampling')]}];
  const report={run:{state:'passed'},cases:[{project:'ios',attempts}]};
  const receipts=['pending','pending','delivered'].map((state,i)=>({at:new Date(i*10).toISOString(),
    body:JSON.stringify({key:'private-key',scope:{project:'ios',attempt:0},state,frameOffered:i>0})}));
  const result=executionReview(report,{assistance:true},receipts);
  assert.equal(result.total,1);
  assert.deepEqual(result.items[0],{caseIndex:0,attemptIndex:0,project:'ios',mismatches:1,failed:0,blocked:1,pending:0,
    business:'preserve-evidence',obstacle:'dependency',action:'readback-first',undeclaredWait:true,
    diagnostic:{focus:'readback',next:result.items[0].diagnostic.next}});
  assert.equal(result.assistance.requests,1);
  assert.equal(result.assistance.verified,0);
  assert.equal(result.assistance.outcomes[0].state,'unconfirmed');
  assert.equal(result.assistance.outcomes[0].observedMs,20);
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  assert.equal(executionReview({run,cases:[{attempts:attempts.slice(1)}]},{}),undefined);
});

const timeout='WAIT_TIMEOUT · 等待条件未满足 · 已完成 16 次观察，命中 0 次，上次条件未满足 · 末段连续 16 帧原生画面一致，核对 native';
const signal=(value,extra={})=>({kind:'pageSignal',value,phase:'timeout',route:'native',frames:16,...extra});
function failed(facts=[],error=timeout){
  return {status:'failed',steps:[{...step('business',20,100),error,
    evidence:facts.map(data=>({kind:'observe',data}))}],observations:facts,atMs:0,durationMs:140};
}
const mobile=(attempt,extra={})=>({run,cases:[{caseId:'c',project:'android',attempts:[attempt]}],...extra});
const examine=report=>executionReview(report,{}).items[0].diagnostic;

test('only unambiguous terminal signals on the failed leaf refine a mobile wait',()=>{
  for(const [value,focus] of Object.entries({placeholder:'data',loading:'data',empty:'data',error:'data','auth-required':'auth',ready:'condition'})){
    const result=examine(mobile(failed([signal('loading',{phase:'sampling'}),signal(value)])));
    assert.deepEqual(result,{stepIndex:0,focus,page:value,next:result.next});
  }
  for(const facts of [[],[signal('private-text')],[signal('loading',{route:'partial'})],
    [signal('loading',{frames:4})],[signal('empty',{phase:'sampling'})],
    [signal('ready'),signal('error')],[wait('timeout'),signal('ready'),wait('timeout')]]){
    const result=examine(mobile(failed(facts)));
    assert.equal(result.focus,'insufficient');
    assert.doesNotMatch(JSON.stringify(result),/private-text|"page"/);
  }
  const attempt=failed();
  attempt.steps.unshift({...step('earlier',0,20),evidence:failed([signal('empty')]).steps[0].evidence});
  attempt.observations.push(signal('empty'));
  assert.equal(examine(mobile(attempt)).focus,'insufficient');
  assert.equal(examine(mobile(failed([],'LOCATOR_MISSING · private-text'))).focus,'locator');
  assert.equal(examine(mobile(failed([],'Android snapshot helper failed: adb timed out'))).focus,'driver');
});

test('capture correlation preserves request uncertainty, original assertion and readback priority',async()=>{
  const {correlate}=await load('network');
  const attempt=failed([signal('placeholder')]);
  const report=mobile(attempt);
  const capture=(status,at=24,platform='android')=>({kind:'network.request',platform,data:{at,status,url:'private-url'}});
  report.network=correlate(new Map([['c',report.cases[0]]]),[capture(503,1),capture(401,21,'ios'),capture(200),
    {kind:'network.state',platform:'android',state:'tls_error',tlsFailure:'private-tls'}]);
  const fake={...report.network.requests.at(-1),status:503};
  attempt.steps[0].evidence.push({kind:'http',data:fake});
  assert.equal(examine(report).focus,'data');
  report.network=correlate(new Map([['c',report.cases[0]]]),[0,401,403,500,503,404].map(code=>capture(code)));
  const item=examine(report);
  assert.equal(item.focus,'request');
  assert.deepEqual(item.requests,{noResponse:1,unauthorized:1,forbidden:1,serverError:2});
  assert.doesNotMatch(JSON.stringify(item),/private-/);
  report.network.platform='ios';
  assert.equal(examine(report).focus,'data');
  report.network.platform='android';
  for(const r of report.network.requests)r.attempt=1;
  assert.equal(examine(report).focus,'data');
  for(const r of report.network.requests)r.attempt=0;
  attempt.checks=[{actual:0,expected:1}];
  attempt.observations.push({kind:'incident',phase:'work',value:'assertion'});
  const result=executionReview(report,{}).items[0];
  assert.equal(result.business,'preserve-evidence');
  assert.equal(result.diagnostic.focus,'assertion');
  report.acceptance={unresolved:[{caseId:'c',attempt:0}]};
  assert.equal(examine(report).focus,'readback');
});

test('offline at teardown or in another attempt does not label a failure as a device outage',()=>{
  const offline=phase=>({kind:'deviceNetwork',value:'offline',phase});
  const report=mobile(failed([offline('check')]));
  report.cases[0].attempts.push(failed([offline('open'),offline('close')]));
  assert.deepEqual(executionReview(report,{}).items.map(i=>i.diagnostic.focus),['device-network','insufficient']);
});

test('entry decisions keep only bounded diagnostic facts and never imply a reply',()=>{
  const decision={kind:'pageDecision',intent:'entry',reason:'assist',route:'native',frames:4,remainingMs:4200,candidates:2};
  const row={...decision,options:['private-label'],image:'private-image'};
  const result=review([step('a',0,8000)],[row,{...row,reason:'private-label'},...Array(9).fill(row)]);
  assert.equal(result.pageDecisions.length,8);
  assert.deepEqual(result.pageDecisions[0],{caseIndex:0,attemptIndex:0,project:'android',
    intent:'entry',reason:'assist',route:'native',frames:4,remainingMs:4200,candidates:2});
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  assert.deepEqual(result.gaps,['wait-record','decision-limit']);
  assert.equal(review([],[]).pageDecisions,undefined);
});

test('subtracts the union of immediate children and never charges nested intervals as parallel work',()=>{
  const report=review([step('p',0,12000),step('a',1000,6000,'p'),step('b',5000,4000,'p'),
    {...step('inner',2000,1000,'a'),category:'test.attach'}]);
  assert.equal(report.runMs,20000);
  assert.equal(report.stepWallMs,12000);
  assert.equal(report.parallelMs,2000);
  assert.deepEqual(report.gaps,[]);
  assert.deepEqual(report.items.map(i=>[i.stepIndex,i.durationMs,i.selfMs]),[[1,6000,5000],[0,12000,4000],[2,4000,4000]]);
  const serial=review([step('p',0,8000),step('a',0,4000,'p'),step('b',4000,4000,'p')]);
  assert.equal(serial.parallelMs,0);
  assert.deepEqual(serial.items.map(i=>i.selfMs),[4000,4000]);
});

test('independent attempts and projects can reuse step ids and overlap without inflating wall time',()=>{
  const attempt=(t,d)=>({steps:[step('1',t,d)]});
  const report=efficiencyReview({run,cases:[
    {project:'ios',attempts:[attempt(500,3500),attempt(5000,1500)]},
    {project:'android',attempts:[attempt(1500,7000)]},
    {project:'api',attempts:[attempt(2000,500)]}
  ]});
  assert.equal(report.stepWallMs,8000);
  assert.equal(report.parallelMs,4000);
  assert.deepEqual(report.items.map(x=>[x.caseIndex,x.attemptIndex,x.project,x.selfMs]),
    [[1,0,'android',7000],[0,0,'ios',3500],[0,1,'ios',1500]]);
});

test('frequent short steps rank by union time, without charging nested and concurrent work twice',()=>{
  const repeated=(...args)=>({...step(...args),title:'private-label'});
  const result=review([step('long',0,4500),
    repeated('outer',5000,4000),step('other',5500,1000,'outer'),
    repeated('nested',6000,1000,'outer'),repeated('peer',8000,3000),
    {...repeated('skipped',11000,6000),skipped:true},
    {...repeated('api',12000,4000),category:'pw:api',semantic:'http'}]);
  assert.equal(result.items[0].stepIndex,0);
  assert.deepEqual(result.repeatedSteps,[{caseIndex:0,attemptIndex:0,project:'android',
    stepIndex:1,count:3,wallMs:6000,selfMs:5500}]);
  assert.doesNotMatch(JSON.stringify(result),/private-label/);
  for(const invalid of [step('bad',0),step('bad',10,10,'unknown'),step('bad',0,20,'b')]){
    assert.equal(review([repeated('a',0,10),repeated('b',10,10),invalid]).repeatedSteps,undefined);
  }
});

test('repeated step samples are bounded, scoped to one attempt, and never grouped by missing titles',()=>{
  const steps=Array.from({length:6},(_,i)=>({...step('id'+i,i*10,i+1),title:'private-'+i}));
  const pair={steps:[...steps,...steps.map(s=>({...s,atMs:s.atMs+100,stepId:'next'+s.stepId}))]};
  const result=efficiencyReview({run,cases:[{project:'ios',attempts:[{steps},pair]},{project:'api',attempts:[{steps}]}]});
  assert.deepEqual(result.repeatedSteps.map(x=>[x.caseIndex,x.attemptIndex,x.stepIndex,x.count,x.wallMs]),
    [[0,1,5,2,12],[0,1,4,2,10],[0,1,3,2,8],[0,1,2,2,6]]);
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  assert.equal(review([step('a',0,100),step('b',100,100)]).repeatedSteps,undefined);
});

test('missing and inconsistent intervals degrade only supported facts, never infer zero or unobserved self time',()=>{
  for(const bad of [undefined,-1,Infinity,1.5,Number.MAX_SAFE_INTEGER]){
    const report=review([step('p',0,500),step('bad',1,bad,'p')]);
    assert.deepEqual(report.gaps,['step-time']);
    assert.equal(report.items[0].durationMs,500);
    assert.ok(!('selfMs' in report.items[0]));
    assert.equal(report.stepWallMs,500);
    assert.ok(!('parallelMs' in report));
  }
  for(const second of [step('p',7,3),step('a',7,3,'a'),step('a',7,3,'missing')]){
    const report=review([step('p',0,5),second]);
    assert.ok(report.gaps.includes('hierarchy'));
    assert.equal(report.stepWallMs,8);
    assert.ok(report.items.every(x=>!('selfMs' in x)));
    assert.ok(!('parallelMs' in report));
  }
  const missingStart=review([step('p',undefined,500)]);
  assert.equal(missingStart.items[0].durationMs,500);
  assert.equal(missingStart.items[0].selfMs,undefined);
  assert.equal(missingStart.stepWallMs,undefined);
  assert.equal(review([step('p',1,0)]).stepWallMs,0);
  const skew=review([step('p',10,10),step('c',5,7,'p'),step('late',18,6,'p')]);
  assert.equal(skew.items.find(x=>x.stepIndex===0).selfMs,6);
  assert.ok(skew.gaps.includes('clock-skew'));
  assert.ok(!('parallelMs' in skew));
  const empty=efficiencyReview({run:{archived:true,startedAt:2,endedAt:1},cases:[]});
  assert.deepEqual(empty.gaps,['run-time','archived','no-intervals']);
  assert.ok(!('runMs' in empty)&&!('stepWallMs' in empty));
  assert.deepEqual(efficiencyReview(null),{gaps:['unavailable'],items:[]});
});

test('uses only controlled fields, canonical page observations and no private titles or device messages',()=>{
  const fact={...wait('sampling'),label:'secret',extra:'secret'};
  const sample={...step('secret',0,100),title:'secret',error:'secret',evidence:[{kind:'observe',data:fact}]};
  const source={run,cases:[{caseId:'secret',project:'secret',attempts:[
    {steps:[sample],observations:[fact,wait('sampling',10),{kind:'device',label:'secret',durationMs:500}]},
    {steps:[step('secret',120,50)],observations:[wait('timeout',9),wait('timeout',6,'secret'),
      wait('secret'),wait('sampling',Infinity),wait('sampling',1),wait('sampling','4')]}
  ]}]};
  const before=structuredClone(source);
  const result=efficiencyReview(source);
  assert.deepEqual(source,before);
  assert.equal(result.stepWallMs,150);
  assert.equal(result.items.length,3);
  const route=result.items[0];
  assert.equal(route.sampling,2);
  assert.equal(route.timeout,1);
  assert.deepEqual(route.example,{caseIndex:0,attemptIndex:1,phase:'timeout',frames:9});
  assert.ok(result.gaps.includes('wait-record'));
  assert.doesNotMatch(JSON.stringify(result),/secret/);
  const onlySampling=review([sample],[fact]);
  assert.equal(onlySampling.items[0].sampling,1);
  assert.ok(!('timeout' in onlySampling.items[0]));
  assert.ok(!('sampling' in review([sample]).items[0]));
});

test('caps output and reports analysis and observation limits',()=>{
  const capped=review([step('a',0,50)],Array.from({length:150},(_,i)=>
    wait('sampling',4,['native','dialog','viewport','webview','partial'][i%5])));
  assert.ok(capped.gaps.includes('observation-limit'));
  assert.equal(capped.items.length,3);
  assert.equal(capped.truncated,true);
  assert.equal(capped.items.at(-1).kind,'step');
  assert.ok(review(Array(30001).fill(step('bad',0,1))).gaps.includes('limit'));
});

test('ordinary and brief MCP reports expose the same advice without changing verdict or recording events',async t=>{
  const {Runs}=await load('runs'),{serveClient}=await load('protocol');
  const root=mkdtempSync(resolve(tmpdir(),'testlab-efficiency-'));
  const service=new Runs(root,resolve(root,'data'));
  const [client,server]=duplexPair();
  serveClient(server,service);
  t.after(()=>{
    client.destroy();server.destroy();service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  let id=0;
  async function rpc(method,params){
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  }
  await rpc('initialize',{});
  for(const state of ['passed','failed']){
    const runId='fixture-'+state;
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,runId,
      JSON.stringify({projects:['android']}),state,process.pid,run.startedAt,run.endedAt);
    const event=(kind,extra)=>service.append(runId,{kind,attempt:0,project:'android',caseId:'demo',...extra});
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'original');
    const fact=wait('sampling');
    event('case.begin',{title:'demo'});
    event('step.begin',{title:'private-title',category:'test.step',stepId:'1',atMs:100});
    event('step.end',{stepId:'1',durationMs:500,evidence:[{kind:'observe',data:fact}]});
    event('step.begin',{title:'private-title',category:'test.step',stepId:'2',atMs:600});
    event('step.end',{stepId:'2',durationMs:100,...(state==='failed'&&{error:timeout,
      evidence:[{kind:'observe',data:signal('loading')}]})});
    event('observe',{data:fact});
    event('case.end',{result:state,outcome:state==='passed'?'expected':'unexpected'});
    const count=()=>service.db.prepare('SELECT count(*) AS n FROM events WHERE run=?').get(runId).n;
    const before=count();
    const report=async(args={},meta={})=>{
      const result=await rpc('tools/call',{name:'run_report',arguments:{runId,...args},_meta:meta});
      assert.equal(result.isError,undefined,result.content?.[0]?.text);
      return JSON.parse(result.content[0].text);
    };
    const full=await report(),brief=await report({brief:true});
    const owner={'dolina/sourceConversation':'original'};
    const result=await report({brief:true},owner);
    assert.equal(result.executionReview?.total,state==='failed'?1:undefined);
    assert.deepEqual((await report({},owner)).executionReview,result.executionReview);
    if(state==='failed'){
      assert.equal(result.executionReview.items[0].diagnostic.page,'loading');
      assert.match(result.failureReview.items[0].next,/加载/);
    }
    assert.equal((await report({card:true},owner)).executionReview,undefined);
    assert.equal((await report({},{'dolina/sourceConversation':'foreign'})).executionReview,undefined);
    assert.equal(full.run.state,state);
    assert.deepEqual(full.acceptance,brief.acceptance);
    assert.deepEqual(brief.efficiencyReview,full.efficiencyReview);
    assert.equal(full.efficiencyReview.stepWallMs,600);
    assert.equal(brief.efficiencyReview.repeatedSteps[0].wallMs,600);
    assert.equal(full.efficiencyReview.items[0].sampling,1);
    assert.doesNotMatch(JSON.stringify(brief.efficiencyReview),/private-title/);
    for(const [args,meta] of [[{card:true},{}],[{}, {'dolina/userGesture':true}],[{}, {'dolina/managedRead':true}]])
      assert.equal((await report(args,meta)).efficiencyReview,undefined);
    assert.equal(count(),before);
  }
});

test('one unconfirmed vertical gesture and the same leaf viewport timeout suggest checking motion',()=>{
  const error=timeout.replace('native','viewport');
  const gesture={kind:'pageScroll',receipt:'unknown',direction:'down',outcome:'unconfirmed',frames:5};
  const end=wait('timeout',16,'viewport');
  const make=facts=>mobile(failed(facts,error));
  for(const receipt of ['received','unknown','not-sent']){
    const report=make([{...gesture,receipt},end]);
    const result=examine(report);
    assert.equal(result.focus,'scroll');
    assert.deepEqual(result.scroll,{receipt,direction:'down',outcome:'unconfirmed'});
    assert.doesNotMatch(executionReview(report,{}).next,/network_list/);
    report.acceptance={unresolved:[{caseId:'c',attempt:0}]};
    assert.equal(examine(report).focus,'readback');
  }
  for(const facts of [[gesture,gesture,end],[gesture,end,end],[gesture,{...end,frames:12}],
    [{...gesture,outcome:'reached'},end],[{...gesture,direction:'left'},end],[gesture],[end]]){
    assert.notEqual(examine(make(facts)).focus,'scroll');
  }
  const other=make([end]);
  other.cases[0].attempts[0].steps.unshift({...step('prior',0,20),evidence:failed([gesture]).steps[0].evidence});
  assert.notEqual(examine(other).focus,'scroll');
});

test('an active pending registration is not a missing reply and still blocks acceptance',async()=>{
  const {briefReport}=await load('workflow');
  const attempt={steps:[],observations:[],restoration:[{value:'pending'}]};
  const report=mobile(attempt,{run:{state:'running'},errors:[],verification:[{caseId:'c',status:'missing'}],
    acceptance:{unresolved:[{caseId:'c',attempt:0}]}});
  assert.equal(executionReview(report,{}),undefined);
  assert.equal(briefReport(report).exceptions.length,0);
  assert.equal(briefReport(report).acceptance.unresolved.length,1);
  for(const extra of [{run:{state:'interrupted'}},{projectStates:{android:'failed'}}]){
    assert.equal(examine({...report,...extra}).focus,'readback');
    assert.equal(briefReport({...report,...extra}).exceptions.length,1);
  }
  for(const extra of [{status:'failed'},{restoration:[{value:'pending'},{value:'unverified'}]},
      {observations:[{kind:'incident',value:'action-uncertain'}]}]){
    const changed={...report,cases:[{...report.cases[0],attempts:[{...attempt,...extra}]}]};
    assert.equal(examine(changed).focus,'readback');
    assert.equal(briefReport(changed).exceptions.length,1);
  }
  report.cases[0].attempts.push({...attempt});
  assert.equal(examine(report).focus,'readback');
  assert.equal(briefReport(report).exceptions.length,1);
});

test('a helper reply clue belongs to one failed Android scroll, never overrides recovery or exposes output',()=>{
  const helper={dispatch:'unknown',reply:'crash',stdout:'private'};
  const scroll={kind:'pageScroll',frames:5,direction:'down',receipt:'unknown',outcome:'unconfirmed',helper};
  const error='ACTION_UNCERTAIN · 滚动结果未确认，请先回读，勿重复操作 [helper-parse]';
  const result=examine(mobile(failed([scroll],error)));
  assert.deepEqual(result.scroll,{receipt:'unknown',direction:'down',outcome:'unconfirmed',helper:{dispatch:'unknown',reply:'crash'}});
  assert.equal(result.focus,'readback');
  assert.doesNotMatch(JSON.stringify(result),/private/);
  for(const rows of [[scroll,scroll],[{...scroll,receipt:'received'}],[{...scroll,outcome:'reached'}],
    [{...scroll,helper:{...helper,reply:'private'}}],[{...scroll,helper:{...helper,dispatch:'no'}}]]){
    assert.equal(examine(mobile(failed(rows,error))).scroll,undefined);
  }
  assert.equal(examine(mobile(failed([scroll],error.replace('滚动','导航')))).scroll,undefined);
});

test('repeated identity misses only suggest a scoped read-only reentry without stronger evidence',()=>{
  const identity={kind:'incident',phase:'identity',value:'timeout'};
  const attempt=failed([identity]);
  assert.match(examine(mobile(attempt)).next,/只读重进一次/);
  for(const a of [failed(),failed([identity,signal('loading')]),
    failed([identity],timeout.replace('native','webview')),
    failed([identity],timeout.replace('命中 0','命中 1')),
    {...attempt,restoration:[{value:'pending'}]},
    {...attempt,checks:[{expected:true,actual:false}]},
    failed([identity,{kind:'deviceNetwork',value:'offline',phase:'check'}])])
    assert.doesNotMatch(examine(mobile(a)).next,/只读重进/);
});

test('recovery gates conflicting work only and does not obscure a nested device refusal',async()=>{
  const {failureActions}=await load('run-impact');
  const {diagnosisReview,failureReview}=await load('workflow');
  const attempt={status:'failed',error:'WRITE_ACCOUNT · private',steps:[
    {stepId:'outer',title:'private',error:'WRITE_ACCOUNT · private'},
    {stepId:'nested',parentId:'outer',title:'private',error:'Error: ACTION_BLOCKED · 目标当前不可点击'}],
    observations:[{kind:'incident',phase:'identity',value:'unknown'},
      {kind:'incident',phase:'readback',value:'unknown'}]};
  const report={run:{purpose:'regression',state:'failed'},cases:[{caseId:'case',result:'failed',
    project:'ios',attempts:[attempt]}],acceptance:{unresolved:[{caseId:'case',attempt:0}]}};
  const diagnoses=[{id:'d',caseId:'case',category:'test',verified:['private'],missing:[]},
    {id:'e',caseId:'case',category:'environment',verified:['private'],missing:[]}];
  const guidance={executionReview:executionReview(report,{}),failureReview:failureReview(report.cases),
    diagnosisReview:diagnosisReview(diagnoses)};
  const {diagnostic}=guidance.executionReview.items[0];
  assert.equal(diagnostic.focus,'readback');
  assert.equal(diagnostic.stepSignal.stepIndex,1);
  assert.equal(diagnostic.stepSignal.kind,'ACTION_BLOCKED');
  assert.match(diagnostic.stepSignal.next,/确认未派发/);
  const result=failureActions(report,{repeat:1},guidance);
  assert.equal(result.mode,'readback');
  assert.ok(result.parallel.some(s=>s.includes('核对原号')));
  assert.ok(result.parallel.some(s=>s.includes('按授权修复')));
  assert.ok(result.parallel.some(s=>s.includes('核实设备')));
  assert.match(result.next,/有剩余授权.*直接复验原正式入口/);
  assert.doesNotMatch(JSON.stringify([result,diagnostic]),/private/);
  for(const opts of [{debugStep:'a'},{partialSelection:true},{writeOriginal:'r0'}])
    assert.doesNotMatch(failureActions(report,{repeat:1,...opts},guidance).next,/直接复验/);
  report.run.purpose='debug';
  assert.doesNotMatch(failureActions(report,{repeat:1},guidance).next,/直接复验/);
  report.acceptance.unresolved=[];
  assert.equal(failureActions(report,{repeat:1},{failureReview:{items:[{kind:'ACTION_UNCERTAIN'}]}}).mode,'readback');
  assert.equal(failureActions(report,{repeat:1},{}).mode,'inspect');
});

test('a missing Android target stays visible behind recovery without exposing identifiers',async()=>{
  const {failureActions}=await load('run-impact');
  const prefix='Error: Android snapshot helper failed: ';
  const missing="adb: device 'private-serial' not found";
  for(const wrapper of ['', 'Android snapshot helper failed before returning parseable output: ',
    "Failed to install Android snapshot helper: device 'private-serial' not found: "]){
    const attempt=failed([],prefix+wrapper+missing+'\n    at private-path');
    const report=mobile(attempt);
    assert.equal(examine(report).focus,'driver');
    attempt.observations.push({kind:'incident',phase:'work',value:'unknown'},
      {kind:'incident',phase:'readback',value:'unknown'});
    attempt.error='WRITE_ACCOUNT · private';
    report.cases[0].result='failed';
    report.acceptance={unresolved:[{caseId:'c',attempt:0}]};
    const review=executionReview(report,{});
    const {diagnostic,obstacle,action}=review.items[0];
    assert.equal(action,'readback-first');
    assert.equal(obstacle,'driver');
    assert.equal(diagnostic.focus,'readback');
    assert.equal(diagnostic.stepSignal.stepIndex,0);
    assert.equal(diagnostic.stepSignal.reason,'device-not-found');
    assert.match(diagnostic.stepSignal.next,/ADB.*原设备.*不重放/);
    const plan=failureActions(report,{}, {executionReview:review});
    assert.equal(plan.mode,'readback');
    assert.ok(plan.parallel.some(s=>s.includes('核实设备')));
    assert.doesNotMatch(JSON.stringify([plan,review]),/private/);
    report.cases[0].project='ios';
    assert.equal(examine(report).stepSignal,undefined);
  }
  for(const error of [missing,prefix+'file not found',prefix+'other\n'+missing,
    prefix+missing+' in sample',prefix+'adb timed out']){
    assert.equal(examine(mobile(failed([],error))).stepSignal,undefined);
  }
});

test('pending recovery keeps the missed wait counts separate and identifies a missing decoder',async()=>{
  const {failureActions}=await load('run-impact');
  const attempt=failed([{kind:'incident',phase:'work',value:'timeout'},
    {kind:'incident',phase:'readback',value:'unknown'}],timeout+' · private');
  const report=mobile(attempt,{acceptance:{unresolved:[{caseId:'c',attempt:0}]}});
  report.cases[0].result='failed';
  const review=executionReview(report,{});
  const {diagnostic,action}=review.items[0];
  assert.equal(action,'readback-first');
  assert.equal(diagnostic.focus,'readback');
  const {next,...fields}=diagnostic.stepSignal;
  assert.deepEqual(fields,{stepIndex:0,kind:'unmet',completed:16,matched:0,sameFrames:16,route:'native'});
  assert.doesNotMatch(JSON.stringify(review),/private|重进一次/);
  const plan=failureActions(report,{repeat:1,writeBinding:'private'},{executionReview:review});
  assert.match(plan.parallel[0],/recoveryProof.materials.*baseline.decode/);
  assert.doesNotMatch(JSON.stringify(plan),/private/);
  for(const msg of [timeout.replace('16 帧','17 帧'),timeout.replace('native','private'),timeout.replace('命中 0','命中 1')]){
    attempt.steps[0].error=msg;
    assert.equal(examine(report).stepSignal,undefined);
  }
  attempt.steps=[];
  attempt.error='Error: WRITE_RECOVERY_BASELINE · 原运行保存了恢复基线，但本次没有提供解码方法\n    at private';
  assert.match(examine(report).next,/baseline.decode/);
  assert.doesNotMatch(JSON.stringify(examine(report)),/private/);
  attempt.error='WRITE_RECOVERY_BASELINE · 无法还原原运行保存的基线';
  assert.doesNotMatch(examine(report).next,/缺少/);
});
