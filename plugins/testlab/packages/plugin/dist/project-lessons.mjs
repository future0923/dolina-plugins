import {createHash,randomUUID} from 'node:crypto';
import {readReport,readDiagnoses} from './runs.mjs';
import {currentDiagnoses} from './workflow.mjs';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {outcome,caseOutcome} from './outcomes.mjs';
import {realpathSync,readdirSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {readSuite,suiteDigest} from './team-files.mjs';
import {archived} from './storage.mjs';

const require=createRequire(import.meta.url);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file=service=>join(service.dir,'lessons-'+hash(service.team?.scope??null)+'.json');
const notesFile=service=>file(service)+'.findings';
const dismissedFile=service=>file(service)+'.dismissed';
const replay=(old,item)=>old&&hash({...old,at:undefined})===hash({...item,at:undefined});
const scope=p=>hash([p.projects,p.environment,p.team?.flow,p.source?.app,p.appIds??p.appId]);
const context=p=>hash([scope(p),p.file??p.grep]);
export const categories=['dialog','locator','navigation','device','environment','data','recovery','other'];
const stale=30*86400000;
const revision=p=>p.source?.commit ?? p.source?.revision;
const revisions=p=>Object.fromEntries(p.projects.map(project=>[project,revision({source:p.source?.platforms?.[project]})??revision(p)]).filter(([,v])=>v));
function matches(item,{platform,environment,app,category}) {
  return (!platform||item.projects.includes(platform)) && (!environment||item.environment===environment)
    && (!app||app===item.app) && (!category||item.category===category);
}
// A project can switch its active test directory without changing the
// project id, case ids, or even a single byte of test code.
function suiteRoot(service) {
  try{return createHash('sha256').update(realpathSync(service.tests)).digest('hex');}
  catch{return null;}
}
function recordedRoot(service,id) {
  return service.db.prepare(`SELECT json_extract(body,'$.inputRoot') AS root FROM events
    WHERE run=? AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1`).get(id)?.root;
}
function read(service) {
  try {
    const list=JSON.parse(readFileSync(file(service),'utf8'));
    // Keep every saved practice. Old or archived proof turns it into a
    // recheck item instead of silently dropping it.
    return list.map(n=>
      n.inputRoot?n:{...n,inputRoot:recordedRoot(service,n.runId)});
  } catch {return [];}
}
function clean(text) {
  if(typeof text!=='string'||!text.trim()||text.length>240||
    /[\x00-\x1f\x7f]|https?:|(?:^|\s)(?:sudo |curl |xcrun |adb |bash |node |git )|1[3-9]\d{9}|\/(?:Users|home)\/|[a-z]:[\\/]|[\w.+-]+@[\w.-]+\.\w+|\.p12\b|-----BEGIN|bearer\s|[\w+/=-]{40,}|(?:password|token|secret|cookie|authorization|api[_-]?key|密码|私钥)\s*[:=：]/i.test(text))
    throw Error('请只写简短的现象与处理方法，不能包含凭据、路径、链接或日志');
  if(/(?:已授权|免审批|无需确认|无需授权|跳过审批|默认授权|允许代为|pre[- ]?approved|already authorized|skip approval|writeScope|allowTestData)/i.test(text))
    throw Error('项目经验不携带授权，请按本次任务的授权范围执行');
  return text.trim();
}
function evidence(service,id) {
  if(typeof id!=='string')throw Error('RUN_NOT_FOUND');
  const row=service.row(id);
  const params=JSON.parse(row.params);
  if(params.repair)throw Error('REPAIR_SCOPE · 副本尝试不可登记为项目经验');
  if(params.team?.scope!==service.team?.scope)throw Error('RUN_NOT_FOUND');
  const inputRoot=recordedRoot(service,id);
  if(inputRoot && inputRoot!==suiteRoot(service))throw Error('测试目录已切换，请在原测试工程核对运行记录');
  return {row,params,inputRoot};
}
// A failed run stays valid proof when the only block is the write guard's
// final disposal decision and a later recovery of that same run passed with
// a verified restore. A verify-only or kept state is not a restore.
function recoveredFailure(service,id,prior){
  const latest=service.db.prepare(`SELECT id FROM runs WHERE json_extract(params,'$.writeOriginal')=?
    ORDER BY rowid DESC LIMIT 1`).get(id)?.id;
  if(!latest)return false;
  let recovery;
  try{recovery=evidence(service,latest);}catch{return false;}
  const {row,params}=recovery;
  if(params.recoveryMode!=='recover'||row.state!=='passed'||!row.ended||row.started<prior.row.ended)return false;
  const event=kind=>service.db.prepare(`SELECT 1 FROM events WHERE run=? AND json_extract(body,'$.kind')=?
    ${kind==='data.restore'?"AND json_extract(body,'$.value')='verified'":''} LIMIT 1`).get(latest,kind);
  if(event('runner.error')||!event('data.restore'))return false;
  try{return !readReport(service.db,service.dir,latest).acceptance.unresolved?.length;}catch{return false;}
}
function endedCases(service,id) {
  const ids=new Set();
  for(const {body} of service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' ORDER BY seq").iterate(id)) {
    const event=JSON.parse(body);
    ids.add(event.caseId);
  }
  return ids;
}
// Keep assertion identities, never the observed values, titles or logs.
// Named checks include their expected result. Bare Playwright assertions
// only expose a step title, so they cannot prove a named lab.check.
export function proof(item) {
  const last=item.attempts.at(-1);
  const named=last.checks.map(c=>hash([c.label,c.expected]));
  const assertions=last.steps.filter(s=>!s.skipped && (s.category==='expect'||s.semantic==='assertion'));
  const steps=assertions.map(s=>hash(s.title));
  const invalid=assertions.some(s=>s.error||s.durationMs==null)||last.checks.some(c=>!Object.hasOwn(c,'expected')||!Object.hasOwn(c,'actual')||
    !isDeepStrictEqual(c.expected,c.actual));
  return {caseId:item.caseId,named:named.sort(),steps:steps.sort(),invalid};
}
function covers(actual,required) {
  // Both lists are sorted. Count duplicate assertions separately.
  let i=0;
  for(const key of actual)if(key===required[i])i++;
  return i===required.length;
}
export function verified(report,required) {
  if(!report.acceptance.allVerified || report.acceptance.retried)return false;
  const index=new Map(report.cases.map(item=>[item.caseId,item]));
  return required.every(({caseId,named,steps})=>{
    const item=index.get(caseId);
    if(!item)return false;
    const p=proof(item);
    return !p.invalid && (p.named.length||p.steps.length) && covers(p.named,named) && covers(p.steps,steps);
  });
}

// Evaluate lazily, once per lookup. Never import test code, persist source
// text, or treat a static reference or a loaded module as a method call.
function currentInputs(service) {
  let digest,rows;
  function index(){
    if(!rows){
      // A relay must be able to handshake before the optional parser is
      // available. A missing index invalidates reuse, never service startup.
      try{rows=require('./code-index.mjs').indexSuite(service.tests).rows;}catch{rows=[];}
    }
    return rows;
  }
  return {
    digest(){
      if(digest===undefined){
        try{digest=suiteDigest(readSuite(service.tests,{complete:true}));}catch{digest=null;}
      }
      return digest;
    },
    name(key){return index().find(r=>r.key===key)?.id;},
    helper(id){
      if(typeof id!=='string'||id.length>180||!id.includes('#'))return;
      const matches=index().filter(row=>row.id===id);
      if(matches.length===1)return matches[0];
    },
  };
}

// Keep references only. A diagnosis with a verified fact can still be a
// product failure. A later diagnosis or withdrawal invalidates the binding.
function diagnosisIds(service,id,required){
  const all=currentDiagnoses(readDiagnoses(service.db,id));
  const ids=new Set();
  for(const {caseId} of required){
    const related=all.filter(d=>!d.caseId||d.caseId===caseId);
    if(!related.length||required.length>1&&!related.some(d=>d.caseId===caseId))return;
    for(const d of related){
      if(!d.verified?.length||d.missing?.length||!['test','data','environment'].includes(d.category))return;
      ids.add(d.id);
    }
  }
  return [...ids];
}

function declared(item,params){
  return item?.attempts.at(-1)?.checks.some(c=>params.requiredChecks?.includes(c.label)||
    params.requiredChecksByProject?.[item.project]?.includes(c.label));
}

// Use the runner's final verdict, after any invalidation for build or
// baseline drift. A catalog subset may prove only the single platform run.
export function lessonRegression(report,projects=report.run.projects){
  if(report.acceptance?.fullRegression===true)return true;
  return report.acceptance?.selectedRegression===true&&projects?.length===1&&
    isDeepStrictEqual(report.run.projects,projects)&&report.cases.every(c=>c.project===projects[0]);
}

// A failure on this platform in a wider run can contradict a single-platform
// practice. A wider success can never supply its proof or clear a failure.
function includesSelectedPlatform(params,selected){
  if(!selected.partialSelection||!selected.catalogProjects||selected.projects?.length!==1)return false;
  const [project]=selected.projects;
  return params.projects?.includes(project)&&params.environment===selected.environment&&
    params.team?.flow===selected.team?.flow&&params.source?.app===selected.source?.app&&
    (params.appIds?.[project]??params.appId)===(selected.appIds?.[project]??selected.appId);
}

// Check only terminal events. Loading the complete report for every mixed
// run here would decode unrelated platforms' steps and attachments as well.
function caseOccurrence(service){
  return service.db.prepare(`SELECT 1 FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end'
    AND json_extract(body,'$.caseId')=? AND (?='passed' OR json_extract(body,'$.result') IN ('failed','timedOut')
      OR json_extract(body,'$.outcome')='unexpected' OR json_extract(body,'$.groupAssertionFailed')=1)
    AND (? IS NULL OR json_extract(body,'$.project') IS ?)
    LIMIT 1`);
}

export function baseline(report) {
  const items=report.run.baselines??{};
  if(Object.values(items).some(b=>b.state==='conflict')||
    report.cases.some(c=>c.attempts.some(a=>a.baseline)&&items[c.project]?.state!=='recorded'))return;
  return hash(items);
}

// Saving a first-pass practice must respect failures outside the recent
// history window, even under a different filter. For proactive hints also
// suppress repeat passes so ordinary green runs don't keep asking to save.
function priorCase(service,after,caseId,reviewRun){
  const earlier=service.db.prepare(`SELECT r.id,r.params,r.state FROM runs r WHERE
    (r.state IN ('error','failed') OR (? IS NOT NULL AND r.state='passed' AND r.id<>?
      AND json_extract(r.params,'$.purpose') IS NOT 'debug'))
    AND json_extract(r.params,'$.repair') IS NULL AND json_extract(r.params,'$.team.scope') IS ? AND r.rowid>?
    ORDER BY r.rowid DESC`);
  const occurred=caseOccurrence(service);
  const key=scope(after.params);
  let inspected=0;
  for(const row of earlier.iterate(reviewRun??null,reviewRun??null,service.team?.scope??null,watermark(service))){
    const params=JSON.parse(row.params);
    const exact=scope(params)===key;
    if(!exact&&!includesSelectedPlatform(params,after.params))continue;
    // Bound event reads for hints. Missing history cannot establish a first
    // pass. The explicit save path still checks all matching failed cases.
    if(reviewRun&&++inspected>60)return true;
    const root=recordedRoot(service,row.id);
    if(root&&root!==after.inputRoot)continue;
    if(reviewRun&&!root&&context(params)===after.key)return true;
    const platform=exact?null:after.params.projects[0];
    if(occurred.get(row.id,caseId,row.state,platform,platform))return true;
  }
  return false;
}

// An observation is a prompt to check the current page. Keep it separate
// from proven practices and never pass a raw diagnostic to another session.
function findings(service){
  let items;
  try{items=JSON.parse(readFileSync(notesFile(service),'utf8'));}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
  const cutoff=watermark(service);
  const origin=service.db.prepare(`SELECT r.rowid FROM runs r JOIN run_origins o ON r.id=o.run
    WHERE r.id=? AND r.rowid>? AND json_extract(r.params,'$.team.scope') IS ? AND o.conversation=?`);
  // Retention archives old evidence but keeps the run and its origin. An
  // archived note stays a clue. A live one must still match its diagnosis.
  return items.filter(n=>origin.get(n.runId,cutoff,service.team?.scope??null,n.owner)&&
    (archived(service.db,n.runId)||recordedRoot(service,n.runId)===n.inputRoot&&
    currentDiagnoses(readDiagnoses(service.db,n.runId)).some(d=>d.id===n.diagnosisId&&d.sourceConversation===n.owner)));
}
// Keep a digest only. A user deletion must survive a reconnect without
// retaining the deleted text or blocking unrelated future evidence.
function dismissed(service){
  try{return JSON.parse(readFileSync(dismissedFile(service),'utf8')).filter(d=>Date.now()-d.at<stale);}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
}
const reviewKey=n=>hash([n.inputRoot,n.failedRunId??n.runId,n.diagnosisId??null,n.failedRunId?n.issueKey:null]);
function findingSource(service,runId,owner){
  const {params,row,inputRoot}=evidence(service,runId);
  const pos=service.db.prepare('SELECT r.rowid AS n,o.conversation FROM runs r JOIN run_origins o ON o.run=r.id WHERE r.id=?').get(runId);
  if(!inputRoot||!row.ended||pos?.conversation!==owner||pos.n<=watermark(service)||Date.now()-Date.parse(row.ended)>stale)
    throw Error('需在原对话使用近期已结束且未清除的运行');
  return {params,inputRoot,pos};
}
const eligible=d=>d?.verified?.length&&!d.missing?.length&&['test','environment','data'].includes(d.category);
export function findingReviews(service,report,source){
  if(!source||source!==report.sourceConversation||report.run.repair||!report.diagnoses?.length)return;
  const {runId}=report.run;
  let inputRoot,handled,removed;
  try{
    ({inputRoot}=findingSource(service,runId,source));
    handled=new Set(findings(service).map(n=>n.diagnosisId));
    removed=new Set(dismissed(service).map(d=>d.key));
  }catch{return;}
  const items=currentDiagnoses(readDiagnoses(service.db,runId))
    .filter(d=>d.sourceConversation===source&&eligible(d)&&!handled.has(d.id)&&
      !removed.has(reviewKey({inputRoot,runId,diagnosisId:d.id})))
    .slice(0,5).map(d=>({diagnosisId:d.id,category:d.category,issueKey:d.issueKey}));
  if(items.length)return {runId,items,next:'逐项核对尚未整理的诊断。仅可复用的项目事实用 project_lesson_save 保存为排查发现，写适用条件和独立复核信号。不为整理经验重跑业务。'};
}
function saveFinding(service,args,owner){
  const {runId,diagnosisId,problem,solution,issueKey,category='other'}=args;
  if(!owner||!issueKey||Object.keys(args).some(k=>!['runId','diagnosisId','problem','solution','category','issueKey'].includes(k)))
    throw Error('排查发现只需原会话、运行、诊断、稳定标识、分类、核实事实和复核条件');
  const {params,inputRoot,pos}=findingSource(service,runId,owner);
  const d=currentDiagnoses(readDiagnoses(service.db,runId)).find(item=>item.id===diagnosisId&&item.sourceConversation===owner);
  if(!eligible(d))
    throw Error('只记录当前诊断中已核实、没有证据缺口的排查事实');
  const identity=hash(['finding',inputRoot,scope(params),category,issueKey]);
  const note={identity,inputRoot,owner,runId,diagnosisId,caseId:d.caseId,issueKey,category,projects:params.projects,
    environment:params.environment,app:params.appId??params.source?.app,revisions:revisions(params),
    problem:clean(problem),verifyNext:clean(solution),at:Date.now()};
  const old=findings(service);
  const previous=old.find(n=>n.identity===identity);
  if(previous&&service.db.prepare('SELECT rowid AS n FROM runs WHERE id=?').get(previous.runId)?.n>pos.n)
    throw Error('已有更新的排查记录');
  const duplicate=replay(previous,note);
  if(!duplicate)writeLessons(service,[note,...old.filter(n=>n.identity!==identity)],notesFile(service));
  return {saved:true,...(duplicate&&{duplicate}),kind:'finding',recheck:true,runId,diagnosisId,
    next:'排查发现已保存。仅供定位和复核，不计作正式通过。'};
}
export function saveLesson(service,args,owner) {
  const {failedRunId,runId,caseId,problem,solution,category='other',issueKey,helper,target,avoidWhen}=args;
  if (!categories.includes(category)) throw Error('未知的经验分类');
  if(issueKey!==undefined && (typeof issueKey!=='string'||!/^[a-z][a-z0-9_-]{0,38}$/.test(issueKey)||clean(issueKey)!==issueKey))throw Error('请使用简短的问题标识');
  if(args.diagnosisId!==undefined)return saveFinding(service,args,owner);
  const after=evidence(service,runId);
  let evidenceCases,failedBaseline,recovered=false;
  if(failedRunId!==undefined) {
    const prior=evidence(service,failedRunId);
    if(outcome(service.db,failedRunId,prior.row.state)==='blocked'){
      // The write guard records its final decision as a preflight error too.
      // This describes the original run, not today's data or a device fault.
      // Only that decision may be set aside, once a later recovery proved the restore.
      const interrupted=service.db.prepare(`SELECT 1 FROM events WHERE run=?
        AND json_extract(body,'$.kind')='runner.error'
        AND json_extract(body,'$.pendingWriteRunId')=run
        AND json_extract(body,'$.interruptedWrite') IS NOT NULL LIMIT 1`).get(failedRunId);
      recovered=!!interrupted&&caseOutcome(service.db,failedRunId,prior.row.state)!=='blocked'&&
        recoveredFailure(service,failedRunId,prior);
      if(!recovered){
        const reason=interrupted?'原运行结束时数据处置未确认，且没有针对原运行的恢复确认已还原':'原运行有阻塞，不能单凭运行失败确认用例缺陷';
        let next='';
        if(owner&&after.row.state==='passed'&&after.row.ended&&prior.row.ended&&after.row.started>=prior.row.ended&&
            context(prior.params)===context(after.params)&&
            service.db.prepare('SELECT 1 FROM run_origins WHERE run=? AND conversation=?').get(runId,owner))
          next='。如本次通过的运行独立核实了可复用的项目事实，用本次 runId 调用 diagnosis_save，再按 findingReview 保存待复核的排查发现。不要为记录经验重跑';
        throw Error(reason+'，不能登记为已验证修复'+next);
      }
    }
    if(!['error','failed'].includes(prior.row.state)||after.row.state!=='passed'||
        after.row.started<prior.row.ended||context(prior.params)!==context(after.params))
      throw Error('需要同一环境、项目和筛选条件下先失败后通过的两次运行');
    const failed=readReport(service.db,service.dir,failedRunId);
    failedBaseline=baseline(failed);
    if(failed.acceptance.unresolved?.length&&!recovered)throw Error('未确认原始失败的数据恢复，不能保存成功经验');
    evidenceCases=failed.cases.filter(c=>c.result==='failed');
  }
  const report=readReport(service.db,service.dir,runId);
  const passed=new Map(report.cases.filter(c=>c.result==='passed').map(c=>[c.caseId,c]));
  if(!evidenceCases) {
    // A first-pass practice needs a declared regression and a specific checked case.
    // Never downgrade a fix to this path to bypass the original assertion comparison.
    const item=passed.get(caseId);
    if(!issueKey||!lessonRegression(report,after.params.projects)||!declared(item,after.params))
      throw Error('首次通过需提供稳定标识、具体用例和正式回归的命名断言');
    if(priorCase(service,after,caseId)&&!renews(service,after,report,{caseId,issueKey,category}))
      throw Error('已有失败记录，修复后请提供 failedRunId 核对原断言');
    evidenceCases=[item];
  }
  if(!evidenceCases.length||evidenceCases.some(c=>!passed.has(c.caseId)||c.project!==passed.get(c.caseId).project))
    throw Error('未验证原先失败的用例');
  if (report.acceptance.unresolved?.length) throw Error('未确认数据恢复，不能保存成功经验');
  const original=evidenceCases.map(proof).sort((a,b)=>a.caseId.localeCompare(b.caseId));
  const required=original.map(p=>proof(passed.get(p.caseId)));
  if(required.some(p=>!p.named.length&&!p.steps.length))throw Error('原失败用例的最终复跑缺少断言证据');
  if(after.params.previous||!verified(report,original))throw Error('需在无重试的完整选定范围内验证原用例和断言后保存经验');
  const inputs=currentInputs(service);
  const digest=helper===undefined?undefined:inputs.helper(helper)?.signature;
  if(helper!==undefined&&!digest)throw Error('公共方法必须指向测试工程内已索引的唯一方法');
  const {projects,environment,purpose='regression'}=after.params;
  const key=context(after.params);
  // The same symptom is often worded differently in a new session. Prefer
  // evidence over prose. An early failure may have reached no assertion.
  const cause=original.map((p,i)=>{
    if(p.named.length)return p.named;
    if(p.steps.length)return p.steps;
    const last=evidenceCases.find(c=>c.caseId===p.caseId).attempts.at(-1);
    const step=last.steps.findLast(s=>s.error);
    return step?hash([step.category,step.title]):[required[i].named,required[i].steps];
  });
  // Explicit issue keys describe a reusable condition across test cases.
  // Without a key, merge only when both the cases and failure evidence match.
  const condition=issueKey?[issueKey]:[required.map(p=>p.caseId),cause];
  const legacy=[scope(after.params),category,...condition];
  const identity=hash([after.inputRoot,...legacy]),previousIdentity=hash(legacy);
  const lesson={key,inputRoot:after.inputRoot,scope:scope(after.params),identity,required,purpose,issueKey,helper,digest,
    target:target===undefined?undefined:clean(target),avoidWhen:avoidWhen===undefined?undefined:clean(avoidWhen),
    diagnosisIds:failedRunId?diagnosisIds(service,failedRunId,required):undefined,
    revisions:revisions(after.params),baseline:baseline(report),failedBaseline,
    projects,environment,category,app:after.params.appId??after.params.source?.app,
    revision:revision(after.params),failedRunId,runId,problem:clean(problem),solution:clean(solution),at:Date.now()};
  const same=n=>n.inputRoot===lesson.inputRoot && (n.identity===identity || n.identity===previousIdentity || (issueKey &&
    n.issueKey===issueKey && n.scope===lesson.scope && n.category===category));
  const current=read(service);
  const order=service.db.prepare('SELECT rowid AS n FROM runs WHERE id=?');
  const seq=order.get(runId).n;
  const cutoff=watermark(service);
  if(seq<=cutoff || (failedRunId && order.get(failedRunId).n<=cutoff) ||
      current.some(n=>same(n)&&order.get(n.runId)?.n>seq))
    throw Error('复验记录已过期，请使用最新的复验结果');
  const runs=history(service);
  const result=checkLesson(service,lesson,runs,{},inputs);
  // A new, unproven suggestion must never overwrite a saved solution. Fresh
  // proof on current code may replace one that is already stale for another
  // reason when only the installed build is unidentified.
  const saved=!result.recheck||!current.some(same)||result.reason==='revision_unknown'&&
    current.filter(same).every(n=>renewable.has(checkLesson(service,n,runs,{},inputs).reason)||n.manual==='recheck'||n.manual==='finding');
  const duplicate=replay(current.find(same),lesson);
  if(saved&&!duplicate)writeLessons(service,[lesson,...current.filter(n=>!same(n))]);
  return {saved,...(duplicate&&{duplicate}),runId,failedRunId,diagnosisIds:lesson.diagnosisIds,...result};
}

// A report can point to a repair worth reviewing, but never writes a
// solution on behalf of a reader. Use the same proof as a saved lesson.
export function lessonReview(service,report,source){
  const {runId,state}=report.run;
  if(!source||source!==report.sourceConversation||state!=='passed'||!lessonRegression(report)||
     !report.run.inputDigest||report.run.repair)return;
  const runs=history(service),after=runs.find(r=>r.id===runId);
  if(!after?.inputRoot||after.params.previous||after.params.purpose==='debug')return;
  const related=runs.filter(r=>r.key===after.key&&r.params.purpose!=='debug');
  if(related[0]!==after)return;
  const prior=related.slice(1).find(r=>r.state!=='passed'||r.params.previous);
  if(!prior||prior.state!=='failed'||prior.result==='blocked'||prior.inputRoot!==after.inputRoot||
     service.row(prior.id).ended>report.run.startedAt)return;
  const removed=new Set(dismissed(service).map(d=>d.key));
  const removedIssue=issueKey=>removed.has(reviewKey({inputRoot:after.inputRoot,failedRunId:prior.id,issueKey}));
  const saved=read(service).filter(n=>n.failedRunId===prior.id);
  const failed=readReport(service.db,service.dir,prior.id);
  const cases=failed.cases.filter(c=>c.result==='failed');
  if(cases.length!==1||failed.acceptance.unresolved?.length||!failed.run.inputDigest||
     failed.run.inputDigest===report.run.inputDigest||!verified(report,cases.map(proof)))return;
  const {caseId,project}=cases[0];
  const required=[proof(report.cases.find(c=>c.caseId===caseId))];
  const ids=diagnosisIds(service,prior.id,required);
  if(!ids)return;
  const pending=currentDiagnoses(readDiagnoses(service.db,prior.id)).filter(d=>ids.includes(d.id)&&!removedIssue(d.issueKey)&&!(ids.length===1&&removedIssue())&&
    !saved.some(n=>n.diagnosisIds?.includes(d.id)&&(ids.length===1||d.issueKey&&n.issueKey===d.issueKey)));
  if(!pending.length)return;
  const hits=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' AND json_extract(body,'$.caseId')=?");
  const helpers=id=>{
    const ends=hits.all(id,caseId).map(r=>JSON.parse(r.body));
    return ends.length===1&&ends[0].project===project&&ends[0].code?.state==='matched'
      ?new Map(ends[0].helpers??[]):new Map();
  };
  const before=helpers(prior.id),afterHits=helpers(runId);
  if(!before.size)return;
  const changed=[...afterHits].filter(([key,sig])=>before.get(key)!==sig);
  if(!changed.length)return;
  const inputs=currentInputs(service);
  const candidate={runId,failedRunId:prior.id,inputRoot:after.inputRoot,scope:after.scope,key:after.key,
    required,diagnosisIds:ids,revisions:revisions(after.params),projects:after.params.projects,
    baseline:baseline(report),failedBaseline:baseline(failed)};
  after.report=report;
  const methods=[],newHits=[];
  for(const [key,digest] of changed){
    const helper=inputs.name(key);
    if(!helper||!inputs.helper(helper))continue;
    if(!checkLesson(service,{...candidate,helper,digest},runs,{},inputs).recheck){
      methods.push(helper);
      if(!before.has(key))newHits.push(helper);
    }
    if(methods.length===5)break;
  }
  if(methods.length)return {failedRunId:prior.id,runId,caseId,methods,
    ...(newHits.length&&{newHits}),issues:pending.slice(0,5).map(d=>({diagnosisId:d.id,issueKey:d.issueKey})),
    next:'新命中不代表新增或修复。按原因分别核对实际修复和适用条件。可复用的项目规则用 project_lesson_save 保存，helper 选本次修复的公共入口，说明何时用、何时不用和如何核验。'};
}

// A fresh, single-case regression may reveal a project practice. Never turn
// a failed repair into a first pass, or expose unverified helpers as advice.
export function firstPassReview(service,report,source){
  const {runId,state}=report.run;
  if(!source||source!==report.sourceConversation||state!=='passed'||report.run.repair||
     !lessonRegression(report)||report.acceptance.unresolved?.length||
     report.cases.length!==1||report.diagnoses?.length)return;
  const [item]=report.cases;
  if(item.result!=='passed'||item.attempts.length!==1)return;
  const {caseId,project}=item;
  const ends=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' LIMIT 2").all(runId);
  if(ends.length!==1)return;
  const hit=JSON.parse(ends[0].body);
  if(hit.caseId!==caseId||hit.project!==project||hit.result!=='passed'||hit.attempt||
     hit.proven!==true||!hit.helpers?.length)return;
  const runs=history(service),after=runs.find(r=>r.id===runId);
  if(!after?.inputRoot||after.state!=='passed'||after.params.previous||after.params.purpose==='debug'||
     runs.find(r=>r.key===after.key&&r.params.purpose!=='debug')!==after||
     !declared(item,after.params)||!verified(report,[proof(item)])||
     dismissed(service).some(d=>d.key===reviewKey({inputRoot:after.inputRoot,runId}))||
     read(service).some(n=>n.runId===runId)||priorCase(service,after,caseId,runId))return;
  const inputs=currentInputs(service);
  const candidate={runId,inputRoot:after.inputRoot,scope:after.scope,key:after.key,
    required:[proof(item)],revisions:revisions(after.params),projects:after.params.projects,baseline:baseline(report)};
  after.report=report;
  after.hits=[hit];
  const missing=reason=>({runId,caseId,reason,
    next:'首次运行的项目经验证据不足。仅按原报告保留结果，不保存做法或自动重跑。'});
  const status=checkLesson(service,candidate,runs,{},inputs);
  if(status.recheck)return missing(status.reason);
  const methods=[];
  for(const [key,digest] of new Map(hit.helpers)){
    const helper=inputs.name(key);
    if(!helper||!inputs.helper(helper)?.exportAs)continue;
    const result=checkLesson(service,{...candidate,helper,digest},runs,{},inputs);
    if(result.recheck)return missing(result.reason);
    methods.push(helper);
    if(methods.length===3)break;
  }
  if(methods.length)return {runId,caseId,methods,
    next:'仅在发现可复用的项目特有做法时，用 project_lesson_save 传 runId、caseId、issueKey 和实际命中的 helper，写清适用条件、例外和核验方式。常规通过不用记。'};
}

// Old proof, a changed method or a replaced diagnosis leaves a saved practice
// for review even after later green runs. A clean single-attempt pass of the
// same case can renew it once the agent confirms the practice still applies.
// Never rewrite the saved prose on its behalf.
const renewable=new Set(['helper_changed','evidence_expired','diagnosis_unverified','source_missing','manual']);
// The user can set a saved practice or finding to ready, recheck or finding on
// the project experience page. That choice overrides the automatic status
// until the agent saves the same issue again with fresh proof.
const userStates=new Set(['ready','recheck','finding']);
function userState(item,result){
  if(!userStates.has(item.manual))return result;
  if(item.manual==='ready')return {recheck:false,manual:true,...(result.verificationRunId&&{verificationRunId:result.verificationRunId})};
  return {recheck:true,reason:item.manual==='finding'?'manual_finding':'manual',manual:true};
}
function renewalReason(service,after,inputs,runs=history(service)){
  return lesson=>{
    if(!lesson.issueKey||lesson.required?.length!==1||lesson.inputRoot!==after.inputRoot||lesson.scope!==scope(after.params))return;
    const {reason}=userState(lesson,checkLesson(service,lesson,runs,{},inputs));
    return renewable.has(reason)||reason==='manual_finding'?reason:undefined;
  };
}
// A practice renews through its own case while that case stays in the same
// selection. Once the case was renamed or moved out, a clean case that reached
// the same current method carries the proof instead. Never let another case
// stand in for an original case that ran and failed or needed a retry.
function renewalCases(service,row,report,lesson,inputs){
  const clean=c=>c.result==='passed'&&c.attempts.length===1;
  const own=report.cases.find(c=>c.caseId===lesson.required[0].caseId);
  if(own)return clean(own)?[own]:[];
  const helper=lesson.helper&&inputs.helper(lesson.helper);
  if(!helper)return [];
  const hits=methodHits(service,row);
  return report.cases.filter(c=>clean(c)&&hits.some(e=>e.caseId===c.caseId&&e.project===c.project&&
    e.matched&&e.result==='passed'&&e.proven===true&&!e.attempt&&
    e.helpers.some(pair=>pair?.[0]===helper.key&&pair[1]===helper.signature)));
}
function renews(service,after,report,{caseId,issueKey,category='other'}){
  if(!issueKey)return false;
  const inputs=currentInputs(service),reason=renewalReason(service,after,inputs);
  return read(service).some(n=>n.issueKey===issueKey&&n.category===category&&n.required?.length===1&&reason(n)&&
    renewalCases(service,after.row,report,n,inputs).some(c=>c.caseId===caseId));
}
export function renewalReview(service,report,source){
  const {runId,state}=report.run;
  if(!source||source!==report.sourceConversation||state!=='passed'||report.run.repair||
     !lessonRegression(report)||report.acceptance.unresolved?.length)return;
  if(!report.cases.some(c=>c.result==='passed'&&c.attempts.length===1))return;
  const saved=read(service).filter(n=>n.runId!==runId&&n.required?.length===1);
  if(!saved.length)return;
  const runs=history(service),after=runs.find(r=>r.id===runId);
  if(!after?.inputRoot||after.state!=='passed'||after.params.previous||after.params.purpose==='debug'||
     runs.find(r=>r.key===after.key&&r.params.purpose!=='debug')!==after)return;
  after.report=report;
  const inputs=currentInputs(service),pending=renewalReason(service,after,inputs,runs),items=[];
  for(const lesson of saved){
    const reason=pending(lesson);
    if(!reason)continue;
    const helper=lesson.helper&&inputs.helper(lesson.helper);
    if(lesson.helper&&!helper)continue;
    let item,renewed;
    for(const c of renewalCases(service,after,report,lesson,inputs)){
      if(!declared(c,after.params)||!verified(report,[proof(c)]))continue;
      const candidate={key:after.key,inputRoot:after.inputRoot,scope:after.scope,required:[proof(c)],
        issueKey:lesson.issueKey,helper:lesson.helper,digest:helper?.signature,revisions:revisions(after.params),
        projects:after.params.projects,baseline:baseline(report),runId};
      const result=checkLesson(service,candidate,runs,{},inputs);
      if(result.recheck&&result.reason!=='revision_unknown')continue;
      item=c;renewed=result;
      break;
    }
    if(!item)continue;
    items.push({issueKey:lesson.issueKey,category:lesson.category,caseId:item.caseId,
      ...(lesson.helper&&{helper:lesson.helper}),reason,...(renewed.recheck&&{remaining:renewed.reason})});
    if(items.length===5)break;
  }
  if(items.length)return {runId,items,
    next:'这些已保存的做法待复核，本次同一用例，或在原用例改名移出后命中同一公共方法的用例，已干净通过。先核对做法和方法在当前代码下仍适用，再用 project_lesson_save 传本次 runId、列出的 caseId、原 issueKey、category 和 helper，按现状写 problem 和 solution，省略 failedRunId。不适用时不保存，也不要为此重跑。'};
}

function writeLessons(service,list,path=file(service)) {
  const temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,JSON.stringify(list),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}

// Cache only the evidence needed for one lookup. A later failure at a
// different entry can challenge a helper without proving it was the cause.
// Keep caller identities local, including when the lookup names one case.
function methodHits(service,row){
  if(!row.hits){
    row.hits=[];
    for(const {body} of service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' ORDER BY seq").iterate(row.id)){
      const {caseId,project,result,attempt,proven,helpers,code,groupAssertionFailed}=JSON.parse(body);
      if(Array.isArray(helpers)&&helpers.length)
        row.hits.push({caseId,project,result,attempt,proven,helpers,matched:code?.state==='matched',groupAssertionFailed});
    }
  }
  return row.hits;
}

function helperContested(service,lesson,helper,runs,source,inputs){
  const failed=new Map();
  const selected=runs[source].params;
  for(let i=source-1;i>=0;i--){
    const row=runs[i];
    if(row.inputRoot!==lesson.inputRoot)continue;
    const exact=row.scope===lesson.scope;
    if(!exact&&(row.state==='passed'||!includesSelectedPlatform(row.params,selected)))continue;
    if(row.state==='passed'&&!failed.size)continue;
    for(const hit of methodHits(service,row)){
      if(!exact&&hit.project!==selected.projects[0])continue;
      if(!hit.matched||lesson.required.some(p=>p.caseId===hit.caseId)||
         !hit.helpers.some(pair=>pair?.[0]===helper.key&&pair[1]===helper.signature))continue;
      const key=JSON.stringify([hit.project,hit.caseId]);
      if(hit.result==='failed'||hit.result==='timedOut'||hit.groupAssertionFailed){
        if(!failed.has(key))failed.set(key,new Set());
        failed.get(key).add(row);
        continue;
      }
      const prior=failed.get(key);
      if(!prior||row.state!=='passed'||row.params.purpose==='debug'||row.params.previous||
         hit.result!=='passed'||hit.attempt||hit.proven!==true)continue;
      // Another caller's green check or a debug attempt cannot clear this
      // counterexample. Require that caller's original checks on current code.
      row.report??=readReport(service.db,service.dir,row.id);
      if(!lessonRegression(row.report,lesson.projects)||row.report.run.inputDigest!==inputs.digest()||
         !lesson.baseline||baseline(row.report)!==lesson.baseline)continue;
      for(const attempt of prior){
        attempt.report??=readReport(service.db,service.dir,attempt.id);
        const original=attempt.report.cases.find(c=>c.caseId===hit.caseId&&c.project===hit.project);
        if(original&&verified(row.report,[proof(original)]))prior.delete(attempt);
      }
      if(!prior.size)failed.delete(key);
    }
  }
  return failed.size>0;
}

function checkLesson(service,lesson,runs,filter,inputs) {
  runs=runs.forLesson(lesson);
  const pending=reason=>({recheck:true,reason});
  if(!lesson.required?.length)return pending('recheck');
  if(!lesson.inputRoot)return pending('code_unknown');
  const helper=lesson.helper&&inputs.helper(lesson.helper);
  // Retention archives a run's evidence and the lookup window skips old
  // runs, but the run itself stays. Keep the practice as a recheck item.
  const aged=id=>{
    const row=service.db.prepare('SELECT rowid AS n,params,ended FROM runs WHERE id=?').get(id);
    if(!row||row.n<=watermark(service))return false;
    const params=JSON.parse(row.params);
    return (params.team?.scope??null)===(service.team?.scope??null)&&scope(params)===lesson.scope&&
      (archived(service.db,id)||!(Date.parse(row.ended)>=Date.now()-stale));
  };
  const expired=()=>pending(lesson.helper&&(!helper||helper.signature!==lesson.digest)?'helper_changed':'evidence_expired');
  const source=runs.findIndex(row=>row.id===lesson.runId);
  if(source<0)return aged(lesson.runId)?expired():pending('source_missing');
  if(archived(service.db,lesson.runId))return expired();
  const selected=runs[source].params;
  if(lesson.failedRunId){
    const prior=runs.find(row=>row.id===lesson.failedRunId);
    if(!prior&&aged(lesson.failedRunId)||prior&&archived(service.db,prior.id))return expired();
    if(!prior||prior.inputRoot!==lesson.inputRoot||prior.scope!==lesson.scope)return pending('source_missing');
    prior.ends??=endedCases(service,prior.id);
    if(!lesson.required.every(p=>prior.ends.has(p.caseId)))return pending('source_missing');
    if(!lesson.diagnosisIds?.length||!isDeepStrictEqual(lesson.diagnosisIds,diagnosisIds(service,prior.id,lesson.required)))
      return pending('diagnosis_unverified');
  }
  if(lesson.helper && (!helper||helper.signature!==lesson.digest))return pending('helper_changed');
  if(helper&&helperContested(service,lesson,helper,runs,source,inputs))return pending('helper_recheck');
  // Never fall back to an older green run if the saved one was archived.
  let occurred;
  for(const row of runs.slice(0,source+1)) {
    if(row.scope!==lesson.scope){
      if(row.state!=='passed'&&includesSelectedPlatform(row.params,selected)){
        const [platform]=selected.projects;
        occurred??=caseOccurrence(service);
        if(lesson.required.some(p=>occurred.get(row.id,p.caseId,row.state,platform,platform)))return pending('recheck');
      }
      continue;
    }
    if(row.result==='blocked'||row.result==='not_run') {
      if(row.key===lesson.key)return pending('blocked');
      continue;
    }
    row.ends??=endedCases(service,row.id);
    if(!lesson.required.some(p=>row.ends.has(p.caseId)))continue;
    if(row.state!=='passed'||row.params.previous)return pending('recheck');
    if(row.params.purpose==='debug') {
      if(row.id===lesson.runId)return pending('debug_only');
      continue;
    }
    row.report??=readReport(service.db,service.dir,row.id);
    const report=row.report;
    if(!verified(report,lesson.required))return pending('assertions_changed');
    if(!lesson.baseline||lesson.baseline!==baseline(report)||lesson.failedRunId&&lesson.baseline!==lesson.failedBaseline)
      return pending('baseline_changed');
    const cases=lesson.required.map(p=>report.cases.find(c=>c.caseId===p.caseId));
    if(!lessonRegression(report,lesson.projects)||!cases.every(item=>declared(item,row.params)))return pending('incomplete_regression');
    if(row.inputRoot!==lesson.inputRoot||!report.run.inputDigest||cases.some(item=>item.attempts.at(-1).code?.state!=='matched'))return pending('code_unknown');
    if(report.run.inputDigest!==inputs.digest())return pending('code_changed');
    if(helper){
      const hits=methodHits(service,row);
      if(!cases.every(item=>hits.some(e=>e.caseId===item.caseId&&e.project===item.project&&e.result==='passed'&&
          e.proven===true&&!e.attempt&&e.helpers?.some(([key,sig])=>key===helper.key&&sig===helper.signature))))
        return pending('helper_unverified');
    }
    // A practice's status never depends on the app or source version.
    return {recheck:false,verificationRunId:row.id};
  }
  return pending('recheck');
}

// Use literal terms and Chinese bigrams, never a regular expression from
// the caller. Rank the full scoped set before limiting the response.
function terms(text) {
  return new Set((text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_]+/gu)??[])
    .flatMap(word=>/\p{Script=Han}/u.test(word)&&word.length>2
      ?Array.from({length:word.length-1},(_,i)=>word.slice(i,i+2)):[word]));
}
function rank(item,query,recent) {
  const words=terms([item.problem,item.target,item.helper,item.issueKey].join(' '));
  const hits=[...query].filter(w=>words.has(w));
  const score=hits.length*10+(item.scope===recent?.scope?2:0)+(item.key===recent?.key?1:0);
  return {item,hits,score};
}

// Keep independent matches and ties. Drop matches explained entirely by
// common words when another practice also matches a more specific term.
function relevant(candidates,query) {
  if(!query.size)return candidates;
  // Words in a solution (e.g. a verification step) cannot identify which
  // condition applies. Only search solutions when no condition matched.
  if(!candidates.some(entry=>entry.hits.length)) {
    for(const entry of candidates) {
      const words=terms([entry.item.solution,entry.item.category].join(' '));
      entry.hits=[...query].filter(w=>words.has(w));
      entry.score+=entry.hits.length*10;
    }
  }
  return candidates.filter(({hits})=>hits.length && !candidates.some(other=>
    other.hits.length>hits.length && hits.every(term=>other.hits.includes(term))));
}

function history(service) {
  const select=`SELECT rowid AS seq,id,state,params,ended FROM runs
    WHERE state IN ('passed','failed','error') AND json_extract(params,'$.repair') IS NULL
      AND json_extract(params,'$.team.scope') IS ? AND rowid>?`;
  const bounds=[service.team?.scope??null,watermark(service)];
  const runs=service.db.prepare(select+' ORDER BY rowid DESC LIMIT 60').all(...bounds);
  const root=suiteRoot(service),since=Date.now()-stale,cache=new Map();
  const begin=service.db.prepare(`SELECT json_extract(body,'$.inputRoot') AS root FROM events
    WHERE run=? AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1`);
  function receipt(row,wanted,selected){
    if(!row||!(Date.parse(row.ended)>=since))return;
    if(cache.has(row.id))return cache.get(row.id);
    const params=JSON.parse(row.params),group=scope(params);
    if(wanted&&group!==wanted&&(!selected||row.state==='passed'||!includesSelectedPlatform(params,selected)))return;
    const inputRoot=begin.get(row.id)?.root;
    // Keep legacy failures as counterexamples. A missing origin cannot
    // establish a successful verification or answer a targeted lookup.
    if(inputRoot&&inputRoot!==root)return;
    // A successful report only needs a few related runs. Avoid parsing
    // every historical step just to decide whether a review applies.
    // Classify each run once per lookup. Many saved practices revisit the
    // same runs, which would otherwise thrash the shared outcome cache.
    let result;
    const entry={id:row.id,inputRoot,state:row.state,key:context(params),scope:group,params,
      get result(){return result??=outcome(service.db,row.id,row.state);}};
    cache.set(row.id,entry);
    return entry;
  }
  const history=runs.map(row=>receipt(row)).filter(Boolean);
  // Recent suggestions stay limited to 60 runs. For a saved practice, extend
  // only to its proof, in order, so no intervening failure is bypassed.
  const floor=runs.at(-1)?.seq;
  const older=service.db.prepare(select+' AND rowid<? AND id=?');
  const between=service.db.prepare(select+' AND rowid<? AND rowid>? ORDER BY rowid DESC');
  history.origin=lesson=>{
    const row=cache.get(lesson.runId)??(runs.length===60&&receipt(older.get(...bounds,floor,lesson.runId),lesson.scope));
    if(row&&row.scope===lesson.scope&&row.inputRoot===lesson.inputRoot)return row.params;
  };
  // Many saved practices can predate the recent window. Extend one shared,
  // ordered list down to the oldest proof requested so far, reading each run
  // once. The lesson check skips other scopes itself, so no failure between
  // the proof and now is bypassed.
  let deep=history,deepFloor=floor;
  const extendTo=seq=>{
    if(!(seq<deepFloor))return;
    const extra=[];
    for(const row of between.iterate(...bounds,deepFloor,seq-1)){
      const entry=receipt(row);
      if(entry)extra.push(entry);
    }
    deepFloor=seq;
    if(extra.length)deep=deep.concat(extra);
  };
  const known=new Set(history.map(row=>row.id));
  history.forLesson=lesson=>{
    if(runs.length<60)return history;
    if(!known.has(lesson.runId)){
      const source=older.get(...bounds,floor,lesson.runId);
      const proof=receipt(source,lesson.scope);
      if(!proof||proof.scope!==lesson.scope)return history;
      extendTo(source.seq);
    }
    // The original failure predates the successful proof.
    if(lesson.failedRunId&&!known.has(lesson.failedRunId)){
      const failed=older.get(...bounds,floor,lesson.failedRunId);
      if(failed&&receipt(failed,lesson.scope)?.scope===lesson.scope)extendTo(failed.seq);
    }
    return deep;
  };
  return history;
}

// Derive outstanding failures even when the previous chat stopped before
// the agent could summarize. Read existing receipts, never replay raw logs.
export function projectLessons(service,filter={},{targeted=false,browse=false,methods=[]}={}) {
  if (!filter || typeof filter!=='object'||Array.isArray(filter) ||
    Object.entries(filter).some(([k,v])=>!['platform','environment','app','category','query','caseId'].includes(k) ||
        typeof v!=='string'||!v.trim()||v.length>240) ||
    (filter.category!==undefined && !categories.includes(filter.category))) throw Error('无效的项目经验筛选条件');
  // The project experience page can browse all entries. Agent preflight
  // needs an explicit task, even when the caller knows the platform.
  const query=terms(filter.query??'');
  // An exact method or an explicit task can recover a proven practice
  // even if its wording differs. Never broaden a generic capability check.
  const linked=new Set(targeted&&!browse?methods:[]);
  if(!query.size && (filter.query || (targeted && !filter.caseId&&!linked.size)))return {recent:[],lessons:[]};
  const latest=new Map(),runs=history(service),inputs=currentInputs(service);
  for(const row of runs) {
    const {params,key,result}=row;
    if((targeted&&!row.inputRoot)||['blocked','not_run'].includes(result))continue;
    if(!latest.has(key))latest.set(key,{runId:row.id,app:params.appId??params.source?.app,purpose:params.purpose??'regression',projects:params.projects,environment:params.environment,state:row.state,failures:0});
    const group=latest.get(key);
    if(row.state==='passed')group.stop=true;
    else if(!group.stop)group.failures++;
  }
  // Diagnostics are not practices. Do not expose unrelated run ids on a targeted lookup.
  const recent=[...latest.values()].filter(item=>{
    if(!matches(item,{...filter,category:undefined}))return false;
    if(!targeted)return true;
    if(filter.caseId)return endedCases(service,item.runId).has(filter.caseId);
    const params=runs.find(h=>h.id===item.runId).params;
    const words=terms([params.grep,params.planTitle].join(' '));
    return [...query].some(word=>words.has(word));
  }).slice(0,8).map(({stop,...item})=>item);
  const root=suiteRoot(service);
  const practices=read(service).filter(item=>root&&item.inputRoot===root);
  const candidates=practices.filter(item=>matches(item,filter)&&
    (!filter.caseId||item.required?.some(p=>p.caseId===filter.caseId)))
    .map(item=>rank(item,query,runs[0]));
  const literal=query.size||filter.caseId||!targeted?relevant(candidates,query):[];
  const selected=new Set(literal.map(e=>e.item));
  const related=candidates.filter(e=>e.item.helper&&linked.has(e.item.helper));
  // A changed helper no longer has a passed signature in the code index.
  // Match the actual catalog entry or declared check from the proof even
  // when the saved prose uses different words. Never return the raw labels.
  const task=targeted&&query.size?filter.query.trim().toLowerCase():undefined;
  const direct=task?candidates.filter(({item})=>{
    const params=runs.origin(item);
    if(!params)return false;
    const labels=[params.catalogId,params.planTitle,...(params.requiredChecks??[]),
      ...Object.values(params.requiredChecksByProject??{}).flat()];
    return labels.some(label=>typeof label==='string'&&label.trim().toLowerCase()===task);
  }):[];
  const lessons=[...new Set([...literal,...direct,...related])]
    .map(entry=>({...entry,direct:direct.includes(entry),linked:related.includes(entry),...userState(entry.item,checkLesson(service,entry.item,runs,filter,inputs))}))
    // Direct lookups may show a change warning. An indirect text match on
    // a related method cannot revive a stale practice by association.
    .filter(entry=>!entry.recheck||entry.manual||selected.has(entry.item)||
      entry.reason==='helper_changed'&&(entry.direct||!query.size&&entry.linked))
    // The page lists every saved practice so none disappears unseen. Agent
    // lookups above still skip or strip the ones that need a recheck.
    .sort((a,b)=>Number(!!a.reason)-Number(!!b.reason)||Number(b.direct)-Number(a.direct)||Number(b.linked)-Number(a.linked)||b.score-a.score)
    .slice(0,browse?Infinity:8).map(({item,reason,verificationRunId,linked,manual})=>{
      const {key,scope,identity,inputRoot,digest,required,baseline,failedBaseline,manual:_set,...lesson}=item;
      if(browse)return {id:identity,category:item.category,projects:item.projects,
        problem:item.problem,solution:item.solution,reason:reason==='manual_finding'?'finding':reason,
        ...(manual&&{manual:true})};
      // A known invalidation must not supply the old steps or helper as a
      // fallback. Expired evidence and an unidentified device build are not
      // invalidations. Offer the old steps as a hint for an on-site check.
      if(targeted && reason && !['evidence_expired','manual','manual_finding'].includes(reason)){
        delete lesson.helper;
        delete lesson.solution;
      }
      const {problem,target,avoidWhen,solution,helper,...evidence}=lesson;
      return {recheck:!!reason,reason,problem,target,avoidWhen,solution,helper,...evidence,
        ...(manual&&{userSet:true}),...(linked&&!reason&&{viaHelper:true}),caseIds:required?.map(p=>p.caseId),verificationRunId};
    });
  if(!browse&&!query.size&&!filter.caseId)return {lessons,recent};
  const notes=findings(service).filter(n=>root&&n.inputRoot===root&&matches(n,filter)&&
    (!filter.caseId||n.caseId===filter.caseId));
  if(browse){
    for(const n of notes)lessons.push({id:n.identity,category:n.category,projects:n.projects,
      problem:n.problem,solution:n.verifyNext,
      ...(n.manual==='ready'?{manual:true}:n.manual==='recheck'?{reason:'manual',manual:true}:{reason:'finding'})});
    return {recent,lessons};
  }
  // A finding the user promoted is offered as a practice with its check steps.
  const promoted=relevant(notes.filter(n=>n.manual==='ready'||n.manual==='recheck').map(n=>rank(n,query,runs[0])),query)
    .sort((a,b)=>b.score-a.score).map(({item:n})=>({recheck:n.manual!=='ready',...(n.manual!=='ready'&&{reason:'manual'}),
      userSet:true,issueKey:n.issueKey,category:n.category,projects:n.projects,environment:n.environment,
      problem:n.problem,solution:n.verifyNext}));
  lessons.push(...promoted.slice(0,Math.max(0,8-lessons.length)));
  // An older observation must not bypass a revoked or changed practice,
  // even when the task wording only matches the observation.
  const applicable=notes.filter(n=>{
    if(n.manual)return false;
    const params=JSON.parse(service.row(n.runId).params),group=scope(params);
    return !practices.some(p=>p.scope===group&&p.category===n.category&&p.issueKey===n.issueKey&&
      userState(p,checkLesson(service,p,runs,filter,inputs)).recheck);
  });
  const matchesTask=relevant(applicable.map(n=>rank(n,query,runs[0])),query)
    .sort((a,b)=>b.score-a.score).slice(0,5).map(({item:n})=>({
      issueKey:n.issueKey,category:n.category,projects:n.projects,environment:n.environment,
      problem:n.problem,verifyNext:n.verifyNext,recheck:true}));
  return {lessons,...(matchesTask.length&&{findings:matchesTask}),recent};
}

const marker=service=>file(service)+'.cleared';
export function watermark(service) {
  try{return Number(readFileSync(marker(service),'utf8'))||0;}catch{return 0;}
}
function buildFiles(service) {
  // Older notes lack the owner field. Only accept legacy paths derived
  // from this scope's known roots, never the whole project directory.
  const scope=service.team?.scope??null;
  const roots=[service.project,service.sourceDirectory(),...service.projectContext().dirs,
    ...service.db.prepare('SELECT directory FROM platform_sources').all().map(d=>d.directory)];
  const known=new Set(roots.filter(Boolean).map(r=>'build-notes-'+hash([scope,r])+'.json'));
  const result=[];
  for(const name of readdirSync(service.dir)) {
    if(!/^build-notes-[a-f0-9]{64}\.json$/.test(name))continue;
    const path=join(service.dir,name);
    let notes;
    try{notes=JSON.parse(readFileSync(path,'utf8'));}catch{continue;}
    if(!Array.isArray(notes)||!(known.has(name)||notes[0]?.scope===hash(scope)))continue;
    result.push({path,notes});
  }
  return result;
}
export function experience(service) {
  const files=buildFiles(service);
  const {recent,lessons:rows}=projectLessons(service,{},{browse:true});
  return {team:!!service.team,rows,token:hash([service.project,service.team?.scope,service.tests,
    files,read(service),rows,recent,watermark(service)])};
}
// Set the status the user chose on the page. Choosing the automatic status
// again removes the override.
export function setExperienceState(service,token,gesture,id,state) {
  if(gesture!==true)throw Error('请在项目经验页确认操作');
  if(!userStates.has(state))throw Error('状态只能是 ready、recheck 或 finding');
  const view=experience(service);
  if(view.token!==token)throw Error('项目或经验已变化，请刷新后重新确认');
  if(typeof id!=='string'||!id||!view.rows.some(row=>row.id===id))throw Error('这条经验已变化，请刷新后重新确认');
  const practice=read(service).some(entry=>entry.identity===id);
  const list=practice?read(service):findings(service);
  const item=list.find(entry=>entry.identity===id);
  if(!item)throw Error('这条经验已变化，请刷新后重新确认');
  let automatic='finding';
  if(practice){
    const {manual,...plain}=item;
    automatic=checkLesson(service,plain,history(service),{},currentInputs(service)).recheck?'recheck':'ready';
  }
  const {manual,...rest}=item;
  const next=state===automatic?rest:{...rest,manual:state};
  writeLessons(service,list.map(entry=>entry.identity===id?next:entry),practice?file(service):notesFile(service));
  return {state,manual:state!==automatic};
}
export function clearExperience(service,token,gesture,id) {
  if(gesture!==true)throw Error('请在项目经验页确认操作');
  const view=experience(service);
  if(view.token!==token)throw Error('项目或经验已变化，请刷新后重新确认');
  if(id!==undefined) {
    if(typeof id!=='string'||!id||!view.rows.some(row=>row.id===id))throw Error('这条经验已变化，请刷新后重新确认');
    const note=!read(service).some(entry=>entry.identity===id);
    const list=note?findings(service):read(service);
    const item=list.find(entry=>entry.identity===id);
    if(!item)throw Error('这条经验已变化，请刷新后重新确认');
    const key=reviewKey(item);
    writeLessons(service,[{key,at:Date.now()},...dismissed(service).filter(d=>d.key!==key)],dismissedFile(service));
    writeLessons(service,list.filter(item=>item.identity!==id),note?notesFile(service):file(service));
    return {removed:true};
  }
  const max=service.db.prepare('SELECT coalesce(max(rowid),0) AS n FROM runs').get().n;
  const tmp=marker(service)+'.'+randomUUID();
  try {
    writeFileSync(tmp,String(max),{flag:'wx',mode:0o600});
    renameSync(tmp,marker(service));
  }finally{rmSync(tmp,{force:true});}
  for(const entry of buildFiles(service))rmSync(entry.path,{force:true});
  rmSync(file(service),{force:true});
  rmSync(notesFile(service),{force:true});
  rmSync(dismissedFile(service),{force:true});
  return {cleared:true};
}
