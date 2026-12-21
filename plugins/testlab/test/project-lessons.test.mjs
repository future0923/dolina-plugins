import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const {Runs}=await import(pathToFileURL(pkg+'/dist/runs.mjs'));
const {projectLessons,saveLesson,experience,clearExperience}=await import(pathToFileURL(pkg+'/dist/project-lessons.mjs'));
function fixture(t,base={}) {
  const root=mkdtempSync(join(tmpdir(),'testlab-local-lessons-'));
  writeFileSync(join(root,'playwright.config.ts'),'export default {}');
  const service=new Runs(root,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  let id=0;
  function record(state,{caseId='order',label='订单状态',expected='ok',params={},mismatch=false,extra=[]}={}) {
    const run='r'+ ++id,at=new Date().toISOString();
    const options={projects:['api'],environment:'local',team:service.team,...base,...params};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(run,run,JSON.stringify(options),state,process.pid,at,at);
    const events=[{kind:'case.begin',caseId,project:options.projects[0]},
      {kind:'check',caseId,data:{label,expected,actual:state==='passed'&&!mismatch?expected:'bad'}},
      ...extra,{kind:'case.end',caseId,result:state,outcome:state==='passed'?'expected':'unexpected'}];
    for(const [idx,event] of events.entries())service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(run,idx+1,at,JSON.stringify(event));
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
  const {root,save,read}=fixture(t);
  const file=join(root,'common.ts');
  writeFileSync(file,"throw Error('never import'); export function seed() {}");
  symlinkSync(file,join(root,'alias.ts'));
  for(const helper of ['../common.ts#seed','/tmp/other.ts#seed','alias.ts#seed','common.ts#unknown','common.ts#seed()'])
    assert.throws(()=>save({helper}),/公共方法/);
  save({helper:'common.ts#seed'});
  assert.equal(read()[0].helper,'common.ts#seed');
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
