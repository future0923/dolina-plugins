import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {indexSuite,locatorEdit,publishLocator} from './code-index.mjs';
import {readSuite,suiteDigest} from './team-files.mjs';
import {baseline,proof,verified as coversOriginal} from './project-lessons.mjs';
import {currentDiagnoses} from './workflow.mjs';
import {readSuiteLease,editSuite} from './resource-lock.mjs';

const scope=()=>Error('REPAIR_SCOPE · 需要原会话、原始失败和可独立只读重跑的单项目完整范围');
const changed=()=>Error('REPAIR_CHANGED · 工程或原始证据已变，请保留双方修改并重新核对');
const hash=value=>createHash('sha256').update(value).digest('hex');
const request=id=>'repair-'+id;
const read=root=>readSuite(root,{complete:true});
const item=(suite,file)=>suite.files.find(f=>f.path===file);

function events(service,runId,kind){
  return service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')=? ORDER BY seq")
    .all(runId,kind).map(r=>JSON.parse(r.body));
}

// A suite copy isolates files, not remote side effects. The caller must still
// confirm read-only replay is appropriate. Reject contradictory runtime evidence,
// even when a later step restored the data or omitted the API account binding.
function writeObserved(service,report){
  if(report.cases.some(c=>c.attempts.some(a=>a.restoration?.length||a.steps.some(step=>
    step.category==='pw:api'&&/^(?:request\.)?(?:POST|PUT|PATCH|DELETE)\b/i.test(step.title)))))return true;
  return !!service.db.prepare(`SELECT 1 FROM events WHERE run=? AND
    (json_extract(body,'$.kind')='data.restore' OR
    (json_extract(body,'$.kind') IN ('http','network.request') AND
     upper(trim(coalesce(json_extract(body,'$.data.method'),''))) NOT IN ('GET','HEAD','OPTIONS')))
    LIMIT 1`).get(report.run.runId);
}

function original(service,args,source,diagnosisId){
  const {runId,caseId,identity,effect}=args;
  const report=service.report(runId),p=JSON.parse(service.row(runId).params);
  const platform=p.projects[0];
  const slot=service.active.get(runId);
  const live=report.run.state==='running'&&slot?.sourceConversation===source&&slot.watchFailures&&!slot.cancelling;
  if(service.team||service.switching||report.sourceConversation!==source||(!live&&report.run.state!=='failed')||
      report.run.archived||report.sourcePlan||report.errors.length||
      p.projects.length!==1||p.team||p.repair||p.source||p.previous||p.writeBinding||p.apiBinding||
      p.file||p.grep||p.catalogKey||p.partialSelection||p.repeat!==1||p.retries||
      (['ios','android'].includes(platform)&&(!p[platform+'Device']||!(p.appId||p.appIds?.[platform])))||
      report.acceptance.unresolved.length||(!live&&report.acceptance.missing)||report.cases.some(c=>c.project!==platform)||
      !report.cases.some(c=>c.caseId===caseId&&c.result==='failed'))throw scope();
  if(writeObserved(service,report))throw Error('REPAIR_WRITE · 检测到变更或恢复记录，请先查证副作用，不在副本重放');
  if(report.diagnoses.some(d=>d.category==='product'&&d.verified?.length))
    throw Error('REPAIR_ASSERTION · 已有产品问题证据，保留原始失败并核实影响');
  const eligible=currentDiagnoses(report.diagnoses).filter(d=>d.caseId===caseId&&d.sourceConversation===source&&
    d.category==='test'&&d.verified.length&&!d.missing?.length);
  if(diagnosisId===undefined&&eligible.length>1)
    throw Error('REPAIR_DIAGNOSIS · 同一用例有多项测试问题，请用 diagnosisId 指定对应的 diagnosisReview.items[].id');
  const diagnosis=diagnosisId===undefined?eligible[0]:eligible.find(d=>d.id===diagnosisId);
  if(!diagnosis)throw Error('REPAIR_DIAGNOSIS · 核对当前证据，用 diagnosis_save 记录该用例已核实且无证据缺口的测试代码问题');
  const required=[...p.requiredChecks??[],...p.requiredChecksByProject?.[platform]??[]];
  if(identity===effect||![identity,effect].every(label=>required.includes(label)))throw Error('REPAIR_CHECKS · 请分别指定原必验项中的对象身份与业务效果');
  return {report,p,diagnosis};
}

function hits(service,runId,key,signature){
  return events(service,runId,'case.end').filter(e=>e.helpers?.some(([k,s])=>k===key&&s===signature));
}

// Only completed cases are facts while the original worker still owns the
// suite. Rebuild the full baseline after teardown, including dynamic callers.
function collect(service,record,report){
  const {draft,key,originalSignature}=record;
  const completed=report.cases.filter(c=>c.result);
  const ends=events(service,draft.runId,'case.end');
  const callers=ends.filter(e=>e.helpers?.some(([k])=>k===key));
  if(callers.some(e=>!e.helpers.some(([k,s])=>k===key&&s===originalSignature)))throw changed();
  if(!callers.some(e=>e.caseId===draft.caseId&&e.result==='failed'))throw Error('REPAIR_HIT · 失败用例没有命中该版本的方法');
  if(report.run.state==='failed'&&(completed.length!==report.cases.length||
      completed.length!==report.planned||completed.some(c=>c.attempts.length!==1||!['passed','failed'].includes(c.result))))throw scope();
  record.assertions=completed.map(proof);
  record.baseline=baseline(report);
  if(record.assertions.some(c=>c.invalid)||ends.some(e=>e.groupAssertionFailed))
    throw Error('REPAIR_ASSERTION · 原断言异常，保留产品问题并独立核实');
  draft.sourceState=report.run.state;
  draft.callers=callers.map(e=>e.caseId);
  draft.unboundOriginal=unbound(completed);
  draft.originalResults=results({cases:completed});
}

function unbound(cases){
  return cases.filter(c=>c.attempts.length!==1||c.attempts[0].code?.state!=='matched').map(c=>c.caseId);
}

function refresh(service,record,source){
  const {draft}=record;
  const {report,p}=original(service,draft,source,draft.diagnosis);
  if(record.originalSignature)collect(service,record,report);
  return p;
}

function prepare(service,args,source){
  const {runId,caseId,helper,from,to,identity,effect}=args;
  if(args.id!==undefined||[runId,caseId,helper,from,to,identity,effect].some(v=>typeof v!=='string'||!v.trim()))throw scope();
  const {report,diagnosis}=original(service,args,source,args.diagnosisId);
  const lease=readSuiteLease(service,service.tests);
  try{
    const root=lease.root,suite=read(root),before=suiteDigest(suite);
    const start=events(service,runId,'run.begin')[0];
    if(start?.inputDigest!==before||start.inputRoot!==hash(root))throw changed();
    const index=indexSuite(root);
    if([...index.files].some(([file,mod])=>item(suite,file)?.content!==mod.code))throw changed();
    const {row,content,diff,signature}=locatorEdit(index,helper,from,to);
    const affected=[...row.impact??[]].map(({file,line})=>({file,line}));
    const draft={id:randomUUID(),runId,caseId,helper,identity,effect,diagnosis:diagnosis.id,
      before,diff,affected,state:'prepared'};
    const prior=item(suite,row.file).content;
    item(suite,row.file).content=content;
    draft.after=suiteDigest(suite);
    const record={draft,suite,prior,root,key:row.key,signature,originalSignature:row.signature};
    collect(service,record,report);
    return record;
  }finally{lease.close();}
}

function results(report){
  return report.cases.map(({caseId,result})=>({caseId,result}));
}

function evaluate(service,record,runId,formal=false){
  const {draft,key,signature}=record;
  const report=service.report(runId);
  const attempts=hits(service,runId,key,signature);
  const actual=attempts.map(e=>e.caseId);
  const missingCallers=draft.callers.filter(id=>!actual.includes(id));
  const starts=events(service,runId,'case.begin');
  const matches=(entry,e)=>e.line===entry.line&&(e.sourceFile??e.file)===entry.file;
  const uncovered=draft.affected.filter(a=>!starts.some(e=>matches(a,e)&&actual.includes(e.caseId)));
  const missing=draft.affected.filter(a=>!starts.some(e=>matches(a,e)));
  const checks=[draft.identity,draft.effect];
  // A generated test can share its declaration line with another case.
  // Keep case ids even if one of the siblings exercised this helper.
  const position=e=>({file:e.sourceFile??e.file,line:e.line,caseId:e.caseId});
  const dynamic=starts.filter(e=>actual.includes(e.caseId)&&!draft.affected.some(a=>matches(a,e))).map(position);
  const followUp=starts.filter(e=>!actual.includes(e.caseId)&&
    (draft.callers.includes(e.caseId)||draft.affected.some(a=>matches(a,e)))).map(position);
  const incompleteChecks=attempts.filter(e=>{
    const evidence=report.cases.find(c=>c.caseId===e.caseId)?.attempts[0]?.checks;
    return !e.proven||e.result!=='passed'||e.attempt||checks.some(label=>!evidence?.some(c=>
      c.label===label&&Object.hasOwn(c,'expected')&&isDeepStrictEqual(c.actual,c.expected)));
  }).map(e=>e.caseId);
  const unboundCases=unbound(report.cases);
  const baselineChanged=!record.baseline||baseline(report)!==record.baseline;
  const appropriate=formal?report.acceptance?.fullRegression:
    report.run.repair?.id===draft.id&&report.run.purpose==='debug';
  const writes=writeObserved(service,report);
  const verified=draft.sourceState!=='running'&&appropriate&&!writes&&
    draft.unboundOriginal?.length===0&&!unboundCases.length&&
    !baselineChanged&&report.acceptance?.allVerified&&coversOriginal(report,record.assertions)&&
    events(service,runId,'run.begin')[0]?.inputDigest===draft.after&&
    !missing.length&&report.cases.length===draft.originalResults.length&&
    draft.originalResults.every(c=>report.cases.some(item=>item.caseId===c.caseId&&item.attempts.length===1))&&
    !missingCallers.length&&!incompleteChecks.length;
  const pending=['queued','building','running'].includes(report.run.state);
  const waiting=report.run.state==='queued'&&draft.sourceState==='running';
  return {runId,state:waiting?'waiting_for_release':pending?'verifying':verified?'verified':'unverified',
    ...(pending&&{nextForResult:waitFor(waiting?draft.runId:runId)}),
    verification:{result:report.run.state,actual,dynamic,results:results(report),...(writes&&{writeObserved:true}),
      ...(!pending&&{uncovered,missing,missingCallers,incompleteChecks,unboundCases,baselineChanged,followUp})}};
}

// Link evidence only. Never start a regression, change its outcome, or treat
// an earlier passing run with similar case names as this candidate's result.
function linkRegression(service,record,runId,source,attempt){
  const {draft}=record;
  if(draft.state!=='applied'||!draft.appliedAt||typeof runId!=='string'||attempt?.state!=='verified')throw scope();
  if(draft.regressionRunId&&draft.regressionRunId!==runId)throw Error('REPAIR_LINKED · 已关联正式回归');
  const row=service.row(runId),p=JSON.parse(row.params),original=JSON.parse(service.row(draft.runId).params);
  const owner=service.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId);
  if(owner?.conversation!==source||row.started<draft.appliedAt||p.repair||p.previous||p.team||p.source||
      p.writeBinding||p.apiBinding||p.catalogKey||p.file||p.grep||p.repeat!==1||p.retries||
      ['projects','environment','requiredChecks','requiredChecksByProject','androidDevice','iosDevice','appId','appIds']
        .some(key=>!isDeepStrictEqual(p[key],original[key]))||
      events(service,runId,'run.begin')[0]?.inputRoot!==hash(record.root))throw scope();
  const result=evaluate(service,record,runId,true);
  if(result.state!=='verified'||attempt.verification.actual.some(id=>!result.verification.actual.includes(id)))
    throw Error('REPAIR_UNVERIFIED · 需要写回后同一工程、版本、调用者与验收范围的完整正式回归');
  draft.regressionRunId=runId;
}

const waitFor=runId=>({name:'run_status',arguments:{runId,waitFor:'completion'}});

function publish(service,record,rollback){
  const {draft,suite,prior,root}=record;
  editSuite(service,(current,recordChange)=>{
    const expected=rollback?draft.after:draft.before;
    if(current!==root||suiteDigest(read(current))!==expected)throw changed();
    const file=draft.diff.file,after=item(suite,file).content;
    publishLocator(current,recordChange,file,rollback?after:prior,rollback?prior:after);
  });
}

// The private store is separate from the run writer. Only a literal diff and
// references to evidence are exposed. Never serialize the suite into run params.
export function caseRepair(service,args,source,host,project){
  if(service.team||typeof source!=='string'||!source.trim())throw scope();
  const owner=hash(source);
  const db=new DatabaseSync(join(service.dir,'case-repairs.sqlite'));
  try{
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY,owner TEXT,body TEXT)');
    const {action,id}=args;
    if(action==='prepare'){
      const record=prepare(service,args,source);
      // A lost prepare reply must not create a second runnable copy. Rebuild
      // and validate the current evidence before reusing an existing id.
      const draft=record.draft;
      // Recording another diagnosis must not create a second runnable copy
      // of exactly the same change, even under a different issue key.
      const prior=db.prepare(`SELECT id,json_extract(body,'$.draft.diagnosis') AS diagnosis FROM drafts WHERE owner=? AND
        json_extract(body,'$.draft.state')='prepared' AND json_extract(body,'$.draft.runId')=? AND
        json_extract(body,'$.draft.caseId')=? AND
        json_extract(body,'$.draft.before')=? AND json_extract(body,'$.draft.after')=? AND
        json_extract(body,'$.draft.helper')=? AND json_extract(body,'$.draft.identity')=? AND
        json_extract(body,'$.draft.effect')=? LIMIT 1`).get(owner,draft.runId,draft.caseId,
          draft.before,draft.after,draft.helper,draft.identity,draft.effect);
      if(prior&&prior.diagnosis!==draft.diagnosis)
        throw Error('REPAIR_DIAGNOSIS · 相同修改已有候选，请用 status 核实原候选 '+prior.id+'，不要重复安排复验');
      if(prior)draft.id=prior.id;
      else db.prepare('INSERT INTO drafts VALUES(?,?,?)').run(draft.id,owner,JSON.stringify(record));
      db.exec('COMMIT');
      return record.draft;
    }
    if(typeof id!=='string'||Object.keys(args).length!==(action==='link'?3:2))throw scope();
    const row=db.prepare('SELECT body FROM drafts WHERE id=? AND owner=?').get(id,owner);
    if(!row)throw scope();
    const record=JSON.parse(row.body),{draft}=record;
    const run=service.db.prepare('SELECT id,params FROM runs WHERE request=?').get(request(id));
    if(run&&JSON.parse(run.params).repair?.id!==id)throw scope();
    if(action==='cancel'){
      if(draft.state!=='prepared')throw Error('REPAIR_BUSY · 已写回用 rollback');
      if(run&&service.waiting.has(run.id))service.cancel(run.id);
      if(run&&['queued','building','running'].includes(service.row(run.id).state))
        throw Error('REPAIR_BUSY · 运行中请先用 run_cancel 并等运行结束');
      db.prepare('DELETE FROM drafts WHERE id=?').run(id);
      db.exec('COMMIT');
      return {id,state:'cancelled'};
    }
    let p,invalid;
    if(draft.state==='prepared'){
      try{p=refresh(service,record,source);}
      catch(error){
        if(action!=='status')throw error;
        invalid=error.message;
      }
    }
    const attempt=run&&evaluate(service,record,run.id);
    const view=()=>{
      const result={...draft,...attempt,originalRunId:draft.runId,
        state:draft.state==='prepared'&&attempt?attempt.state:draft.state};
      if(invalid){
        delete result.nextForResult;
        return {...result,state:'invalidated',sourceState:service.row(draft.runId).state,reason:invalid};
      }
      return result;
    };
    if(action==='status')return view();
    if(action==='link'){
      linkRegression(service,record,args.runId,source,attempt);
    }else if(action==='rollback'){
      if(draft.state!=='applied')throw scope();
      publish(service,record,true);
      draft.state='rolled_back';
    }else{
      if(draft.state!=='prepared')throw scope();
      if(action==='verify'){
        if(run)return view();
        if(draft.unboundOriginal?.length!==0)throw Error('REPAIR_CODE · 原尝试缺少加载版本证据，请核对工程 kit、依赖和转换设置，重新复现');
        const {projects,environment,requiredChecks,requiredChecksByProject,iosDevice,androidDevice,appId,appIds}=p;
        const ref={id,originalRunId:draft.runId,before:draft.before,after:draft.after};
        const receipt=service.start({requestId:request(id),purpose:'debug',projects,environment,requiredChecks,requiredChecksByProject,
          iosDevice,androidDevice,appId,appIds,skipCapture:p.skipCapture},undefined,source,host,project,undefined,undefined,undefined,false,
          {ref,suite:record.suite,root:record.root,recheck:()=>{
            refresh(service,record,source);
            if(draft.sourceState==='running')throw scope();
            if(draft.unboundOriginal?.length!==0)throw Error('REPAIR_CODE · 原尝试存在未核实的代码版本');
          }});
        if(receipt.state==='queued'&&draft.sourceState==='running'){
          receipt.originalRunId=draft.runId;
          receipt.nextForResult=waitFor(draft.runId);
        }
        return receipt;
      }
      if(action!=='apply'||attempt?.state!=='verified')throw Error('REPAIR_UNVERIFIED · 原调用、对象或效果尚未全部复核');
      publish(service,record,false);
      draft.state='applied';
      draft.appliedAt=new Date().toISOString();
    }
    db.prepare('UPDATE drafts SET body=? WHERE id=?').run(JSON.stringify(record),id);
    db.exec('COMMIT');
    return view();
  }finally{db.close();}
}
