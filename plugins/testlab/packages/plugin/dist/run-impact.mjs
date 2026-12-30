import {failureReview} from './workflow.mjs';
import {isDeepStrictEqual as equal} from 'node:util';
import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {readSuite,suiteDigest,sharedSuiteDigest} from './team-files.mjs';
import {watermark,proof,verified} from './project-lessons.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const requireIndex=createRequire(import.meta.url);

function inputs(service,report,source){
  const {runId}=report.run;
  const p=JSON.parse(service.row(runId).params);
  if(p.team?.scope!==service.team?.scope||report.sourceConversation!==source||report.run.archived)
    throw Error('RUN_NOT_FOUND');
  const row=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1").get(runId);
  const start=row&&JSON.parse(row.body);
  if(!start?.inputRoot)throw Error('COMPARISON_UNAVAILABLE · 缺少本次运行的工程来源');
  const hits=new Map(),signatures=new Map();
  for(const {body} of service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' ORDER BY seq").iterate(runId)){
    const {caseId,helpers}=JSON.parse(body);
    if(helpers)signatures.set(caseId,new Map(helpers));
    hits.set(caseId,new Set(helpers?.map(([key])=>key)));
  }
  return {p,start,hits,signatures};
}

const required=(r,p)=>[...new Set([...r.requiredChecks,...r.requiredChecksByProject?.[p]??[]])];
function target(r,p){
  const t=r.targets?.[p];
  return t&&[t.device,t.appId,t.version,t.build,t.commit,t.sha256];
}
const partial=p=>p.repair||p.previous||p.partialSelection||p.debugStep||p.retries||p.repeat!==1;
const incomplete=r=>r.errors.length||r.acceptance.missing||r.acceptance.unresolved.length||
  r.acceptance.missingProjects.length||!['passed','failed'].includes(r.run.state)||
  r.cases.length!==r.planned||r.cases.some(c=>!r.run.projects.includes(c.project)||
    c.attempts.length!==1||!['passed','failed'].includes(c.attempts[0].status)||
    c.attempts[0].code?.state!=='matched');

// This is a read-only comparison of two immutable records. Never re-open
// the current checkout, combine outcomes, or authorize a rerun here.
export function compareRuns(service,current,compareRunId,source,compareHelper){
  if(compareHelper!==undefined&&(typeof compareHelper!=='string'||compareHelper.length>360||
      !/^[^#\x00-\x1f]+#[^#\x00-\x1f]+$/.test(compareHelper)))throw Error('INVALID_HELPER');
  const keyToReview=compareHelper&&sha(compareHelper);
  if(!source||typeof compareRunId!=='string'||compareRunId===current.run.runId||
    service.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(compareRunId)?.conversation!==source)
    throw Error('RUN_NOT_FOUND');
  const previous=service.report(compareRunId);
  const old=inputs(service,previous,source),now=inputs(service,current,source);
  if(old.start.inputRoot!==now.start.inputRoot)throw Error('RUN_NOT_FOUND');
  const a=previous.run,b=current.run;
  if(b.startedAt<a.startedAt)throw Error('COMPARISON_ORDER · 请把新尝试作为 runId，原运行作为 compareRunId');
  const projects=[...new Set([...a.projects,...b.projects])];
  const before=old.start.inputFiles,after=now.start.inputFiles;
  const reasons=new Set(),affected=new Set();
  let changed=[];
  if(!before||!after)reasons.add('unknownInputs');
  else{
    const paths=new Set([...Object.keys(before),...Object.keys(after)]);
    changed=[...paths].filter(k=>before[k]!==after[k]);
    if(changed.some(k=>!before[k]||!after[k]))reasons.add('fileSet');
    if(old.start.sharedDigest!==now.start.sharedDigest)reasons.add('sharedInputs');
  }
  if(a.environment!==b.environment)reasons.add('environment');
  if(partial(old.p)||partial(now.p)||old.p.file!==now.p.file||old.p.grep!==now.p.grep||
     incomplete(previous)||incomplete(current))reasons.add('incompleteScope');
  const unaccounted=new Set(changed);
  for(const r of [previous,current]){
    for(const c of r.cases){
      const code=c.attempts.at(-1)?.code;
      if(!code?.closed)reasons.add('openDependencies');
      // Workers may retain earlier modules. Including these can widen the
      // suggested scope, but can never exclude a potential caller.
      for(const key of changed)if(code?.modules?.[key]){
        affected.add(c.project);
        unaccounted.delete(key);
      }
    }
  }
  if(unaccounted.size)reasons.add('unknownConsumers');
  const byProject=Object.create(null);
  const next=new Map(current.cases.map(c=>[c.caseId,c]));
  let covered=true;
  for(const p of projects){
    const original=previous.cases.filter(c=>c.project===p);
    const selected=b.projects.includes(p);
    const checks=required(a,p),declared=required(b,p);
    const outstanding=checks.filter(label=>!selected||!declared.includes(label)||current.acceptance.byProject[p]?.missingChecks.includes(label));
    const missing=[],lostHits=[];
    // One unit per original case and helper, irrespective of execution count.
    // A changed signature can include a transitive dependency. It proves
    // neither adoption of the return value nor the business result.
    const helperRecheck={changed:0,same:0,missing:0,unknown:0};
    const requested=keyToReview&&{originalCallers:0,changed:0,same:0,missing:0,unknown:0};
    for(const c of original){
      const fresh=next.get(c.caseId);
      if(fresh?.project!==p||fresh.attempts.at(-1)?.status!=='passed')missing.push(c.caseId);
      let lost=false;
      for(const key of old.hits.get(c.caseId)??[]){
        const before=old.signatures.get(c.caseId)?.get(key);
        const after=now.signatures.get(c.caseId)?.get(key);
        let status;
        if(fresh?.project!==p||!now.hits.get(c.caseId)?.has(key)){
          lost=true;
          status='missing';
        }else if(!before||!after||[c,fresh].some(item=>item.attempts.length!==1||item.attempts[0].code?.state!=='matched')){
          status='unknown';
        }else status=before===after?'same':'changed';
        helperRecheck[status]++;
        if(key===keyToReview){
          requested.originalCallers++;
          requested[status]++;
        }
      }
      if(lost)lostHits.push(c.caseId);
    }
    const base=a.baselines[p],value=b.baselines[p];
    if(base?.state!=='recorded'||selected&&value?.state!=='recorded')reasons.add('unknownBaseline');
    else if(selected){
      if(base.data!==value.data)reasons.add('data');
      if(base.dependencies!==value.dependencies)reasons.add('dependencies');
      if(base.build!==value.build||!equal(target(a,p),target(b,p)))reasons.add('buildOrDevice');
    }
    if(selected&&(original.length!==current.acceptance.byProject[p]?.cases||
        original.some(c=>!next.has(c.caseId))||!equal(checks.sort(),declared.sort())))reasons.add('selection');
    if(selected&&lostHits.length)affected.add(p);
    if(!selected||!checks.length||outstanding.length||missing.length||lostHits.length)covered=false;
    byProject[p]={selected,originalCases:original.length,missingCases:missing,missingChecks:outstanding,
      unconfirmedCallers:lostHits,helperRecheck,baseline:selected?value?.state:'notRun'};
    if(requested){
      // A hit in a diagnostic copy must never stand in for the original
      // caller. A signature includes dependencies, not just the function.
      const formal=selected&&b.purpose==='regression'&&b.state==='passed'&&current.acceptance.allVerified===true&&
        old.p.catalogId===now.p.catalogId&&old.p.file===now.p.file&&old.p.grep===now.p.grep&&
        (current.acceptance.fullRegression===true||current.acceptance.selectedRegression===true)&&
        !missing.length&&!outstanding.length&&checks.length>0&&equal(checks,declared)&&
        a.environment===b.environment&&equal(target(a,p),target(b,p));
      byProject[p].requestedHelper={...requested,formal,
        next:!requested.originalCallers?'原运行无该方法命中证据。先核对方法标识和原调用入口。':
          requested.missing||requested.unknown?'原调用入口缺失或版本未核实，不能用调试副本代替。':
          requested.same?'仍有入口命中原方法版本，核对修复是否只改在临时副本中。':
          !formal?'已命中变化的方法或依赖，仍缺原入口的正式通过。':
          '原入口正式通过并命中变化的方法或依赖。另查具体改动和原断言是否使用了返回值。'};
    }
  }
  if(!affected.size&&a.inputDigest!==b.inputDigest)reasons.add('unknownConsumers');
  const failed=previous.cases.filter(c=>c.result==='failed');
  for(const c of failed)affected.add(c.project);
  const priority=reasons.size?projects:projects.filter(p=>affected.has(p));
  // Independent of priority. Only this new run can supply formal evidence.
  const sameScopeRegression=covered&&!reasons.size&&current.acceptance.fullRegression&&
    verified(current,previous.cases.map(proof));
  const review=a.environment===b.environment?failureReview(current.cases,previous.cases):undefined;
  return {...(review&&{failureReview:review}),compareRunId,originalState:a.state,originalFailures:failed.map(c=>c.caseId),
    changedFiles:before&&after?changed.length:null,priority,reasons:[...reasons],
    missingProjects:a.projects.filter(p=>!b.projects.includes(p)),byProject,sameScopeRegression};
}

// Read-only triage for an explicitly requested report. The loaded module
// map can narrow the *next debug attempt*, never the acceptance contract.
export function localPlan(service,report,source) {
  const {run,cases,acceptance}=report;
  if(!source||report.sourceConversation!==source||run.archived||run.repair||
    !['failed','error'].includes(run.state)||!run.inputDigest||!service.tests)return;
  const failed=cases.filter(c=>c.result==='failed');
  if(!failed.length||!service.db.prepare('SELECT 1 FROM runs WHERE id=? AND rowid>?').get(run.runId,watermark(service)))return;
  const {p,start,signatures}=inputs(service,report,source);
  if(p.repair||p.previous||p.retries||p.repeat!==1||start.inputRoot!==sha(realpathSync(service.tests)))return;
  const unresolved=!!acceptance.unresolved?.length;
  const reviewWrite=unresolved||!!(p.apiBinding||p.writeBinding);
  const focus=new Set(failed.map(c=>c.project));
  const result={focus:[...focus],reviewWrite,mode:unresolved?'readback':'inspect',
    next:unresolved?'先查原操作和恢复证明。结果不明时只读核实，不重放。':
      '先查失败端与实际命中的方法。核实原因和数据归属后按原授权局部调试，正式验收保留原范围。'};
  if(unresolved)return result;
  const suite=readSuite(service.tests,{complete:true});
  const digest=suiteDigest(suite);
  const same=digest===run.inputDigest;
  result.code=same?'same':'changed';
  const complete=!incomplete(report)&&start.inputFiles&&start.sharedDigest===sharedSuiteDigest(suite)&&
    cases.length===report.planned&&!acceptance.missingProjects?.length&&
    cases.every(c=>c.attempts.length===1&&c.attempts[0].code?.state==='matched'&&
      c.attempts[0].code.closed===true&&c.attempts[0].code.modules);
  if(complete&&!reviewWrite&&!partial(p)){
    const changed=suite.files.filter(f=>start.inputFiles[sha(f.path)]!==sha(f.content)).map(f=>sha(f.path));
    const stableSet=suite.files.length===Object.keys(start.inputFiles).length&&
      changed.every(k=>Object.hasOwn(start.inputFiles,k)&&cases.some(c=>c.attempts[0].code.modules[k]));
    if(stableSet&&(same||changed.length)){
      for(const c of cases)if(changed.some(k=>c.attempts[0].code.modules[k]))focus.add(c.project);
      result.focus=[...focus];
      const defer=run.projects.filter(project=>!focus.has(project)&&run.baselines?.[project]?.state==='recorded'&&
        cases.some(c=>c.project===project)&&cases.filter(c=>c.project===project).every(c=>
          c.result==='passed'&&c.attempts[0].checks.length&&!proof(c).invalid)&&
        !acceptance.byProject?.[project]?.missingChecks?.length);
      if(defer.length)result.deferDuringDebug=defer;
    }
  }
  if(p.debugStep)return result;
  const index=requireIndex('./code-index.mjs').indexSuite(service.tests);
  if(index.truncated||index.skipped.length||index.root!==realpathSync(service.tests))return result;
  const files=new Map(suite.files.map(f=>[f.path,sha(f.content)]));
  for(const mod of index.files.values())if(mod.digest!==files.get(mod.file))return result;
  const ids=new Map();
  for(const mod of index.files.values())for(const item of mod.cases)if(item.debugId)
    ids.set(item.debugId,(ids.get(item.debugId)??0)+1);
  const suggestions=[];
  for(const c of failed.slice(0,4)){
    if(c.attempts.length!==1||c.attempts[0].code?.state!=='matched')continue;
    const executed=signatures.get(c.caseId);
    if(!executed?.size)continue;
    const methods=[];
    for(const row of index.rows){
      if(!executed.has(row.key)||!row.unique||row.id.length>180||!row.impact?.size)continue;
      if(row.platforms.length&&!row.platforms.includes(c.project))continue;
      const callers=[...row.impact];
      const debug=callers.filter(item=>item.debug);
      const entry=debug.length===1&&debug[0].debugId;
      const changed=executed.get(row.key)!==row.signature;
      const step=!changed&&!reviewWrite&&!p.team&&!p.source&&entry&&ids.get(entry)===1&&
        !debug[0].file.split('/').some(s=>['android','ios','api','web'].includes(s)&&s!==c.project)?entry:undefined;
      methods.push({helper:row.id,callers:callers.length,...(changed&&{changed}),...(step&&{step})});
    }
    methods.sort((a,b)=>Number(!!b.step)-Number(!!a.step)||a.callers-b.callers);
    if(methods.length)suggestions.push({project:c.project,caseId:c.caseId,methods:methods.slice(0,5)});
  }
  if(suggestions.length){
    result.candidates=suggestions;
    if(!reviewWrite)result.next='先查实际命中的公共方法和调用者。step 仅表示共享方法的静态候选，先核对平台、前提、断言和副作用，再用 debug 的 select.step。未改代码先确认现场变化，不重复原跑。局部通过不能代替正式范围。';
  }
  return result;
}

// Compare at most one recent report, only for a known failure symptom.
// Stop at an intervening pass or change to the same selection.
export function repeatedFailure(service,report,source){
  const {run}=report;
  if(!source||source!==report.sourceConversation||run.state!=='failed'||!run.inputDigest||
    !service.tests||report.cases.some(c=>c.attempts.length!==1))return;
  const params=service.row(run.runId).params;
  const p=JSON.parse(params);
  if(p.previous||p.repair||p.retries||p.repeat!==1||p.writeBinding||p.apiBinding||p.team?.scope!==service.team?.scope)return;
  const recent=service.db.prepare(`SELECT r.id,r.params,r.state,o.conversation FROM runs r
    LEFT JOIN run_origins o ON o.run=r.id WHERE r.rowid>? AND r.rowid<(SELECT rowid FROM runs WHERE id=?)
    ORDER BY r.rowid DESC LIMIT 8`).all(watermark(service),run.runId);
  const prior=recent.find(r=>r.conversation===source&&r.params===params);
  if(prior?.state!=='failed')return;
  const first=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1");
  const root=sha(realpathSync(service.tests));
  for(const id of [run.runId,prior.id]){
    const start=JSON.parse(first.get(id)?.body??'{}');
    if(start.inputRoot!==root||start.inputDigest!==run.inputDigest)return;
  }
  if(service.db.prepare('SELECT 1 FROM events WHERE run=? LIMIT 1 OFFSET 2000').get(prior.id))return;
  const previous=service.report(prior.id);
  if(previous.run.archived||previous.acceptance.unresolved.length||report.acceptance.unresolved.length||
    previous.cases.some(c=>c.attempts.length!==1)||!equal(previous.run.targets,run.targets))return;
  const review=failureReview(report.cases,previous.cases);
  if(review?.items.some(i=>i.repeated))return {...review,compareRunId:prior.id};
}
