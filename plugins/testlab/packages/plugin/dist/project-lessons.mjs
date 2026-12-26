import {createHash,randomUUID} from 'node:crypto';
import {readReport} from './runs.mjs';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {outcome} from './outcomes.mjs';
import {realpathSync,readdirSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {readSuite,suiteDigest} from './team-files.mjs';

const require=createRequire(import.meta.url);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file=service=>join(service.dir,'lessons-'+hash(service.team?.scope??null)+'.json');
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
    return list.filter(n=>Date.now()-n.at<stale).slice(0,32).map(n=>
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
  const all=service.db.prepare('SELECT body FROM diagnoses WHERE run=? ORDER BY rowid').all(id).map(r=>JSON.parse(r.body));
  const ids=new Set();
  for(const {caseId} of required){
    const related=all.filter(d=>!d.caseId||d.caseId===caseId);
    const last=related.at(-1);
    if(related.some(d=>d.category==='product')||!last?.verified?.length||last.missing?.length||
      !['test','data','environment'].includes(last.category)||!last.caseId&&required.length>1)return;
    ids.add(last.id);
  }
  return [...ids];
}

function declared(item,params){
  return item?.attempts.at(-1)?.checks.some(c=>params.requiredChecks?.includes(c.label)||
    params.requiredChecksByProject?.[item.project]?.includes(c.label));
}

export function baseline(report) {
  const items=report.run.baselines??{};
  if(Object.values(items).some(b=>b.state==='conflict')||
    report.cases.some(c=>c.attempts.some(a=>a.baseline)&&items[c.project]?.state!=='recorded'))return;
  return hash(items);
}

export function saveLesson(service,{failedRunId,runId,caseId,problem,solution,category='other',issueKey,helper,target,avoidWhen}) {
  if (!categories.includes(category)) throw Error('未知的经验分类');
  if(issueKey!==undefined && (typeof issueKey!=='string'||!/^[a-z][a-z0-9_-]{0,38}$/.test(issueKey)||clean(issueKey)!==issueKey))throw Error('请使用简短的问题标识');
  const after=evidence(service,runId);
  let evidenceCases,failedBaseline;
  if(failedRunId!==undefined) {
    const prior=evidence(service,failedRunId);
    if(outcome(service.db,failedRunId,prior.row.state)==='blocked')throw Error('环境阻塞不能作为用例失败证据');
    if(!['error','failed'].includes(prior.row.state)||after.row.state!=='passed'||
        after.row.started<prior.row.ended||context(prior.params)!==context(after.params))
      throw Error('需要同一环境、项目和筛选条件下先失败后通过的两次运行');
    const failed=readReport(service.db,service.dir,failedRunId);
    failedBaseline=baseline(failed);
    if(failed.acceptance.unresolved?.length)throw Error('未确认原始失败的数据恢复，不能保存成功经验');
    evidenceCases=failed.cases.filter(c=>c.result==='failed');
  }
  const report=readReport(service.db,service.dir,runId);
  const passed=new Map(report.cases.filter(c=>c.result==='passed').map(c=>[c.caseId,c]));
  if(!evidenceCases) {
    // A first-pass practice needs a declared regression and a specific checked case.
    // Never downgrade a fix to this path to bypass the original assertion comparison.
    const item=passed.get(caseId);
    if(!issueKey||!report.acceptance.fullRegression||!declared(item,after.params))
      throw Error('首次通过需提供稳定标识、具体用例和正式回归的命名断言');
    const earlier=service.db.prepare(`SELECT r.id,r.params FROM runs r WHERE r.state IN ('error','failed')
      AND json_extract(r.params,'$.repair') IS NULL AND json_extract(r.params,'$.team.scope') IS ? AND r.rowid>?
      AND EXISTS(SELECT 1 FROM events WHERE run=r.id AND json_extract(body,'$.kind')='case.end'
        AND json_extract(body,'$.caseId')=? AND json_extract(body,'$.result')='failed')`);
    for(const row of earlier.iterate(service.team?.scope??null,watermark(service),caseId)){
      if(scope(JSON.parse(row.params))!==scope(after.params))continue;
      const root=recordedRoot(service,row.id);
      if(!root||root===after.inputRoot)throw Error('已有失败记录，修复后请提供 failedRunId 核对原断言');
    }
    evidenceCases=[item];
  }
  if(!evidenceCases.length||evidenceCases.some(c=>!passed.has(c.caseId)))throw Error('未验证原先失败的用例');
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
  const result=checkLesson(service,lesson,history(service),{},inputs);
  // A new, unproven suggestion must never overwrite a saved solution.
  const saved=!result.recheck||!current.some(same);
  if(saved)writeLessons(service,[lesson,...current.filter(n=>!same(n))]);
  return {saved,runId,failedRunId,diagnosisIds:lesson.diagnosisIds,...result};
}

// A report can point to a repair worth reviewing, but never writes a
// solution on behalf of a reader. Use the same proof as a saved lesson.
export function lessonReview(service,report,source){
  const {runId,state}=report.run;
  if(!source||source!==report.sourceConversation||state!=='passed'||!report.acceptance?.fullRegression||
     !report.run.inputDigest||report.run.repair)return;
  const runs=history(service),after=runs.find(r=>r.id===runId);
  if(!after?.inputRoot||after.params.previous||after.params.purpose==='debug')return;
  const related=runs.filter(r=>r.key===after.key&&r.params.purpose!=='debug');
  if(related[0]!==after)return;
  const prior=related[1];
  if(!prior||prior.state!=='failed'||prior.result==='blocked'||prior.inputRoot!==after.inputRoot||
     service.row(prior.id).ended>report.run.startedAt)return;
  if(read(service).some(n=>n.runId===runId&&n.failedRunId===prior.id))return;
  const failed=readReport(service.db,service.dir,prior.id);
  const cases=failed.cases.filter(c=>c.result==='failed');
  if(cases.length!==1||failed.acceptance.unresolved?.length||!failed.run.inputDigest||
     failed.run.inputDigest===report.run.inputDigest||!verified(report,cases.map(proof)))return;
  const {caseId,project}=cases[0];
  const required=[proof(report.cases.find(c=>c.caseId===caseId))];
  const ids=diagnosisIds(service,prior.id,required);
  if(!ids)return;
  const hits=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' AND json_extract(body,'$.caseId')=?");
  const helpers=id=>{
    const ends=hits.all(id,caseId).map(r=>JSON.parse(r.body));
    return ends.length===1&&ends[0].project===project&&ends[0].code?.state==='matched'
      ?new Map(ends[0].helpers??[]):new Map();
  };
  const before=helpers(prior.id),afterHits=helpers(runId);
  const changed=[...afterHits].filter(([key,sig])=>before.has(key)&&before.get(key)!==sig);
  if(!changed.length)return;
  const inputs=currentInputs(service);
  const candidate={runId,failedRunId:prior.id,inputRoot:after.inputRoot,scope:after.scope,key:after.key,
    required,diagnosisIds:ids,revisions:revisions(after.params),projects:after.params.projects,
    baseline:baseline(report),failedBaseline:baseline(failed)};
  after.report=report;
  const methods=[];
  for(const [key,digest] of changed){
    const helper=inputs.name(key);
    if(!helper||!inputs.helper(helper))continue;
    if(!checkLesson(service,{...candidate,helper,digest},runs,{},inputs).recheck)methods.push(helper);
    if(methods.length===5)break;
  }
  if(methods.length)return {failedRunId:prior.id,runId,caseId,methods,
    next:'核对实际修复和适用条件。可复用的项目规则用 project_lesson_save 保存，helper 选本次修复的公共入口，说明何时用、何时不用和如何核验。'};
}

function writeLessons(service,list) {
  const path=file(service),temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,JSON.stringify(list.slice(0,32)),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}

function checkLesson(service,lesson,runs,filter,inputs) {
  const pending=reason=>({recheck:true,reason});
  if(!lesson.required?.length)return pending('recheck');
  if(!lesson.inputRoot)return pending('code_unknown');
  const source=runs.findIndex(row=>row.id===lesson.runId);
  if(source<0)return pending('source_missing');
  if(lesson.failedRunId){
    const prior=runs.find(row=>row.id===lesson.failedRunId);
    if(!prior||prior.inputRoot!==lesson.inputRoot||prior.scope!==lesson.scope)return pending('source_missing');
    prior.ends??=endedCases(service,prior.id);
    if(!lesson.required.every(p=>prior.ends.has(p.caseId)))return pending('source_missing');
    if(!lesson.diagnosisIds?.length||!isDeepStrictEqual(lesson.diagnosisIds,diagnosisIds(service,prior.id,lesson.required)))
      return pending('diagnosis_unverified');
  }
  const helper=lesson.helper&&inputs.helper(lesson.helper);
  if(lesson.helper && (!helper||helper.signature!==lesson.digest))return pending('helper_changed');
  const selected=filter.platform?lesson.revisions?.[filter.platform]:lesson.revision;
  if(filter.revision && filter.revision!==selected)return pending('revision_changed');
  // Never fall back to an older green run if the saved one was archived.
  for(const row of runs.slice(0,source+1)) {
    if(row.scope!==lesson.scope)continue;
    if(!isDeepStrictEqual(revisions(row.params),lesson.revisions))return pending('revision_changed');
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
    if(!report.acceptance.fullRegression||!cases.every(item=>declared(item,row.params)))return pending('incomplete_regression');
    if(row.inputRoot!==lesson.inputRoot||!report.run.inputDigest||cases.some(item=>item.attempts.at(-1).code?.state!=='matched'))return pending('code_unknown');
    if(report.run.inputDigest!==inputs.digest())return pending('code_changed');
    if(helper){
      row.hits??=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end'")
        .all(row.id).map(r=>JSON.parse(r.body));
      if(!cases.every(item=>row.hits.some(e=>e.caseId===item.caseId&&e.project===item.project&&e.result==='passed'&&
          e.proven===true&&!e.attempt&&e.helpers?.some(([key,sig])=>key===helper.key&&sig===helper.signature))))
        return pending('helper_unverified');
    }
    if(lesson.projects.some(p=>(p==='ios'||p==='android')&&!lesson.revisions[p]&&
      report.run.baselines?.[p]?.state!=='recorded'))return pending('revision_unknown');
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
  const runs=service.db.prepare(`SELECT id,state,params,ended,
      (SELECT json_extract(body,'$.inputRoot') FROM events
        WHERE run=runs.id AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1) AS inputRoot
    FROM runs WHERE state IN ('passed','failed','error') AND json_extract(params,'$.repair') IS NULL AND json_extract(params,'$.team.scope') IS ?
    AND rowid>? ORDER BY rowid DESC LIMIT 60`).all(service.team?.scope??null,watermark(service));
  const history=[],root=suiteRoot(service);
  for(const row of runs) {
    if(!row.ended||Date.now()-Date.parse(row.ended)>stale)continue;
    const {inputRoot}=row;
    // Keep legacy failures as counterexamples. A missing origin cannot
    // establish a successful verification or answer a targeted lookup.
    if(inputRoot&&inputRoot!==root)continue;
    const params=JSON.parse(row.params),key=context(params);
    // A successful report only needs a few related runs. Avoid parsing
    // every historical step just to decide whether a review applies.
    history.push({id:row.id,inputRoot,state:row.state,key,scope:scope(params),params,
      get result(){return outcome(service.db,row.id,row.state);}});
  }
  return history;
}

// Derive outstanding failures even when the previous chat stopped before
// the agent could summarize. Read existing receipts, never replay raw logs.
export function projectLessons(service,filter={},{targeted=false,browse=false,methods=[]}={}) {
  if (!filter || typeof filter!=='object'||Array.isArray(filter) ||
    Object.entries(filter).some(([k,v])=>!['platform','environment','app','revision','category','query','caseId'].includes(k) ||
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
  const candidates=read(service).filter(item=>root&&item.inputRoot===root&&matches(item,filter)&&
    (!filter.caseId||item.required?.some(p=>p.caseId===filter.caseId)))
    .map(item=>rank(item,query,runs[0]));
  const literal=query.size||filter.caseId||!targeted?relevant(candidates,query):[];
  const selected=new Set(literal.map(e=>e.item));
  const related=candidates.filter(e=>e.item.helper&&linked.has(e.item.helper));
  const lessons=[...new Set([...literal,...related])]
    .map(entry=>({...entry,linked:related.includes(entry),...checkLesson(service,entry.item,runs,filter,inputs)}))
    // A failed or stale proof must never introduce a new practice by association.
    .filter(entry=>!entry.recheck||selected.has(entry.item))
    .filter(({reason})=>!browse || !reason || reason==='revision_unknown')
    .sort((a,b)=>Number(!!a.reason)-Number(!!b.reason)||Number(b.linked)-Number(a.linked)||b.score-a.score)
    .slice(0,browse?32:8).map(({item,reason,verificationRunId,linked})=>{
      const {key,scope,identity,inputRoot,digest,required,baseline,failedBaseline,...lesson}=item;
      if(browse)return {id:identity,category:item.category,projects:item.projects,
        problem:item.problem,solution:item.solution,reason};
      // An unverified device build needs an on-device check. A known
      // invalidation must not supply the old steps or helper as a fallback.
      if(targeted && reason){
        delete lesson.helper;
        delete lesson.solution;
      }
      return {...lesson,...(linked&&!reason&&{viaHelper:true}),caseIds:required?.map(p=>p.caseId),recheck:!!reason,reason,verificationRunId};
    });
  return {recent,lessons};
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
export function clearExperience(service,token,gesture,id) {
  if(gesture!==true)throw Error('请在项目经验页确认操作');
  const view=experience(service);
  if(view.token!==token)throw Error('项目或经验已变化，请刷新后重新确认');
  if(id!==undefined) {
    if(typeof id!=='string'||!id||!view.rows.some(row=>row.id===id))throw Error('这条经验已变化，请刷新后重新确认');
    writeLessons(service,read(service).filter(item=>item.identity!==id));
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
  return {cleared:true};
}
