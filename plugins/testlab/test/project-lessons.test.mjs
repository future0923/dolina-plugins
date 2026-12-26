import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,cpSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const {Runs}=await import(pathToFileURL(pkg+'/dist/runs.mjs'));
const {projectLessons,lessonReview,saveLesson,experience,clearExperience}=await import(pathToFileURL(pkg+'/dist/project-lessons.mjs'));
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

test('source changes, user-specified revisions and unknown device builds require rechecking',t=>{
  const {save,read,record}=fixture(t,{projects:['ios'],source:{app:'Demo',commit:'a'}});
  save();
  assert.equal(read()[0].recheck,false);
  assert.equal(read({revision:'b'})[0].reason,'revision_changed');
  record('passed',{params:{source:{app:'Demo',commit:'b'}}});
  assert.equal(read()[0].reason,'revision_changed');
  const phone=fixture(t,{projects:['ios'],appId:'org.example.demo'});
  phone.save();
  assert.equal(phone.read()[0].reason,'revision_unknown');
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
  assert.equal(experience(service).rows.length,0);
  assert.throws(()=>save({runId:record('passed')}),/failedRunId/);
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
  assert.deepEqual(experience(service).rows,[]);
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
