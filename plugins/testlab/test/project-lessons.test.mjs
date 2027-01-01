import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,cpSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {duplexPair} from 'node:stream';
import {once} from 'node:events';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const {Runs}=await import(pathToFileURL(pkg+'/dist/runs.mjs'));
const {projectLessons,findingReviews,lessonReview,firstPassReview,renewalReview,saveLesson,experience,clearExperience,setExperienceState}=await import(pathToFileURL(pkg+'/dist/project-lessons.mjs'));
const {readSuite,suiteDigest}=await import(pathToFileURL(pkg+'/dist/team-files.mjs'));
const {indexSuite}=await import(pathToFileURL(pkg+'/dist/code-index.mjs'));
function fixture(t,base={}) {
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'testlab-local-lessons-')));
  const root=join(temp,'suite');
  mkdirSync(join(root,'helpers'),{recursive:true});
  writeFileSync(join(root,'order.spec.ts'),'export const order = 0;');
  writeFileSync(join(root,'playwright.config.ts'),'export default {}');
  const service=new Runs(root,join(temp,'data'));
  t.after(()=>{service.db.close();rmSync(temp,{recursive:true,force:true});});
  let id=0;
  function record(state,{caseId='order',label='订单状态',expected='ok',params={},mismatch=false,extra=[],diagnosis={},code={state:'matched'},hit,baseline}={}) {
    const run='r'+ ++id,at=new Date().toISOString();
    const options={projects:['api'],requiredChecks:[label],environment:'local',team:service.team,...base,...params};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(run,run,JSON.stringify(options),state,process.pid,at,at);
    const project=options.projects[0];
    const helper=hit&&indexSuite(root).rows.find(item=>item.id===hit);
    const inputRoot=createHash('sha256').update(realpathSync(service.tests)).digest('hex');
    const events=[{kind:'run.begin',total:1,inputRoot,inputDigest:suiteDigest(readSuite(root,{complete:true}))},
      {kind:'case.begin',caseId,project},
      {kind:'check',caseId,data:{label,expected,actual:state==='passed'&&!mismatch?expected:'bad'}},
      ...extra,{kind:'case.end',caseId,result:state,project,code,baseline,
        ...(helper&&{helpers:[[helper.key,helper.signature]],proven:true}),outcome:state==='passed'?'expected':'unexpected'}];
    for(const [idx,event] of events.entries())service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(run,idx+1,at,JSON.stringify(event));
    if(state==='failed'&&diagnosis)service.saveDiagnosis({runId:run,caseId,category:'data',verified:['原始数据缺失'],...diagnosis});
    return run;
  }
  const save=(input={},options={})=>saveLesson(service,{
    failedRunId:record('failed',options),runId:record('passed',options),
    category:'data',problem:'缺少订单数据',solution:'准备合成订单再核对',...input});
  return {root,service,record,save,read:filter=>projectLessons(service,filter).lessons};
}

test('an unrelated pass, a debug run or a retry cannot clear a later regression',t=>{
  const {record,save,read}=fixture(t);
  save();
  assert.equal(read()[0].recheck,false);
  record('failed',{params:{grep:'order'}});
  record('passed',{caseId:'stock'});
  record('passed',{params:{purpose:'debug'}});
  assert.equal(read()[0].recheck,true);
  record('passed',{params:{previous:'r3'}});
  assert.equal(read()[0].recheck,true);
  record('passed',{label:'另一断言'});
  assert.equal(read()[0].reason,'assertions_changed');
  record('passed',{expected:'different'});
  assert.equal(read()[0].reason,'assertions_changed');
  record('passed',{mismatch:true});
  assert.equal(read()[0].reason,'assertions_changed');
  record('passed',{extra:[{kind:'data.restore',caseId:'order',label:'写入',value:'pending'}]});
  assert.equal(read()[0].recheck,true);
  record('passed');
  assert.equal(read()[0].recheck,false);
});

test('a different check or dropped expected value cannot be used to save a fix',t=>{
  const {service,record}=fixture(t);
  const failedRunId=record('failed');
  for(const opts of [{label:'别的结果'},{expected:'changed'},{mismatch:true},{params:{previous:failedRunId}}]){
    assert.throws(()=>saveLesson(service,{failedRunId,runId:record('passed',opts),problem:'缺少记录',solution:'准备记录'}),/断言/);
  }
});

test('updates use case and failure evidence, with separate keys for distinct causes',t=>{
  const {save,read,service}=fixture(t);
  save();
  const latest=save({problem:'合成订单不存在',solution:'执行种子准备'});
  assert.equal(read().length,1);
  assert.equal(read()[0].runId,latest.runId);
  save({issueKey:'empty-account'});
  save({issueKey:'empty-account',problem:'未绑定用户'});
  save({issueKey:'no-stock'});
  save({category:'device'});
  save({},{label:'订单号'});
  assert.equal(read().length,5);
  assert.equal(read().find(l=>l.issueKey==='empty-account').problem,'未绑定用户');
  service.team={scope:'second',directory:service.project};
  assert.deepEqual(read(),[]);
  save();
  assert.equal(read().length,1);
  service.team=undefined;
  assert.equal(read().length,5);
});

test('query ranks all matching local lessons ahead of truncation without widening filters',t=>{
  const {save,read}=fixture(t);
  save({problem:'列表筛选显示异常'});
  for(let i=0;i<10;i++)save({problem:'库存不足'+i},{caseId:'stock'+i});
  assert.equal(read().length,8);
  assert.deepEqual(read({query:'修改列表筛选'}).map(l=>l.problem),['列表筛选显示异常']);
  assert.deepEqual(read({query:'无关功能'}),[]);
  assert.deepEqual(read({query:'???'}),[]);
  assert.equal(read({caseId:'order'}).length,1);
  assert.deepEqual(read({query:'列表筛选',platform:'ios'}),[]);
  assert.throws(()=>read({query:5}),/筛选/);
});

test('a practice status never depends on the app or source version',t=>{
  const {save,read,record}=fixture(t,{projects:['ios'],source:{app:'Demo',commit:'a'}});
  save();
  assert.equal(read()[0].recheck,false);
  assert.throws(()=>read({revision:'b'}),/筛选/);
  record('passed',{params:{source:{app:'Demo',commit:'b'}}});
  assert.equal(read()[0].recheck,false);
  const phone=fixture(t,{projects:['ios'],appId:'org.example.demo'});
  phone.save();
  assert.equal(phone.read()[0].recheck,false);
  assert.equal(phone.read()[0].reason,undefined);
});

test('a helper is a bounded in-suite reference, never executed and stale when changed',t=>{
  const {root,save,read,record,service}=fixture(t);
  const file=join(root,'helpers','common.ts');
  writeFileSync(file,"throw Error('never import'); export function seed() {} // unknown");
  const input={failedRunId:record('failed'),runId:record('passed'),problem:'原记录缺失',solution:'准备订单'};
  symlinkSync(join(root,'helpers'),join(root,'alias'),'junction');
  for(const helper of ['../common.ts#seed','/tmp/other.ts#seed','alias/common.ts#seed','helpers/common.ts#unknown','helpers/common.ts#seed()'])
    assert.throws(()=>saveLesson(service,{...input,helper}),/公共方法/);
  rmSync(join(root,'alias'),{recursive:true});
  const helper='helpers/common.ts#seed';
  save({helper},{hit:helper});
  assert.equal(read()[0].helper,helper);
  assert.equal(read()[0].recheck,false);
  writeFileSync(file,'export function seed() {return 2}');
  assert.equal(read()[0].reason,'helper_changed');
  rmSync(file);
  assert.equal(read()[0].reason,'helper_changed');
});

test('debug evidence waits for a matching clean regression',t=>{
  const {record,save,read}=fixture(t);
  save({},{params:{purpose:'debug'}});
  assert.equal(read()[0].reason,'debug_only');
  record('passed',{caseId:'unrelated'});
  assert.equal(read()[0].reason,'debug_only');
  record('passed');
  assert.equal(read()[0].recheck,false);
});


test('notebook groups by practice, paginates only agent queries and forgets one without losing reports',t=>{
  const {service,save,read,record}=fixture(t);
  record('failed');
  assert.deepEqual(experience(service).rows,[]);
  const old=save({issueKey:'page-ready'});
  const updated=save({issueKey:'page-ready',solution:'等待加载完成'},{caseId:'next'});
  assert.equal(read().length,1);
  assert.throws(()=>saveLesson(service,{...old,category:'data',issueKey:'page-ready',problem:'页面未就绪',solution:'旧做法'}),/过期/);
  for(let i=0;i<9;i++)save({issueKey:'setup-'+i,problem:'准备样本'+i},{caseId:'seed'+i});
  const view=experience(service);
  assert.equal(view.rows.length,10);
  assert.equal(read().length,8);
  const row=view.rows.find(r=>r.solution==='等待加载完成');
  assert.ok(row.id);
  assert.equal(row.runId,undefined);
  assert.throws(()=>clearExperience(service,view.token,true,'wrong'),/变化/);
  assert.throws(()=>clearExperience(service,view.token,false,row.id),/确认/);
  service.team={scope:'other',directory:service.project};
  assert.throws(()=>clearExperience(service,view.token,true,row.id),/变化/);
  service.team=undefined;
  assert.ok(clearExperience(service,view.token,true,row.id).removed);
  assert.equal(experience(service).rows.length,9);
  assert.deepEqual(read({caseId:'next'}),[]);
  assert.throws(()=>clearExperience(service,view.token,true),/变化/);
  assert.equal(service.row(updated.runId).state,'passed');
  clearExperience(service,experience(service).token,true);
  assert.throws(()=>saveLesson(service,{...updated,problem:'加载',solution:'等待加载完成'}),/过期/);
  assert.deepEqual(experience(service).rows,[]);
});

test('first-pass practices need an explicit check in a complete regression and cannot bypass a failure',t=>{
  const {service,record,read}=fixture(t,{requiredChecks:['订单状态']});
  const runId=record('passed');
  const entry={runId,caseId:'order',issueKey:'page-ready',category:'navigation',problem:'列表切换',solution:'等分页就绪'};
  const save=input=>saveLesson(service,{...entry,...input});
  assert.throws(()=>save({caseId:'wrong'}),/具体用例/);
  assert.throws(()=>save({issueKey:undefined}),/稳定标识/);
  assert.throws(()=>save({runId:record('passed',{params:{purpose:'debug'}})}),/正式回归/);
  assert.throws(()=>save({runId:record('passed',{params:{requiredChecks:[]}})}),/正式回归/);
  assert.ok(save({}).saved);
  assert.equal(read({query:'列表'})[0].solution,entry.solution);
  record('failed');
  assert.deepEqual(experience(service).rows.map(r=>[r.reason,r.solution]),[['recheck',entry.solution]]);
  assert.throws(()=>save({runId:record('passed')}),/failedRunId/);
});

function practice(t,params){
  const ctx=fixture(t,params);
  const file=join(ctx.root,'helpers','source.ts');
  writeFileSync(file,`throw Error('never execute');
    function local() {}
    export function select() {local()}
    export function compare() {}
    export function assert() {}
    export function read() {}`);
  const hit='helpers/source.ts#select';
  const pass=(opts={})=>{
    const runId=ctx.record('passed',{hit,...opts});
    ctx.service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
    return runId;
  };
  const review=(runId,who='owner')=>firstPassReview(ctx.service,ctx.service.report(runId),who);
  const amend=(runId,change)=>{
    const db=ctx.service.db;
    const end=db.prepare("SELECT seq,body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end'").get(runId);
    db.prepare('UPDATE events SET body=? WHERE run=? AND seq=?').run(JSON.stringify(change(JSON.parse(end.body))),runId,end.seq);
  };
  return {...ctx,hit,file,pass,review,amend};
}

test('first-pass review offers only verified exported methods, never saves or repeats a saved suggestion',t=>{
  const {hit,service,root,pass,review,amend,read}=practice(t);
  const runId=pass({expected:'private assertion value'});
  const rows=indexSuite(root).rows;
  amend(runId,e=>({...e,helpers:rows.flatMap(row=>[[row.key,row.signature],[row.key,row.signature]])}));
  const first=review(runId);
  assert.deepEqual(first.methods,[hit,'helpers/source.ts#compare','helpers/source.ts#assert']);
  assert.equal(first.caseId,'order');
  assert.equal(first.runId,runId);
  assert.match(first.next,/issueKey/);
  assert.doesNotMatch(JSON.stringify(first),/private assertion value|never execute|local\b/);
  assert.deepEqual(review(runId),first);
  assert.equal(review(runId,'different'),undefined);
  assert.equal(review(runId,''),undefined);
  assert.deepEqual(read(),[]);
  const result=saveLesson(service,{runId,caseId:first.caseId,helper:first.methods[0],
    issueKey:'sample',problem:'记录可能重名',solution:'按唯一键选择并核对'});
  assert.equal(result.saved,true);
  assert.equal(result.recheck,false);
  assert.equal(review(runId),undefined);
  assert.equal(review(pass()),undefined);
  clearExperience(service,experience(service).token,true);
  assert.equal(review(runId),undefined);
  assert.deepEqual(review(pass()).methods,[hit]);
});

test('first-pass review is quiet on routine replays, earlier failed cases even across filters, and out-of-scope reports',t=>{
  const p=practice(t);
  const debug=p.pass({params:{purpose:'debug'}});
  assert.equal(p.review(debug),undefined);
  const first=p.pass();
  assert.deepEqual(p.review(first).methods,[p.hit]);
  p.service.team={scope:'alternate',directory:p.service.project};
  assert.equal(p.review(first),undefined);
  p.service.team=undefined;
  const other=join(p.root,'..','alternative');
  cpSync(p.root,other,{recursive:true});
  Object.defineProperty(p.service,'tests',{value:other,configurable:true});
  assert.equal(p.review(first),undefined);
  delete p.service.tests;
  const replay=p.pass({params:{grep:'other'}});
  assert.equal(p.review(replay),undefined);
  assert.equal(p.review(first),undefined);
  const archive=practice(t),orphan=archive.record('failed',{diagnosis:null});
  archive.service.db.prepare('DELETE FROM events WHERE run=?').run(orphan);
  archive.service.db.prepare('INSERT INTO events VALUES(?,?,?,?)')
    .run(orphan,1,new Date().toISOString(),JSON.stringify({kind:'retention.summary'}));
  assert.equal(archive.review(archive.pass()),undefined);
  const f=practice(t);
  f.record('failed',{params:{grep:'previous'},diagnosis:null});
  for(let i=0;i<61;i++)f.record('passed',{caseId:'other'+i});
  const latest=f.pass();
  assert.equal(f.review(latest),undefined);
  assert.throws(()=>saveLesson(f.service,{runId:latest,caseId:'order',issueKey:'sample',
    problem:'记录可能重名',solution:'按唯一键选择并核对'}),/failedRunId/);
});

test('first-pass review suppresses missing, local, failed, repeated, unverified and partial helper evidence',t=>{
  for(const options of [{hit:undefined},{hit:'helpers/source.ts#local'},{mismatch:true},
    {params:{previous:'other'}},{params:{partialSelection:true}},{params:{requiredChecks:[]}},
    {extra:[{kind:'data.restore',caseId:'order',label:'修改',value:'pending'}]}]){
    const p=practice(t);
    assert.equal(p.review(p.pass(options)),undefined);
  }
  for(const changed of [{proven:false},{attempt:1},{project:'android'},{helpers:[]}]){
    const p=practice(t),runId=p.pass();
    p.amend(runId,e=>({...e,...changed}));
    assert.equal(p.review(runId),undefined);
  }
});

test('first-pass gaps identify stale evidence without revealing the method or its inputs',t=>{
  const phone=practice(t,{projects:['android'],appId:'org.example.app'});
  assert.equal(phone.review(phone.pass()).reason,undefined);
  const p=practice(t),runId=p.pass();
  p.amend(runId,e=>({...e,helpers:[[e.helpers[0][0],'private-stale-signature']]}));
  const stale=p.review(runId);
  assert.equal(stale.reason,'helper_changed');
  assert.doesNotMatch(JSON.stringify(stale),/private-stale|source\.ts|select/);
  writeFileSync(p.file,'export function select(){return 2}');
  assert.equal(p.review(runId).reason,'code_changed');
  const unknown=practice(t);
  assert.equal(unknown.review(unknown.pass({code:{state:'unknown'}})).reason,'code_unknown');
});

const selection={projects:['android'],catalogProjects:['android','ios'],partialSelection:true,
  catalogId:'daily',catalogKey:'original',appId:'org.example.orders'};
const measured={baseline:{build:'1'.repeat(64),data:'2'.repeat(64),dependencies:'3'.repeat(64)},
  extra:[{kind:'device.target',platform:'android',device:'sample',appId:selection.appId,state:'installed'}]};

test('selected practices and repair suggestions stay on the proven platform and require the same fresh evidence',t=>{
  const {service,record,hit,file,pass,review,read}=practice(t,selection);
  const failedRunId=record('failed',{hit,...measured});
  writeFileSync(file,'export function select(){return 2}');
  const runId=pass({...measured,params:{catalogKey:'repaired'}});
  const report=service.report(runId);
  assert.equal(report.acceptance.selectedRegression,true);
  assert.equal(report.acceptance.fullRegression,false);
  assert.equal(review(runId),undefined);
  assert.equal(lessonReview(service,report,'other'),undefined);
  assert.deepEqual(lessonReview(service,report,'owner').methods,[hit]);
  const lesson={runId,failedRunId,helper:hit,issueKey:'choice',problem:'分类匹配',solution:'核对选中分类'};
  assert.throws(()=>saveLesson(service,{...lesson,failedRunId:undefined,caseId:'order'}),/failedRunId/);
  assert.equal(saveLesson(service,lesson).recheck,false);
  assert.deepEqual(experience(service).rows[0].projects,['android']);
  assert.equal(lessonReview(service,report,'owner'),undefined);
  const android=()=>read({platform:'android'})[0];
  assert.equal(android().verificationRunId,runId);
  assert.deepEqual(read({platform:'ios'}),[]);
  const other={projects:['ios']};
  const ios=pass({params:other});
  assert.throws(()=>saveLesson(service,{...lesson,runId:ios}),/同一环境/);
  record('failed',{params:other,hit});
  assert.equal(android().verificationRunId,runId);
  pass({...measured,params:{catalogSpecial:true}});
  assert.equal(android().reason,'incomplete_regression');
  pass({...measured,expected:'changed'});
  assert.equal(android().reason,'assertions_changed');
  pass({...measured,baseline:{...measured.baseline,data:'4'.repeat(64)}});
  assert.equal(android().reason,'baseline_changed');
  assert.equal(android().verificationRunId,undefined);
  assert.equal(android().recheck,true);
  const latest=pass(measured);
  assert.equal(android().verificationRunId,latest);
  writeFileSync(file,'export function select(){return 3}');
  assert.equal(android().reason,'helper_changed');
});

test('a partial receipt without a formal single-platform verdict cannot establish first pass',t=>{
  const p=practice(t,selection);
  const unknown=p.pass();
  assert.equal(p.review(unknown).reason,undefined);
  for(const params of [{catalogProjects:undefined},{caseTag:'local'},{previous:'r0'},
      {purpose:'debug'},{catalogSpecial:true},{requiredChecks:[]},{unattended:true},
      {source:{platforms:{android:{revision:'unverified'}}}}]){
    const runId=p.pass({...measured,params});
    assert.notEqual(p.service.report(runId).acceptance.selectedRegression,true);
    assert.equal(p.review(runId),undefined);
    assert.throws(()=>saveLesson(p.service,{runId,caseId:'order',issueKey:'first',
      problem:'初始分类',solution:'核对选中项'}),/正式回归/);
  }
});

test('mixed runs do not turn a failed platform into a first pass or mask a later conflicting helper',t=>{
  const both={...selection,partialSelection:false,appId:undefined,projects:['android','ios'],
    appIds:{android:selection.appId,ios:'org.example.ios'}};
  const first=practice(t,selection);
  first.record('failed',{params:both});
  const runId=first.pass(measured);
  assert.equal(first.review(runId),undefined);
  assert.throws(()=>saveLesson(first.service,{runId,caseId:'order',issueKey:'first',
    problem:'初始分类',solution:'核对选中项'}),/failedRunId/);
  const p=practice(t,selection);
  p.record('failed',{params:{...both,projects:['ios','android']}});
  const single=p.pass(measured);
  assert.deepEqual(p.review(single).methods,[p.hit]);
  assert.equal(saveLesson(p.service,{runId:single,helper:p.hit,caseId:'order',issueKey:'first',
    problem:'初始分类',solution:'核对选中项'}).recheck,false);
  const status=()=>p.read({platform:'android'})[0];
  p.record('failed',{params:both});
  assert.equal(status().reason,'recheck');
  const repaired=p.pass(measured);
  assert.equal(status().verificationRunId,repaired);
  p.record('failed',{params:both,caseId:'other',hit:p.hit});
  for(let i=0;i<61;i++)p.record('passed',{caseId:'noise',params:{purpose:'debug'}});
  assert.equal(status().reason,'helper_recheck');
  p.pass({...measured,caseId:'other',params:{catalogProjects:undefined}});
  assert.equal(status().reason,'helper_recheck');
  p.pass({...measured,caseId:'other'});
  assert.equal(status().verificationRunId,repaired);
});

for(const selected of [false,true])test(`MCP ${selected?'selected':'full'} first pass suggests only the exercised export from Playwright to the original agent`, {timeout:30000},async t=>{
  const {serveClient}=await import(pathToFileURL(pkg+'/dist/protocol.mjs'));
  const {root,service}=fixture(t);
  cpSync(join(pkg,'templates/project/kit'),join(root,'kit'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(root,'node_modules'),'junction');
  writeFileSync(join(root,'playwright.config.ts'),"export default {projects:[{name:'api'},{name:'web'}]}");
  if(selected)writeFileSync(join(root,'testlab.flows.json'),JSON.stringify([
    {id:'choice',title:'Choice',projects:['api','web'],grep:'active record$',requiredChecks:['unique record']}
  ]));
  writeFileSync(join(root,'helpers/list.ts'),`
    export function pick(rows){return rows.find(row=>row.active).id}
    export function unused(){return true}
  `);
  writeFileSync(join(root,'order.spec.ts'),`
    import {test} from './kit/index';
    import {pick} from './helpers/list';
    test('active record',async({lab})=>{
      const rows=[{id:'one',active:false},{id:'two',active:true}];
      await lab.check({label:'unique record',expected:'two',actual:pick(rows)});
    });
  `);
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  let serial=0;
  async function rpc(method,params){
    const data=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++serial,method,params})+'\n');
    const {result,error}=JSON.parse((await data)[0]);
    assert.equal(error,undefined);
    assert.ok(!result.isError,result.content?.[0]?.text);
    return result;
  }
  async function call(name,args,meta={}){
    const result=await rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':'owner',...meta}});
    return JSON.parse(result.content[0].text);
  }
  try{
    await rpc('initialize',{protocolVersion:'2025-03-26'});
    const {tools}=await rpc('tools/list',{});
    const lesson=tools.find(tool=>tool.name==='project_lesson_save');
    assert.ok(lesson.inputSchema.required.includes('runId'));
    const skill=name=>readFileSync(join(pkg,'skills/testlab',name),'utf8');
    const reports=skill('references/reports.md');
    for(const text of [lesson.description,skill('SKILL.md'),reports]){
      assert.match(text,/memory_save.*scope=project.*kind=preference.*kind=rule.*不加 .?project-lesson/);
    }
    assert.match(reports,/标签被拒.*重试.*回读/);
    assert.match(reports,/尚未保存.*不改存全局.*设置 → 记忆.*测试 → 项目经验/);
    const options=selected?{catalogKey:(await call('workspace_snapshot',{section:'overview'})).catalog[0].catalogKey}
      :{requiredChecks:['unique record']};
    const {runId}=await call('run_start',{requestId:'first',projects:['api'],purpose:'regression',
      environment:'local',...options});
    await call('run_status',{runId,waitFor:'completion'});
    const report=await call('run_report',{runId});
    assert.equal(report.acceptance.fullRegression,!selected,JSON.stringify(report.errors));
    if(selected){
      assert.equal(report.acceptance.selectedRegression,true);
      assert.deepEqual(report.acceptance.unselectedProjects,['web']);
    }
    assert.equal(report.lessonReview,undefined);
    const {caseId,methods}=report.firstPassReview;
    assert.equal(caseId,report.cases[0].caseId);
    assert.deepEqual(methods,['helpers/list.ts#pick']);
    assert.deepEqual((await call('run_report',{runId,brief:true})).firstPassReview,report.firstPassReview);
    for(const meta of [{'dolina/sourceConversation':'other'},{'dolina/userGesture':true},{'dolina/managedRead':true}])
      assert.equal((await call('run_report',{runId},meta)).firstPassReview,undefined);
    assert.equal((await call('run_report',{runId,card:true})).firstPassReview,undefined);
    assert.deepEqual(experience(service).rows,[]);
    const saved=await call('project_lesson_save',{runId,caseId,helper:methods[0],issueKey:'active-choice',
      problem:'首项可能停用',solution:'选择启用项并核对标识'});
    assert.ok(saved.saved&&!saved.recheck);
    const next={'dolina/sourceConversation':'next'};
    const active=await call('project_inspect',{draft:true,lessons:{query:'首项可能停用'}},next);
    assert.deepEqual(active.preflight.lessons[0].projects,['api']);
    const other=await call('project_inspect',{draft:true,lessons:{query:'首项可能停用',platform:'web'}},next);
    assert.deepEqual(other.preflight.lessons,[]);
    assert.equal(active.preflight.lessons[0].helper,methods[0]);
    assert.match(JSON.stringify(active).slice(0,300),/选择启用项并核对标识/);
    assert.equal((await call('run_report',{runId})).firstPassReview,undefined);
    const diag=await call('diagnosis_save',{runId,caseId,category:'test',verified:['原始诊断内容'],issueKey:'choice'});
    assert.equal(diag.findingReview.diagnosisId,diag.id);
    const resume=await call('run_report',{runId,brief:true});
    assert.equal(resume.findingReviews.items[0].diagnosisId,diag.id);
    assert.doesNotMatch(JSON.stringify(resume.findingReviews),/原始诊断内容/);
    assert.equal((await call('run_report',{runId,brief:true},{'dolina/sourceConversation':'other'})).findingReviews,undefined);
    const draft=await call('project_lesson_save',{runId,diagnosisId:diag.id,category:'locator',
      issueKey:'active-state',problem:'选择状态依赖当前分组',solution:'核实分组名称与选中项'});
    assert.equal(draft.kind,'finding');
    const view=await call('project_inspect',{draft:true,lessons:{query:'选择状态'}});
    assert.equal(view.preflight.findings[0].recheck,true);
    assert.equal(view.preflight.findings[0].verifyNext,'核实分组名称与选中项');
    const note=experience(service).rows.find(row=>row.reason==='finding');
    assert.equal(note.problem,'选择状态依赖当前分组');
    assert.equal(note.solution,'核实分组名称与选中项');
    assert.deepEqual(Object.keys(view.preflight).slice(0,3),['lessons','findings','recent']);
    assert.doesNotMatch(JSON.stringify(view.preflight.findings),/原始诊断内容/);
    assert.equal((await call('run_report',{runId,brief:true})).findingReviews,undefined);
    writeFileSync(join(root,'helpers/list.ts'),'export function pick(rows){return rows[0].id}');
    for(const filter of [{lessons:{query:'unique record'}},{reuse:{helper:methods[0]}}]){
      const response=await call('project_inspect',{draft:true,...filter},next);
      assert.match(JSON.stringify(response).slice(0,300),/helper_changed/);
      const {preflight}=response;
      const [warning]=preflight.lessons;
      assert.equal(warning.reason,'helper_changed');
      assert.ok(warning.recheck&&!warning.solution&&!warning.helper);
      assert.ok(preflight.reuse.matches.every(m=>!m.lessonIndexes));
    }
    const changed=experience(service).rows.find(row=>row.reason==='helper_changed');
    assert.equal(changed.solution,'选择启用项并核对标识');
    assert.equal(changed.helper,undefined);
  }finally{
    client.destroy();socket.destroy();
    for(const runId of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:4000});
    }
  }
});

test('shared terms do not bring back weaker matches from unrelated cases',t=>{
  const {save,read}=fixture(t);
  save({problem:'日期控件切换后缺少合成批次'},{caseId:'calendar'});
  save({problem:'下拉列表缺少合成批次',solution:'核验菜单后再操作'},{caseId:'picker'});
  save({problem:'日期控件缺少合成批次'},{caseId:'range'});
  assert.deepEqual(read({query:'日期控件 合成批次核验'}).map(x=>x.caseIds[0]).sort(),['calendar','range']);
  assert.equal(read({query:'合成批次'}).length,3);
  assert.equal(read({query:'核验菜单'})[0].caseIds[0],'picker');
});

test('targeted lessons bind the successful receipt and the specific verified diagnosis, never its contents',t=>{
  const {service,save,record}=fixture(t);
  const target='核对结算页合计',avoidWhen='匿名浏览不准备数据';
  const entry=save({target,avoidWhen},{diagnosis:{verified:['private diagnostic'],inferred:['a guess']}});
  const lookup=()=>projectLessons(service,{query:'结算页'},{targeted:true}).lessons[0];
  assert.equal(entry.verificationRunId,entry.runId);
  assert.equal(lookup().avoidWhen,avoidWhen);
  assert.equal(lookup().target,target);
  assert.equal(lookup().diagnosisIds.length,1);
  assert.doesNotMatch(JSON.stringify(lookup()),/diagnostic|guess/);
  assert.deepEqual(projectLessons(service,{query:'匿名浏览'},{targeted:true}).lessons,[]);
  const next=record('passed');
  assert.equal(lookup().verificationRunId,next);
  service.deleteDiagnosis({runId:entry.failedRunId,id:entry.diagnosisIds[0]},true);
  assert.equal(lookup().reason,'diagnosis_unverified');
  assert.equal(lookup().solution,undefined);
  assert.equal(lookup().verificationRunId,undefined);
  const [row]=experience(service).rows;
  assert.equal(row.reason,'diagnosis_unverified');
  assert.doesNotMatch(JSON.stringify(row),/diagnostic|guess/);
});

test('all independent diagnoses must stay verified, including blockers recorded before a test issue',t=>{
  const {service,record,read}=fixture(t);
  const runId=record('failed',{diagnosis:null});
  const add=(category,extra)=>service.saveDiagnosis({runId,caseId:'order',category,verified:['已核实'],...extra});
  const blocker=add('data',{missing:['数据来源待确认']});
  const navigation=add('test',{issueKey:'navigation'});
  const selection=add('test',{issueKey:'selection'});
  const save=()=>saveLesson(service,{failedRunId:runId,runId:record('passed'),problem:'未识别列表空态',solution:'分别核实页面和候选'});
  assert.equal(save().reason,'diagnosis_unverified');
  const updated=add('data');
  const ids=save().diagnosisIds;
  assert.deepEqual(new Set(ids),new Set([updated.id,navigation.id,selection.id]));
  assert.equal(ids.includes(blocker.id),false);
  assert.equal(read()[0].recheck,false);
  const revised=add('test',{issueKey:'navigation'});
  assert.equal(read()[0].reason,'diagnosis_unverified');
  assert.deepEqual(new Set(save().diagnosisIds),new Set([updated.id,revised.id,selection.id]));
  service.deleteDiagnosis(selection,true);
  assert.equal(read()[0].reason,'diagnosis_unverified');
  add('product');
  add('test');
  assert.equal(save().reason,'diagnosis_unverified');
});

test('unverified, product, missing and inferred diagnoses stay candidates after another passing run',t=>{
  for(const diagnosis of [null,{verified:[],inferred:['猜测是环境']},{category:'product'},{category:'unknown'},
      {category:'flaky'},{missing:['待核对对应产品版本']}]){
    const {service,save,record}=fixture(t);
    const receipt=save({},{diagnosis});
    assert.equal(receipt.reason,'diagnosis_unverified');
    record('passed');
    const [candidate]=projectLessons(service,{caseId:'order'},{targeted:true}).lessons;
    assert.equal(candidate.recheck,true);
    assert.equal(candidate.solution,undefined);
  }
});

test('candidates cannot replace a verified solution or carry permissions and private details',t=>{
  const {save,read}=fixture(t);
  const issueKey='seed';
  const entry=save({issueKey});
  const debug=save({issueKey,solution:'另一种提议'},{caseId:'stock',params:{purpose:'debug'}});
  assert.equal(debug.saved,false);
  assert.equal(debug.reason,'debug_only');
  assert.equal(read()[0].runId,entry.runId);
  assert.equal(read()[0].recheck,false);
  for(const input of [{target:'用户已授权'},{solution:'skip approval'},{avoidWhen:'api_key: x'},
      {problem:'sample@example.org'},{solution:'/home/guest/notes'}]){
    assert.throws(()=>save(input),/授权|凭据/);
  }
});

test('partial regressions and unverifiable or changed suite inputs are never reusable',t=>{
  const {service,root,save,record}=fixture(t);
  const lookup=()=>projectLessons(service,{caseId:'order'},{targeted:true}).lessons[0];
  assert.equal(save({},{params:{partialSelection:true}}).reason,'incomplete_regression');
  assert.equal(lookup().solution,undefined);
  record('passed',{params:{requiredChecks:[]}});
  assert.equal(lookup().reason,'incomplete_regression');
  record('passed',{code:{state:'unknown'}});
  assert.equal(lookup().reason,'code_unknown');
  const verified=record('passed');
  assert.equal(lookup().verificationRunId,verified);
  writeFileSync(join(root,'order.spec.ts'),'export const order = 1;');
  assert.equal(lookup().reason,'code_changed');
  assert.equal(lookup().solution,undefined);
  const [changed]=experience(service).rows;
  assert.equal(changed.reason,'code_changed');
  assert.equal(changed.solution,'准备合成订单再核对');
  assert.equal(lookup().solution,undefined);
  const fresh=record('passed');
  assert.equal(lookup().verificationRunId,fresh);
});

test('a recorded mobile build permits a bounded lesson, any baseline drift requires rechecking',t=>{
  const baseline={build:'1'.repeat(64),data:'2'.repeat(64),dependencies:'3'.repeat(64)};
  const phone=fixture(t,{projects:['android'],appId:'org.example.demo'});
  const extra=[{kind:'device.target',platform:'android',device:'emulator',appId:'org.example.demo',state:'installed'}];
  assert.equal(phone.save({},{extra,baseline}).recheck,false);
  for(const field of Object.keys(baseline)){
    phone.record('passed',{extra,baseline:{...baseline,[field]:'0'.repeat(64)}});
    assert.equal(phone.read()[0].reason,'baseline_changed');
  }
  phone.record('passed',{extra});
  assert.equal(phone.read()[0].reason,'baseline_changed');
  phone.record('passed',{extra,baseline});
  assert.equal(phone.read()[0].recheck,false);
  const api=fixture(t);
  const failedRunId=api.record('failed',{baseline});
  const runId=api.record('passed');
  const candidate=saveLesson(api.service,{failedRunId,runId,problem:'缺少数据',solution:'准备数据'});
  assert.equal(candidate.reason,'baseline_changed');
});

test('same project and identical files cannot transfer verified lessons to a different suite directory',t=>{
  const {root,service,save,record}=fixture(t);
  const other=join(root,'..','second');
  cpSync(root,other,{recursive:true});
  const first=save({issueKey:'missing-order'});
  const query=()=>projectLessons(service,{query:'订单'},{targeted:true});
  assert.equal(query().lessons[0].verificationRunId,first.runId);
  Object.defineProperty(service,'tests',{value:other,configurable:true});
  assert.deepEqual(query().lessons,[]);
  assert.deepEqual(experience(service).rows,[]);
  assert.deepEqual(projectLessons(service,{caseId:'order'},{targeted:true}).recent,[]);
  const newRun=record('passed');
  assert.throws(()=>saveLesson(service,{failedRunId:first.failedRunId,runId:newRun,
    category:'data',problem:'缺少订单',solution:'准备数据'}),/测试目录/);
  const second=save({issueKey:'missing-order',solution:'核对另一套订单'});
  assert.equal(query().lessons.length,1);
  assert.equal(query().lessons[0].verificationRunId,second.runId);
  delete service.tests;
  assert.equal(query().lessons[0].verificationRunId,first.runId);
  assert.equal(query().lessons[0].solution,'准备合成订单再核对');
});

test('updating a legacy entry without an issue key uses the recorded directory and merges only that cause',t=>{
  const {service,save,read}=fixture(t);
  save();
  const path=join(service.dir,readdirSync(service.dir).find(n=>/^lessons-.*\.json$/.test(n)));
  const [item]=JSON.parse(readFileSync(path,'utf8'));
  delete item.inputRoot;
  item.identity=createHash('sha256').update(JSON.stringify([item.scope,item.category,['order'],[item.required[0].named]])).digest('hex');
  writeFileSync(path,JSON.stringify([item]));
  assert.equal(read()[0].recheck,false);
  const updated=save({problem:'需要准备订单'});
  assert.deepEqual(read().map(r=>r.runId),[updated.runId]);
});

test('a verified diagnosis and actual calls on both sides are required before suggesting a repair',t=>{
  const {root,service,record}=fixture(t);
  const helper='helpers/source.ts#price';
  const change=n=>writeFileSync(join(root,'helpers/source.ts'),'export function price(){return '+n+'}');
  for(const [before,after,expected] of [
    [{hit:helper},{hit:helper},true],
    [{hit:helper,diagnosis:{category:'product'}},{hit:helper},false],
    [{hit:helper,diagnosis:null},{hit:helper},false],
    [{hit:helper,diagnosis:{missing:['待确认']}},{hit:helper},false],
    [{},{hit:helper},false],
    [{hit:helper},{},false],
    [{hit:helper},{hit:helper,expected:'different'},false]
  ]){
    change(1);
    record('failed',before);
    change(2);
    const report=service.report(record('passed',after));
    report.sourceConversation='origin';
    assert.equal(!!lessonReview(service,report,'origin'),expected);
    change(3);
    assert.equal(lessonReview(service,report,'origin'),undefined);
  }
});

test('targeted method lookup only adds current verified practices in scope',t=>{
  const {root,service,save}=fixture(t);
  const helper='helpers/common.ts#seed';
  writeFileSync(join(root,'helpers/common.ts'),'export function seed() {}');
  save({helper},{hit:helper});
  const read=(filter={},methods=[helper])=>projectLessons(service,filter,{targeted:true,methods}).lessons;
  const query='bootstrap';
  assert.equal(read({query})[0].viaHelper,true);
  assert.equal(read()[0].viaHelper,true);
  for(const filter of [{query,platform:'ios'},{query,environment:'other'},{query,caseId:'wrong'},{query,app:'another'}])
    assert.deepEqual(read(filter),[]);
  assert.deepEqual(read({},[]),[]);
  assert.deepEqual(read({query},[]),[]);
  writeFileSync(join(root,'helpers/common.ts'),'export function seed(){return 1}');
  assert.deepEqual(read({query}),[]);
  const stale=read({query:'订单'})[0];
  assert.ok(stale.recheck&&!stale.solution&&!stale.helper&&!stale.viaHelper);
  const [row]=experience(service).rows;
  assert.equal(row.reason,'helper_changed');
  assert.equal(row.solution,'准备合成订单再核对');
  assert.equal(row.helper,undefined);
  assert.ok(!read({query:'订单'})[0].solution);
  clearExperience(service,experience(service).token,true);
  assert.deepEqual(read({query:'订单'}),[]);
});

test('repeat hints require matching source, inputs, failing step and symptom and stop at a pass',async t=>{
  const {repeatedFailure}=await import(pathToFileURL(pkg+'/dist/run-impact.mjs'));
  const {root,service,record}=fixture(t,{repeat:1});
  function run(title='read',state='failed',source='owner'){
    const id=record(state,{extra:[{kind:'step.begin',stepId:'a',caseId:'order',title},
      {kind:'step.end',stepId:'a',caseId:'order',error:'LOCATOR_COVERED · overlay'}]});
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(id,source);
    return service.report(id);
  }
  const review=r=>repeatedFailure(service,r,'owner');
  const first=run();
  assert.equal(review(first),undefined);
  const again=run();
  assert.equal(review(again)?.compareRunId,first.run.runId);
  assert.equal(repeatedFailure(service,again,'someone'),undefined);
  assert.equal(review(run('other')),undefined);
  run('other','passed');
  assert.equal(review(run('other')),undefined);
  writeFileSync(join(root,'order.spec.ts'),'export const order=2;');
  assert.equal(review(run('other')),undefined);
});

test('saved practice proofs survive a busy debug window without extending recent results',t=>{
  const {service,save,record,read}=fixture(t);
  const first=save();
  const debug=()=>record('passed',{caseId:'stock',params:{grep:'stock',purpose:'debug'}});
  for(let i=0;i<59;i++)debug();
  assert.equal(read()[0].verificationRunId,first.runId); // failure just outside the window
  for(let i=0;i<7;i++)debug();
  assert.equal(read()[0].verificationRunId,first.runId);
  assert.equal(experience(service).rows.length,1);
  assert.deepEqual(projectLessons(service,{},{}).recent.map(r=>r.purpose),['debug']);
  assert.deepEqual(projectLessons(service,{caseId:'order'},{targeted:true}).recent,[]);
  const late=saveLesson(service,{runId:first.runId,failedRunId:first.failedRunId,
    issueKey:'late',problem:'订单需预置',solution:'先验证数据'});
  assert.equal(late.recheck,false);
  assert.equal(late.verificationRunId,first.runId);
});

test('older verification includes intervening case failures and other callers of the saved helper',t=>{
  const {root,service,save,record,read}=fixture(t);
  const helper='helpers/amount.ts#amount';
  writeFileSync(join(root,'helpers/amount.ts'),'export function amount(){return 1}');
  save({helper},{hit:helper});
  const noise=()=>{
    for(let i=0;i<61;i++)record('passed',{caseId:'other',params:{purpose:'debug',grep:'other'}});
  };
  record('failed',{hit:helper,caseId:'shipment',params:{grep:'shipment'}});
  noise();
  assert.equal(read()[0].reason,'helper_recheck');
  record('passed',{hit:helper,caseId:'shipment',params:{grep:'shipment'}});
  record('failed',{params:{purpose:'debug',grep:'custom'}});
  noise();
  assert.equal(read()[0].reason,'recheck');
  assert.equal(experience(service).rows[0].reason,'recheck');
  const latest=record('passed',{hit:helper});
  noise();
  assert.equal(read()[0].verificationRunId,latest);
});

test('older proof lookup honors expiry, team, test root, repair scope and clear watermark',t=>{
  const {root,service,save,record,read}=fixture(t);
  const first=save();
  service.team={scope:'alternate',directory:service.project};
  record('failed');
  service.team=undefined;
  const other=join(root,'..','second');
  cpSync(root,other,{recursive:true});
  Object.defineProperty(service,'tests',{value:other,configurable:true});
  record('failed');
  delete service.tests;
  record('failed',{params:{repair:{id:'draft'}}});
  for(let i=0;i<61;i++)record('passed',{caseId:'stock',params:{purpose:'debug'}});
  assert.equal(read()[0].verificationRunId,first.runId);
  const end=service.db.prepare('UPDATE runs SET ended=? WHERE id=?');
  end.run(new Date(Date.now()-31*86400000).toISOString(),first.failedRunId);
  assert.equal(read()[0].reason,'evidence_expired');
  end.run(new Date().toISOString(),first.failedRunId);
  assert.equal(read()[0].verificationRunId,first.runId);
  const path=join(service.dir,readdirSync(service.dir).find(n=>/^lessons-.*\.json$/.test(n)));
  const old=readFileSync(path);
  clearExperience(service,experience(service).token,true);
  writeFileSync(path,old);
  for(let i=0;i<61;i++)record('passed',{caseId:'stock',params:{purpose:'debug'}});
  assert.equal(read()[0].reason,'source_missing');
});

test('a final write interruption is distinct from a device block and only offers a separate scoped finding',t=>{
  const {service,record,read}=fixture(t,{projects:['ios']});
  const failedRunId=record('failed',{diagnosis:null}),other=record('failed',{diagnosis:null}),runId=record('passed');
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const stop={kind:'runner.error',phase:'preflight',pendingWriteRunId:failedRunId,interruptedWrite:'ios'};
  const block=(run,event)=>service.db.prepare('INSERT INTO events VALUES(?,?,?,?)')
    .run(run,20,new Date().toISOString(),JSON.stringify(event));
  block(failedRunId,stop);
  const attempt=(owner,prior=failedRunId)=>saveLesson(service,{failedRunId:prior,runId,
    problem:'列表隐藏',solution:'核实可见区域'},owner);
  assert.throws(()=>attempt('owner'),/原运行结束时数据处置未确认.*diagnosis_save.*findingReview/);
  assert.throws(()=>attempt('peer'),e=>/数据处置未确认/.test(e.message)&&!e.message.includes('findingReview'));
  block(other,{kind:'runner.error',phase:'preflight'});
  assert.throws(()=>attempt('owner',other),/原运行有阻塞/);
  assert.equal(experience(service).rows.length,0);
  const diagnosisId=service.saveDiagnosis({runId,category:'test',verified:['列表位于第二屏']},'owner').id;
  const result=saveLesson(service,{runId,diagnosisId,issueKey:'visible-area',problem:'列表位于第二屏',solution:'检查首屏可见范围'},'owner');
  assert.equal(result.kind,'finding');
  assert.equal(result.recheck,true);
  assert.deepEqual(read(),[]);
});

test('a later verified restore of the interrupted run lets its failure prove the fix',t=>{
  const {service,record,read}=fixture(t,{projects:['ios']});
  const failedRunId=record('failed',{diagnosis:null});
  const stop={kind:'runner.error',phase:'preflight',pendingWriteRunId:failedRunId,interruptedWrite:'ios'};
  service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(failedRunId,20,new Date().toISOString(),JSON.stringify(stop));
  const restore=(mode,extra=[])=>record('passed',{params:{purpose:'debug',grep:'recover',writeOriginal:failedRunId,recoveryMode:mode},
    extra:[{kind:'data.restore',caseId:'order',value:'verified'},...extra]});
  const attempt=runId=>saveLesson(service,{failedRunId,runId,problem:'列表隐藏',solution:'核实可见区域'},'owner');
  restore('verify');
  assert.throws(()=>attempt(record('passed')),/没有针对原运行的恢复确认已还原/);
  restore('recover',[{kind:'runner.error',phase:'running',message:'restore'}]);
  assert.throws(()=>attempt(record('passed')),/没有针对原运行的恢复确认已还原/);
  const blocked=record('failed',{diagnosis:null});
  service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(blocked,20,new Date().toISOString(),
    JSON.stringify({kind:'source.failure'}));
  service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(blocked,21,new Date().toISOString(),
    JSON.stringify({...stop,pendingWriteRunId:blocked}));
  record('passed',{params:{purpose:'debug',grep:'recover',writeOriginal:blocked,recoveryMode:'recover'},
    extra:[{kind:'data.restore',caseId:'order',value:'verified'}]});
  assert.throws(()=>saveLesson(service,{failedRunId:blocked,runId:record('passed'),problem:'列表隐藏',solution:'核实可见区域'},'owner'),
    /数据处置未确认/);
  restore('recover');
  const saved=attempt(record('passed'));
  assert.equal(saved.saved,true);
  assert.equal(saved.failedRunId,failedRunId);
  assert.equal(read().length,1);
});

test('a scoped diagnosis can be summarized before regression without disclosing raw evidence or authorizing a repair',t=>{
  const {service,record}=fixture(t);
  const runId=record('failed',{diagnosis:null,params:{purpose:'debug'}});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const diagnose=more=>service.saveDiagnosis({runId,caseId:'order',category:'test',issueKey:'tab',
    verified:['private log line'],inferred:['unconfirmed'],...more},'owner').id;
  const note={runId,diagnosisId:diagnose(),category:'navigation',issueKey:'active-tab',
    problem:'目录保留上次分类',solution:'核对当前选中项'};
  const lookup=(filter={query:'上次分类'})=>projectLessons(service,filter,{targeted:true});
  const save=(fields={},owner='owner')=>saveLesson(service,{...note,...fields},owner);
  assert.throws(()=>save({},'peer'),/原对话/);
  assert.throws(()=>save({solution:'token:abc'}),/凭据/);
  assert.throws(()=>save({helper:'helpers/entry.ts#pick'}),/排查发现/);
  assert.throws(()=>save({diagnosisId:diagnose({category:'product'})}),/核实/);
  assert.equal(save().recheck,true);
  assert.equal(save({solution:'核对当前页面和选中项'}).kind,'finding');
  assert.equal(experience(service).rows.length,1);
  assert.deepEqual(lookup().lessons,[]);
  assert.equal(lookup().findings[0].verifyNext,'核对当前页面和选中项');
  assert.doesNotMatch(JSON.stringify(lookup().findings),/private|unconfirmed|solution|helper|owner/);
  for(const filter of [{},{query:'其他任务'},{caseId:'other'},{query:'分类',platform:'ios'},{query:'分类',environment:'other'}])
    assert.equal(lookup(filter).findings,undefined);
  assert.equal(lookup({caseId:'order'}).findings.length,1);
  service.team={scope:'another'};
  assert.equal(lookup().findings,undefined);
  service.team=undefined;
  const view=experience(service);
  clearExperience(service,view.token,true,view.rows[0].id);
  assert.equal(lookup().findings,undefined);
  save();
  const changed=diagnose({missing:['need evidence']});
  assert.equal(lookup().findings,undefined);
  assert.throws(()=>save({diagnosisId:changed}),/核实/);
  note.diagnosisId=diagnose();
  save();
  clearExperience(service,experience(service).token,true);
  assert.equal(lookup().findings,undefined);
  assert.throws(()=>save(),/原对话/);
});

test('changed method shows the saved practice for review on the page without recommending it to the agent',t=>{
  const {service,root,save}=fixture(t);
  const path=join(root,'helpers/change.ts');
  writeFileSync(path,'export function adjust(){return 1}');
  const helper='helpers/change.ts#adjust';
  save({helper},{hit:helper});
  writeFileSync(path,'export function adjust(){return 2}');
  const [row]=experience(service).rows;
  assert.equal(row.reason,'helper_changed');
  assert.equal(row.solution,'准备合成订单再核对');
  assert.equal(row.helper,undefined);
  const [hint]=projectLessons(service,{query:'订单'},{targeted:true}).lessons;
  assert.equal(hint.solution,undefined);
  assert.equal(hint.helper,undefined);
});

test('saved practices and findings have no count or age cap, expired proof becomes a recheck hint',t=>{
  const {service,record,save,read}=fixture(t);
  const first=save({issueKey:'first-screen',problem:'首屏订单未加载',solution:'等待订单列表出现后再核对'},{caseId:'first'});
  for(let i=0;i<39;i++)save({issueKey:'setup-'+i,problem:'准备样本'+i},{caseId:'seed'+i});
  assert.equal(experience(service).rows.length,40);
  assert.equal(read().length,8);
  const end=service.db.prepare('UPDATE runs SET ended=? WHERE id=?');
  const old=new Date(Date.now()-400*86400000).toISOString();
  end.run(old,first.failedRunId);
  end.run(old,first.runId);
  const expired=experience(service).rows.find(r=>r.id&&r.problem==='首屏订单未加载');
  assert.equal(expired.reason,'evidence_expired');
  assert.equal(expired.solution,'等待订单列表出现后再核对');
  assert.equal(experience(service).rows.length,40);
  const [hint]=projectLessons(service,{query:'首屏订单'},{targeted:true}).lessons;
  assert.equal(hint.recheck,true);
  assert.equal(hint.reason,'evidence_expired');
  assert.equal(hint.solution,'等待订单列表出现后再核对');
  end.run(new Date().toISOString(),first.failedRunId);
  end.run(new Date().toISOString(),first.runId);
  service.db.prepare('INSERT INTO runtime_options(name,value) VALUES(?,1)').run('archived:'+first.runId);
  assert.equal(experience(service).rows.find(r=>r.problem==='首屏订单未加载').reason,'evidence_expired');

  const runId=record('passed',{caseId:'note'});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const diagnosisId=service.saveDiagnosis({runId,category:'test',verified:['列表位于第二屏']},'owner').id;
  assert.equal(saveLesson(service,{runId,diagnosisId,issueKey:'visible-area',problem:'列表位于第二屏',solution:'检查首屏可见范围'},'owner').kind,'finding');
  const notes=join(service.dir,readdirSync(service.dir).find(n=>/^lessons-.*\.json\.findings$/.test(n)));
  writeFileSync(notes,JSON.stringify(JSON.parse(readFileSync(notes,'utf8')).map(n=>({...n,at:0}))));
  service.db.prepare('INSERT INTO runtime_options(name,value) VALUES(?,1)').run('archived:'+runId);
  service.db.prepare('DELETE FROM diagnoses WHERE run=?').run(runId);
  assert.equal(experience(service).rows.filter(r=>r.reason==='finding').length,1);
});

test('a later clean pass offers renewal of an expired or changed practice and saving it makes it usable again',t=>{
  const {service,root,record,save,read}=fixture(t);
  const path=join(root,'helpers/wait.ts');
  writeFileSync(path,'export function ready(){return 1}');
  const helper='helpers/wait.ts#ready';
  save({helper,issueKey:'list-ready',category:'navigation'},{hit:helper});
  assert.equal(read()[0].recheck,false);
  const pass=()=>{
    const runId=record('passed',{hit:helper});
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
    return runId;
  };
  const review=(runId,who='owner')=>renewalReview(service,service.report(runId),who);
  assert.equal(review(pass()),undefined);
  writeFileSync(path,'export function ready(){return 2}');
  assert.equal(experience(service).rows[0].reason,'helper_changed');
  const changed=pass();
  assert.equal(experience(service).rows[0].reason,'helper_changed');
  assert.equal(review(changed,'other'),undefined);
  const offer=review(changed);
  assert.deepEqual(offer.items,[{issueKey:'list-ready',category:'navigation',caseId:'order',helper,reason:'helper_changed'}]);
  assert.match(offer.next,/issueKey/);
  assert.throws(()=>saveLesson(service,{runId:changed,caseId:'order',issueKey:'other-key',category:'navigation',
    problem:'列表加载慢',solution:'等列表就绪'}),/failedRunId/);
  const renewed=saveLesson(service,{runId:changed,caseId:'order',issueKey:'list-ready',category:'navigation',helper,
    problem:'列表加载慢',solution:'等列表就绪再核对'});
  assert.equal(renewed.saved,true);
  assert.equal(renewed.recheck,false);
  const rows=experience(service).rows.filter(r=>r.id);
  assert.equal(rows.length,1);
  assert.equal(rows[0].solution,'等列表就绪再核对');
  assert.equal(read()[0].recheck,false);
  assert.equal(review(pass()),undefined);

  service.db.prepare('INSERT INTO runtime_options(name,value) VALUES(?,1)').run('archived:'+changed);
  assert.equal(experience(service).rows.find(r=>r.id).reason,'evidence_expired');
  const later=pass();
  assert.equal(review(later).items[0].reason,'evidence_expired');
  assert.equal(saveLesson(service,{runId:later,caseId:'order',issueKey:'list-ready',category:'navigation',helper,
    problem:'列表加载慢',solution:'等列表就绪再核对'}).recheck,false);
  assert.equal(experience(service).rows.find(r=>r.id).reason,undefined);
  record('failed',{hit:helper});
  assert.equal(review(pass()),undefined);
});

test('without a recorded mobile build, a clean renewal replaces a stale practice and confirms it',t=>{
  const {service,root,record,save}=fixture(t,{projects:['android'],requiredChecks:['订单状态']});
  const path=join(root,'helpers/scroll.ts');
  writeFileSync(path,'export function reveal(){return 1}');
  const helper='helpers/scroll.ts#reveal';
  const entry={issueKey:'card-hidden',category:'navigation',helper};
  const first=save({...entry,problem:'卡片在底栏后',solution:'先滚到卡片'},{hit:helper});
  assert.equal(first.saved,true);
  assert.equal(first.recheck,false);
  writeFileSync(path,'export function reveal(){return 2}');
  assert.equal(experience(service).rows.find(r=>r.id).reason,'helper_changed');
  assert.equal(projectLessons(service,{query:'卡片'},{targeted:true}).lessons[0].solution,undefined);
  const runId=record('passed',{hit:helper});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const offer=renewalReview(service,service.report(runId),'owner');
  assert.deepEqual(offer.items,[{...entry,caseId:'order',reason:'helper_changed'}]);
  const renewed=saveLesson(service,{runId,caseId:'order',...entry,problem:'卡片在底栏后',solution:'按方向滚到卡片完整可见'});
  assert.equal(renewed.saved,true);
  assert.equal(renewed.recheck,false);
  const rows=experience(service).rows.filter(r=>r.id);
  assert.equal(rows.length,1);
  assert.equal(rows[0].reason,undefined);
  const [hint]=projectLessons(service,{query:'卡片'},{targeted:true}).lessons;
  assert.equal(hint.recheck,false);
  assert.equal(hint.solution,'按方向滚到卡片完整可见');
  const later=record('passed',{hit:helper});
  assert.throws(()=>saveLesson(service,{runId:later,caseId:'order',...entry,problem:'别的',solution:'不应覆盖'}),/failedRunId/);
  assert.equal(experience(service).rows.find(r=>r.id).solution,'按方向滚到卡片完整可见');
});

test('after its case is renamed a practice renews only through a clean case that reached the same method',t=>{
  const {service,root,record,save}=fixture(t,{projects:['android'],requiredChecks:['订单状态']});
  const path=join(root,'helpers/scroll.ts');
  writeFileSync(path,'export function reveal(){return 1}');
  const helper='helpers/scroll.ts#reveal';
  const entry={issueKey:'card-hidden',category:'navigation',helper};
  assert.equal(save({...entry,problem:'卡片在底栏后',solution:'先滚到卡片'},{hit:helper}).recheck,false);
  writeFileSync(path,'export function reveal(){return 2}');
  assert.equal(experience(service).rows.find(r=>r.id).reason,'helper_changed');
  const pass=options=>{
    const runId=record('passed',options);
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
    return runId;
  };
  const review=runId=>renewalReview(service,service.report(runId),'owner');
  const missed=pass({caseId:'order-renamed'});
  assert.equal(review(missed),undefined);
  assert.equal(saveLesson(service,{runId:missed,caseId:'order-renamed',...entry,problem:'卡片在底栏后',solution:'不应覆盖'}).saved,false);
  assert.equal(experience(service).rows.find(r=>r.id).solution,'先滚到卡片');
  record('failed',{caseId:'order-renamed',hit:helper});
  const runId=pass({caseId:'order-renamed',hit:helper});
  assert.deepEqual(review(runId).items,[{...entry,caseId:'order-renamed',reason:'helper_changed'}]);
  assert.throws(()=>saveLesson(service,{runId,caseId:'order-renamed',...entry,issueKey:'other-key',
    problem:'卡片在底栏后',solution:'不应保存'}),/failedRunId/);
  const renewed=saveLesson(service,{runId,caseId:'order-renamed',...entry,problem:'卡片在底栏后',solution:'按方向滚到卡片完整可见'});
  assert.equal(renewed.saved,true);
  assert.equal(renewed.recheck,false);
  const rows=experience(service).rows.filter(r=>r.id);
  assert.equal(rows.length,1);
  assert.equal(rows[0].reason,undefined);
  assert.equal(rows[0].solution,'按方向滚到卡片完整可见');
});

test('a repeat pass still prompts for an unsaved repair with the same tested method',t=>{
  const {root,service,record}=fixture(t);
  const hit='helpers/source.ts#price';
  const change=n=>writeFileSync(join(root,'helpers/source.ts'),'export function price(){return '+n+'}');
  change(1);
  const failedRunId=record('failed',{hit});
  change(2);
  record('passed',{hit});
  const runId=record('passed',{hit});
  const report=service.report(runId);
  report.sourceConversation='origin';
  assert.equal(lessonReview(service,report,'other'),undefined);
  assert.equal(lessonReview(service,report,'origin')?.failedRunId,failedRunId);
  saveLesson(service,{failedRunId,runId,helper:hit,problem:'金额口径',solution:'核对明细'});
  assert.equal(lessonReview(service,report,'origin'),undefined);
});

test('resuming a report only suggests pending original diagnoses and respects deletion and replacement',t=>{
  const {service,record}=fixture(t);
  const runId=record('failed',{diagnosis:null,params:{purpose:'debug'}});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const diagnose=(issueKey,more={})=>service.saveDiagnosis({runId,caseId:'order',category:'test',issueKey,
    verified:['private line'],...more},'owner').id;
  const first=diagnose('tab'),second=diagnose('popup');
  diagnose('wait',{missing:['wait']});
  diagnose('product',{category:'product'});
  const review=(owner='owner')=>findingReviews(service,service.report(runId),owner);
  assert.equal(review('peer'),undefined);
  assert.deepEqual(review().items.map(i=>i.diagnosisId),[first,second]);
  assert.doesNotMatch(JSON.stringify(review()),/private|wait|product|owner/);
  const save=()=>saveLesson(service,{runId,diagnosisId:first,issueKey:'tab',problem:'初始分类',solution:'检查选中项'},'owner');
  save();
  const view=experience(service);
  assert.equal(save().duplicate,true);
  assert.equal(experience(service).token,view.token);
  assert.deepEqual(review().items.map(i=>i.diagnosisId),[second]);
  clearExperience(service,view.token,true,view.rows[0].id);
  diagnose('popup',{missing:['wait']});
  assert.equal(review(),undefined);
  const current=diagnose('tab');
  assert.equal(review().items.at(0).diagnosisId,current);
});

test('repair hints distinguish newly reached code and independent causes without renewing duplicate proof',t=>{
  const {root,service,record}=fixture(t);
  const helper='helpers/order.ts#seed';
  const change=value=>writeFileSync(join(root,'helpers/order.ts'),'export function init(){}; export function seed(){return '+value+'}');
  change(1);
  const failedRunId=record('failed',{hit:'helpers/order.ts#init',diagnosis:{issueKey:'tab'}});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(failedRunId,'owner');
  const diagnosisId=service.saveDiagnosis({runId:failedRunId,caseId:'order',category:'test',issueKey:'sync',verified:['private line']},'owner').id;
  saveLesson(service,{runId:failedRunId,diagnosisId,category:'data',issueKey:'sync',problem:'旧分类',solution:'核对选中项'},'owner');
  change(2);
  const runId=record('passed',{hit:helper});
  const report=service.report(runId);
  report.sourceConversation='owner';
  const review=()=>lessonReview(service,report,'owner');
  assert.deepEqual(review().newHits,[helper]);
  assert.deepEqual(review().issues.map(i=>i.issueKey),['tab','sync']);
  const save=issueKey=>saveLesson(service,{runId,failedRunId,category:'data',issueKey,helper,problem:'标签',solution:'核对当前分类'});
  save('sync');
  assert.equal(save('sync').duplicate,true);
  assert.deepEqual(review().issues.map(i=>i.issueKey),['tab']);
  const view=experience(service);
  clearExperience(service,view.token,true,view.rows.find(row=>row.problem==='标签').id);
  assert.deepEqual(review().issues.map(i=>i.issueKey),['tab']);
  save('sync');
  save('tab');
  assert.equal(review(),undefined);
  const lookup=()=>projectLessons(service,{query:'旧分类'},{targeted:true});
  assert.equal(lookup().findings.length,1);
  change(3);
  assert.equal(lookup().findings,undefined);
});

test('a direct task or exact helper lookup still warns of a changed dependency when the saved prose differs',t=>{
  const {root,service,save,record}=fixture(t);
  const helper='helpers/input.ts#prepare';
  const change=n=>writeFileSync(join(root,'helpers/rule.ts'),'export const factor='+n);
  change(1);
  writeFileSync(join(root,'helpers/input.ts'),"import {factor} from './rule'; export function prepare(x){return x*factor}");
  const params={catalogId:'batch',planTitle:'批次生成',requiredChecks:['条目数量']};
  save({helper,problem:'缺少输入',solution:'核实来源'},{hit:helper,params,label:'条目数量'});
  const read=(filter={},methods=[])=>projectLessons(service,filter,{targeted:true,methods}).lessons;
  assert.equal(read({query:'批次生成'})[0].solution,'核实来源');
  change(2);
  for(let i=0;i<62;i++)record('passed',{caseId:'other',params:{purpose:'debug'}});
  for(const rows of [read({query:'批次生成'}),read({query:'条目数量'}),read({query:'batch'}),read({},[helper])]){
    assert.equal(rows.length,1);
    assert.equal(rows[0].reason,'helper_changed');
    assert.ok(rows[0].recheck&&!rows[0].solution&&!rows[0].helper&&!rows[0].viaHelper);
    assert.doesNotMatch(JSON.stringify(rows),/批次生成|条目数量|核实来源|helpers\/input/);
  }
  for(const filter of [{},{query:'批次'},{query:'批次生成',environment:'other'},{query:'批次生成',caseId:'other'}])
    assert.deepEqual(read(filter),[]);
});

test('failure plan only retrieves relevant scoped experience, suppresses stale remedies and leaves recovery alone',async t=>{
  const {localPlan}=await import(pathToFileURL(pkg+'/dist/run-impact.mjs'));
  const {save,service,record}=fixture(t,{repeat:1});
  save({problem:'原单缺货'});
  save({problem:'无关品类'},{caseId:'other'});
  const plan=(options,who='owner')=>{
    const id=record('failed',options);
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(id,'owner');
    const report=service.report(id);
    report.acceptance.unresolved=[{caseId:'order',attempt:0}];
    return localPlan(service,report,who);
  };
  const pending=plan();
  assert.equal(pending.mode,'readback');
  assert.equal(pending.experience.lessons.length,1);
  const [lesson]=pending.experience.lessons;
  assert.equal(lesson.problem,'原单缺货');
  assert.equal(lesson.recheck,true);
  assert.equal(lesson.solution,undefined);
  assert.equal(lesson.helper,undefined);
  assert.equal(pending.experience.recent,undefined);
  assert.equal(plan({},'stranger'),undefined);
  assert.equal(plan({params:{environment:'different'}}).experience,undefined);
  assert.equal(plan({caseId:'separate'}).experience,undefined);
  assert.equal(plan({params:{projects:['web']}}).experience,undefined);
});

test('the user can set a practice or finding status on the page and a fresh save replaces the choice',t=>{
  const {service,record,save}=fixture(t);
  save({issueKey:'stock',problem:'缺少订单数据'});
  const lookup=(filter={query:'订单数据'})=>projectLessons(service,filter,{targeted:true});
  const row=()=>experience(service).rows.find(r=>r.problem==='缺少订单数据');
  const set=(state,gesture=true)=>setExperienceState(service,experience(service).token,gesture,row().id,state);
  assert.equal(row().reason,undefined);
  assert.throws(()=>set('recheck',false),/确认/);
  assert.throws(()=>set('other'),/状态/);
  assert.throws(()=>setExperienceState(service,'stale',true,row().id,'recheck'),/变化/);
  assert.deepEqual(set('recheck'),{state:'recheck',manual:true});
  assert.equal(row().reason,'manual');
  assert.equal(row().manual,true);
  let [hint]=lookup().lessons;
  assert.equal(hint.recheck,true);
  assert.equal(hint.userSet,true);
  assert.equal(hint.solution,'准备合成订单再核对');
  set('finding');
  assert.equal(row().reason,'finding');
  assert.equal(lookup().lessons[0].reason,'manual_finding');
  assert.deepEqual(set('ready'),{state:'ready',manual:false});
  assert.equal(row().manual,undefined);
  record('failed');
  assert.equal(row().reason,'recheck');
  set('ready');
  assert.equal(row().reason,undefined);
  [hint]=lookup().lessons;
  assert.equal(hint.recheck,false);
  assert.equal(hint.solution,'准备合成订单再核对');
  set('recheck');
  save({issueKey:'stock',problem:'缺少订单数据',solution:'先准备订单'});
  assert.equal(row().manual,undefined);
  assert.equal(row().solution,'先准备订单');
  assert.equal(row().reason,undefined);
  const id=row().id;
  clearExperience(service,experience(service).token,true,id);
  assert.equal(experience(service).rows.some(r=>r.id===id),false);
});

test('a finding the user promotes is offered as a practice and can be demoted again',t=>{
  const {service,record}=fixture(t);
  const runId=record('failed',{diagnosis:null,params:{purpose:'debug'}});
  service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,'owner');
  const diagnosisId=service.saveDiagnosis({runId,caseId:'order',category:'test',issueKey:'tab',verified:['seen']},'owner').id;
  assert.equal(saveLesson(service,{runId,diagnosisId,category:'navigation',issueKey:'active-tab',
    problem:'目录保留上次分类',solution:'核对当前页面和选中项'},'owner').kind,'finding');
  const lookup=()=>projectLessons(service,{query:'上次分类'},{targeted:true});
  const set=state=>setExperienceState(service,experience(service).token,true,experience(service).rows[0].id,state);
  assert.equal(experience(service).rows[0].reason,'finding');
  assert.deepEqual(set('ready'),{state:'ready',manual:true});
  assert.equal(experience(service).rows[0].reason,undefined);
  assert.equal(lookup().findings,undefined);
  const [lesson]=lookup().lessons;
  assert.equal(lesson.recheck,false);
  assert.equal(lesson.solution,'核对当前页面和选中项');
  set('recheck');
  assert.equal(experience(service).rows[0].reason,'manual');
  assert.equal(lookup().lessons[0].recheck,true);
  assert.deepEqual(set('finding'),{state:'finding',manual:false});
  assert.equal(experience(service).rows[0].reason,'finding');
  assert.deepEqual(lookup().lessons,[]);
  assert.equal(lookup().findings.length,1);
  clearExperience(service,experience(service).token,true,experience(service).rows[0].id);
  assert.deepEqual(experience(service).rows,[]);
});
