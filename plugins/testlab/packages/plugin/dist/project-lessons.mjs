import {createHash,randomUUID} from 'node:crypto';
import {readReport} from './runs.mjs';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import {outcome} from './outcomes.mjs';
import {readdirSync,realpathSync,lstatSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file=service=>join(service.dir,'lessons-'+hash(service.team?.scope??null)+'.json');
const scope=p=>hash([p.projects,p.environment,p.team?.flow,p.source?.app,p.appIds??p.appId]);
const context=p=>hash([scope(p),p.file??p.grep]);
export const categories=['dialog','locator','navigation','device','environment','data','recovery','other'];
const stale=30*86400000;
const revision=p=>p.source?.commit ?? p.source?.revision;
function matches(item,{platform,environment,app,category}) {
  return (!platform||item.projects.includes(platform)) && (!environment||item.environment===environment)
    && (!app||app===item.app) && (!category||item.category===category);
}
function read(service) {
  try {
    const list=JSON.parse(readFileSync(file(service),'utf8'));
    return list.filter(n=>Date.now()-n.at<stale).slice(0,32);
  } catch {return [];}
}
function clean(text) {
  if(typeof text!=='string'||!text.trim()||text.length>240||
    /[\x00-\x1f\x7f]|https?:|(?:^|\s)(?:sudo |curl |xcrun |adb |bash |node |git )|1[3-9]\d{9}|\/Users\/|\.p12\b|-----BEGIN|bearer\s|[\w+/=-]{40,}|(?:password|token|secret|cookie|authorization|密码|私钥)\s*[:=：]/i.test(text))
    throw Error('请只写简短的现象与处理方法，不能包含凭据、路径、链接或日志');
  return text.trim();
}
function evidence(service,id) {
  if(typeof id!=='string')throw Error('RUN_NOT_FOUND');
  const row=service.row(id);
  const params=JSON.parse(row.params);
  if(params.team?.scope!==service.team?.scope)throw Error('RUN_NOT_FOUND');
  return {row,params};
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
function proof(item) {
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
function verified(report,required) {
  if(!report.acceptance.allVerified || report.acceptance.retried)return false;
  const index=new Map(report.cases.map(item=>[item.caseId,item]));
  return required.every(({caseId,named,steps})=>{
    const item=index.get(caseId);
    if(!item)return false;
    const p=proof(item);
    return !p.invalid && (p.named.length||p.steps.length) && covers(p.named,named) && covers(p.steps,steps);
  });
}

// A helper is a pointer inside the current test suite, never executable input.
function helperDigest(service,helper) {
  if(typeof helper!=='string'||helper.length>180||
    !/^(?:[\p{L}\d_-]+\/)*[\p{L}\d_-]+(?:\.[\p{L}\d_-]+)*\.[cm]?[jt]s#[A-Za-z_$][\w$]*$/u.test(helper))return;
  const [file,symbol]=helper.split('#');
  try {
    const path=join(service.tests,file);
    if(realpathSync(path)!==path)return;
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.size>256*1024)return;
    const code=readFileSync(path,'utf8');
    if(code.match(/[\w$]+/g)?.includes(symbol))return hash(code);
  } catch {return;}
}

export function saveLesson(service,{failedRunId,runId,caseId,problem,solution,category='other',issueKey,helper}) {
  if (!categories.includes(category)) throw Error('未知的经验分类');
  if(issueKey!==undefined && (typeof issueKey!=='string'||!/^[a-z][a-z0-9_-]{0,38}$/.test(issueKey)||clean(issueKey)!==issueKey))throw Error('请使用简短的问题标识');
  const after=evidence(service,runId);
  let evidenceCases;
  if(failedRunId!==undefined) {
    const prior=evidence(service,failedRunId);
    if(outcome(service.db,failedRunId,prior.row.state)==='blocked')throw Error('环境阻塞不能作为用例失败证据');
    if(!['error','failed'].includes(prior.row.state)||after.row.state!=='passed'||
        after.row.started<prior.row.ended||context(prior.params)!==context(after.params))
      throw Error('需要同一环境、项目和筛选条件下先失败后通过的两次运行');
    evidenceCases=readReport(service.db,service.dir,failedRunId).cases.filter(c=>c.result==='failed');
  }
  const report=readReport(service.db,service.dir,runId);
  const passed=new Map(report.cases.filter(c=>c.result==='passed').map(c=>[c.caseId,c]));
  if(!evidenceCases) {
    // A first-pass practice needs a declared regression and a specific checked case.
    // Never downgrade a fix to this path to bypass the original assertion comparison.
    const item=passed.get(caseId);
    const declared=item?.attempts.at(-1)?.checks.some(c=>after.params.requiredChecks?.includes(c.label)||
      after.params.requiredChecksByProject?.[item.project]?.includes(c.label));
    if(!issueKey||!report.acceptance.fullRegression||!declared)
      throw Error('首次通过需提供稳定标识、具体用例和正式回归的命名断言');
    const earlier=service.db.prepare(`SELECT r.params FROM runs r WHERE r.state IN ('error','failed')
      AND json_extract(r.params,'$.team.scope') IS ? AND r.rowid>?
      AND EXISTS(SELECT 1 FROM events WHERE run=r.id AND json_extract(body,'$.kind')='case.end'
        AND json_extract(body,'$.caseId')=? AND json_extract(body,'$.result')='failed')`);
    for(const row of earlier.iterate(service.team?.scope??null,watermark(service),caseId))
      if(scope(JSON.parse(row.params))===scope(after.params))throw Error('已有失败记录，修复后请提供 failedRunId 核对原断言');
    evidenceCases=[item];
  }
  if(!evidenceCases.length||evidenceCases.some(c=>!passed.has(c.caseId)))throw Error('未验证原先失败的用例');
  if (report.acceptance.unresolved.length) throw Error('未确认数据恢复，不能保存成功经验');
  const original=evidenceCases.map(proof).sort((a,b)=>a.caseId.localeCompare(b.caseId));
  const required=original.map(p=>proof(passed.get(p.caseId)));
  if(required.some(p=>!p.named.length&&!p.steps.length))throw Error('原失败用例的最终复跑缺少断言证据');
  if(after.params.previous||!verified(report,original))throw Error('需在无重试的完整选定范围内验证原用例和断言后保存经验');
  const digest=helper===undefined?undefined:helperDigest(service,helper);
  if(helper!==undefined&&!digest)throw Error('公共方法必须指向测试工程内已有的源码文件和方法');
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
  const identity=issueKey?hash([scope(after.params),category,issueKey]):
    hash([scope(after.params),category,required.map(p=>p.caseId),cause]);
  const lesson={key,scope:scope(after.params),identity,required,purpose,issueKey,helper,digest,
    projects,environment,category,app:after.params.appId??after.params.source?.app,
    revision:revision(after.params),failedRunId,runId,problem:clean(problem),solution:clean(solution),at:Date.now()};
  const same=n=>n.identity===identity || (issueKey && n.issueKey===issueKey &&
    n.scope===lesson.scope && n.category===category);
  const current=read(service);
  const order=service.db.prepare('SELECT rowid AS n FROM runs WHERE id=?');
  const seq=order.get(runId).n;
  const cutoff=watermark(service);
  if(seq<=cutoff || (failedRunId && order.get(failedRunId).n<=cutoff) ||
      current.some(n=>same(n)&&order.get(n.runId)?.n>seq))
    throw Error('复验记录已过期，请使用最新的复验结果');
  writeLessons(service,[lesson,...current.filter(n=>!same(n))]);
  return {saved:true,runId,failedRunId};
}

function writeLessons(service,list) {
  const path=file(service),temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,JSON.stringify(list.slice(0,32)),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}

function checkLesson(service,lesson,runs,filter) {
  if(!lesson.required?.length)return 'recheck';
  if(lesson.helper && helperDigest(service,lesson.helper)!==lesson.digest)return 'helper_changed';
  if(filter.revision && filter.revision!==lesson.revision)return 'revision_changed';
  const unknown=!lesson.revision && lesson.projects.some(p=>p==='ios'||p==='android')?'revision_unknown':undefined;
  for(const row of runs) {
    if(row.scope!==lesson.scope)continue;
    if(revision(row.params)!==lesson.revision)return 'revision_changed';
    if(row.result==='blocked'||row.result==='not_run') {
      if(row.key===lesson.key)return 'blocked';
      continue;
    }
    row.ends??=endedCases(service,row.id);
    if(!lesson.required.some(p=>row.ends.has(p.caseId)))continue;
    if(row.state!=='passed'||row.params.previous)return 'recheck';
    if(row.params.purpose==='debug') {
      if(row.id===lesson.runId)return 'debug_only';
      continue;
    }
    if(row.id===lesson.runId)return unknown;
    row.report??=readReport(service.db,service.dir,row.id);
    return verified(row.report,lesson.required)?unknown:'assertions_changed';
  }
  return 'recheck';
}

// Use literal terms and Chinese bigrams, never a regular expression from
// the caller. Rank the full scoped set before limiting the response.
function terms(text) {
  return new Set((text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_]+/gu)??[])
    .flatMap(word=>/\p{Script=Han}/u.test(word)&&word.length>2
      ?Array.from({length:word.length-1},(_,i)=>word.slice(i,i+2)):[word]));
}
function rank(item,query,recent) {
  const words=terms([item.problem,item.helper,item.issueKey].join(' '));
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

// Derive outstanding failures even when the previous chat stopped before
// the agent could summarize. Read existing receipts, never replay raw logs.
export function projectLessons(service,filter={},{targeted=false,browse=false}={}) {
  if (!filter || typeof filter!=='object'||Array.isArray(filter) ||
    Object.entries(filter).some(([k,v])=>!['platform','environment','app','revision','category','query','caseId'].includes(k) ||
        typeof v!=='string'||!v.trim()||v.length>240) ||
    (filter.category!==undefined && !categories.includes(filter.category))) throw Error('无效的项目经验筛选条件');
  // The project experience page can browse all entries. Agent preflight
  // needs an explicit task, even when the caller knows the platform.
  const query=terms(filter.query??'');
  if(!query.size && (filter.query || (targeted && !filter.caseId)))return {recent:[],lessons:[]};
  const runs=service.db.prepare(`SELECT id,state,params,ended FROM runs
    WHERE state IN ('passed','failed','error') AND json_extract(params,'$.team.scope') IS ?
    AND rowid>? ORDER BY rowid DESC LIMIT 60`).all(service.team?.scope??null,watermark(service));
  const latest=new Map(), history=[];
  for(const row of runs) {
    if(!row.ended||Date.now()-Date.parse(row.ended)>stale)continue;
    const params=JSON.parse(row.params),key=context(params);
    const result=outcome(service.db,row.id,row.state);
    history.push({id:row.id,state:row.state,key,scope:scope(params),params,result});
    if(['blocked','not_run'].includes(result))continue;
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
    const params=history.find(h=>h.id===item.runId).params;
    const words=terms([params.grep,params.planTitle].join(' '));
    return [...query].some(word=>words.has(word));
  }).slice(0,8).map(({stop,...item})=>item);
  const candidates=read(service).filter(item=>matches(item,filter)&&
    (!filter.caseId||item.required?.some(p=>p.caseId===filter.caseId)))
    .map(item=>rank(item,query,history[0]));
  const lessons=relevant(candidates,query)
    .map(entry=>({...entry,reason:checkLesson(service,entry.item,history,filter)}))
    .filter(({reason})=>!browse || !reason || reason==='revision_unknown')
    .sort((a,b)=>Number(!!a.reason)-Number(!!b.reason)||b.score-a.score)
    .slice(0,browse?32:8).map(({item,reason})=>{
      const {key,scope,identity,digest,required,...lesson}=item;
      if(browse)return {id:identity,category:item.category,projects:item.projects,
        problem:item.problem,solution:item.solution,reason};
      // An unverified device build needs an on-device check. A known
      // invalidation must not supply the old steps or helper as a fallback.
      if(targeted && reason && reason!=='revision_unknown'){
        delete lesson.helper;
        delete lesson.solution;
      }
      return {...lesson,caseIds:required?.map(p=>p.caseId),recheck:!!reason,reason};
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
