// Offline review of daily *mobile* catalog regressions, not an unattended
// batch certificate. No device, project code, database or service is opened.
// node script/check-daily-series.mjs < series.json
// {projects,rounds,startedAt,inputDigest,flows,runIds,reports,modes?}
// Use ISO time with a zone, a SHA-256 or "first", and the planned daily flow
// entries (title, requiredChecks, optional requiredChecksByProject). Include
// ALL formal run IDs from the window in launch order, including interruptions.
// Provide the complete terminal reports (plain JSON or MCP text responses).
// A complete window requires one execution mode. Use the MCP assistance.enabled
// receipt or pass modes in runIds order ("conversation" or "script") from
// the original run parameters. When both are present they must agree.
// seriesReview audits suffixes by flow/platform independently of strict status.
// Output uses 1-based positions in the input, never account, device or case text.
import {isDeepStrictEqual as equal} from 'node:util';
import {assessRun} from '../packages/plugin/dist/workflow.mjs';

const text=v=>typeof v==='string'&&v.trim().length>0;
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const unique=a=>Array.isArray(a)&&a.every(text)&&new Set(a).size===a.length;
const mobile=a=>unique(a)&&a.length>0&&a.every(p=>p==='ios'||p==='android');
function time(x){
  if(!text(x)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(x))return NaN;
  const parsed=Date.parse(x);
  // Date.parse normalizes impossible days like February 30.
  return Number.isFinite(parsed)&&new Date(x.slice(0,10)).toISOString().startsWith(x.slice(0,10))?parsed:NaN;
}
const empty=a=>Array.isArray(a)&&!a.length;
function labels(flow,p){
  const common=flow.requiredChecks??[],extra=flow.requiredChecksByProject?.[p]??[];
  if(!unique(common)||!unique(extra)||!unique([...common,...extra]))return;
  return [...common,...extra].sort();
}
function validate(input){
  const {projects,rounds,startedAt,inputDigest,flows,runIds,reports}=input;
  if(!mobile(projects)||!Number.isSafeInteger(rounds)||rounds<2||rounds>100||
      !Number.isFinite(time(startedAt))||!(digest(inputDigest)||inputDigest==='first')||
      !Array.isArray(flows)||!flows.length||flows.length>64||!unique(flows.map(f=>f.title))||
      !flows.every(f=>!f.special&&(!f.projects||mobile(f.projects)&&projects.every(p=>f.projects.includes(p)))&&
        projects.every(p=>labels(f,p)?.length))||!Array.isArray(runIds)||!runIds.every(text)||
      !Array.isArray(reports))throw Error();
}
function unpack(value){
  const result=value?.result??value;
  if(result?.run)return result;
  if(result?.isError||result?.content?.length!==1||result.content[0]?.type!=='text')return;
  try{return JSON.parse(result.content[0].text);}catch{return;}
}
function restored(attempt){
  const records=attempt.restoration;
  if(!records?.length||!Array.isArray(records))return false;
  const observed=attempt.observations.filter(o=>o.kind==='restore').map(({label,value})=>({label,value}));
  if(!equal(records,observed))return false;
  const pending=new Map();
  for(const {label,value} of records){
    if(!text(label))return false;
    const n=pending.get(label)??0;
    if(value==='pending')pending.set(label,n+1);
    else if(value==='verified'&&n)pending.set(label,n-1);
    else return false;
  }
  return [...pending.values()].every(n=>n===0);
}
const targetKey=t=>[t.device,t.appId,t.build,t.version,t.driver,t.commit];
function checkTarget(run,p,targets){
  const target=run.targets?.[p];
  if(target?.deviceKind!=='device'||target.state!=='installed'||!text(target.device)||!text(target.appId)||
     !(text(target.build)||Number.isSafeInteger(target.build))||run.baselines?.[p]?.state==='conflict')return 'target';
  const identity=targetKey(target);
  if(targets.has(p)&&!equal(identity,targets.get(p)))return 'target-change';
  targets.set(p,identity);
}
const unavailable=(reason,position)=>({status:'unavailable',reason,position});
function executionMode({modes,runIds},report,i){
  const enabled=report.executionReview?.assistance?.enabled;
  if(enabled!==undefined&&typeof enabled!=='boolean')return;
  const reported=enabled===undefined?undefined:enabled?'conversation':'script';
  if(modes===undefined)return reported;
  if(!Array.isArray(modes)||modes.length!==runIds.length)return;
  const mode=modes[i];
  if((mode==='conversation'||mode==='script')&&(!reported||mode===reported))return mode;
}
function verify(input,report,state){
  const {flows,projects,rounds}=input,{targets,lanes}=state;
  const fail=reason=>({reason});
  const {run,acceptance:a,errors,summary,verification,cases,planned,plannedByProject}=report;
  const group=flows.findIndex(f=>f.title===run.planTitle);
  if(group===-1||!mobile(run.projects)||!run.projects.every(p=>projects.includes(p)))return fail('scope');
  const flow=flows[group],n=run.projects.length;
  const start=time(run.startedAt),end=time(run.endedAt);
  const interrupted=run.state!=='passed'||run.outcome!=='passed'||!empty(errors);
  if(interrupted&&!state.audit)return fail('interrupted');
  // startedAt includes queue time, so overlapping windows alone do not imply
  // that two workers ran concurrently on the same device.
  if(!Number.isFinite(start)||start<state.previous||!Number.isFinite(end)||end<=start)return fail('time');
  state.previous=start;
  if(!text(report.sourceConversation)||!text(run.environment))return fail('origin');
  state.source??=[report.sourceConversation,run.environment];
  if(!equal(state.source,[report.sourceConversation,run.environment]))return fail('origin');
  state.candidate??=input.inputDigest==='first'?run.inputDigest:input.inputDigest;
  if(!digest(state.candidate)||run.inputDigest!==state.candidate||run.codePinned!==true||
     !equal(run.codeSummary,{matched:n,changed:0,unknown:0}))return fail('code');
  if(interrupted){
    // A failed run never carries a positive formal receipt. Check the saved
    // catalog selection before deciding which series that failure interrupts.
    const omitted=a?.unselectedProjects??[];
    const catalog=flow.projects??projects;
    if(!['failed','error','cancelled','interrupted'].includes(run.state)||run.purpose!=='regression'||
       run.repair||run.archived||a?.roundTrip||a?.stability||a?.retention||
       a?.fullRegression!==false||a.allVerified!==false||!Array.isArray(a.unresolved)||
       !Array.isArray(errors)||!Array.isArray(cases)||!unique(omitted)||
       !equal([...catalog].sort(),[...run.projects,...omitted].sort())||
       (omitted.length?n!==1||a.selectedRegression!==false:a.selectedRegression!==undefined)||
       !run.projects.every(p=>equal(labels(flow,p),labels(run,p))))return fail('interruption-scope');
    for(const p of run.projects){
      const reason=checkTarget(run,p,targets);
      if(reason)return fail(reason);
    }
    return {group,interrupted:true};
  }
  const full=a?.fullRegression===true,selected=a?.selectedRegression===true;
  if(run.purpose!=='regression'||run.repair||run.archived||a?.roundTrip||a?.stability||a?.retention||
     full===selected||a?.allVerified!==true||a.retried!==0||!empty(a.unresolved)||
     !empty(a.missingChecks)||!empty(a.missingProjects)||a.unverifiedRevisions?.length||
     (selected&&(n!==1||a.fullRegression!==false||!mobile(a.unselectedProjects)||
        a.unselectedProjects.some(p=>run.projects.includes(p))))||
     (full&&a.unselectedProjects?.length)||
     (flow.projects&&!equal([...flow.projects].sort(),[...run.projects,...(a.unselectedProjects??[])].sort())))
    return fail('formal');
  if(planned!==n||!Array.isArray(cases)||cases.length!==n||!unique(cases.map(c=>c.caseId))||
     !equal(summary,{total:n,passed:n,failed:0,skipped:0,flaky:0,notRun:0})||
     !run.projects.every(p=>plannedByProject?.[p]===1&&cases.filter(c=>c.project===p).length===1))return fail('coverage');
  if(report.restartReview||report.executionReview?.total>0)return fail('incident');
  const receipts=[];
  for(const p of run.projects){
    const lane=lanes[group].get(p),item=cases.find(c=>c.project===p),attempt=item.attempts?.[0];
    if(!state.audit&&lane.count>=rounds)return fail('extra-round');
    if(item.result!=='passed'||item.attempts?.length!==1||attempt?.status!=='passed'||attempt.error||
       !Array.isArray(attempt.steps)||!Array.isArray(attempt.observations)||
       attempt.observations.some(o=>o.kind==='appRestart'||o.kind==='incident'))return fail('attempt');
    if(!restored(attempt))return fail('recovery');
    const required=labels(flow,p),checks=attempt.checks;
    if(!equal(required,labels(run,p))||!Array.isArray(checks)||
       checks.some(c=>!text(c.label)||!Object.hasOwn(c,'expected')||!Object.hasOwn(c,'actual')||!equal(c.expected,c.actual))||
       required.some(label=>checks.filter(c=>c.label===label).length!==1))return fail('checks');
    const targetError=checkTarget(run,p,targets);
    if(targetError)return fail(targetError);
    if(report.projectStates?.[p]&&report.projectStates[p]!=='passed')return fail('target');
    const code=attempt.code;
    if(!text(item.logicalCaseId)||code?.state!=='matched'||!digest(code.spec)||!digest(code.kit)||
       !digest(code.workerDigest)||code.overflow||code.incomplete||code.indexChanged||code.changed?.length)return fail('attempt-code');
    const signature=[item.logicalCaseId,code.spec,code.kit,full];
    if(!state.audit&&lane.count&&!equal(signature,lane.signature))return fail('lane-change');
    receipts.push({p,lane,signature,count:required.length});
  }
  // Recompute verification and per-platform gaps; never promote a selected
  // receipt to a full one. Missing reports or extra attempts break the prefix.
  const review=assessRun(new Map(cases.map(c=>[c.caseId,c])),run,planned,errors,run,plannedByProject);
  if(!review.acceptance.allVerified||!equal(review.verification,verification)||
     !equal(review.acceptance.byProject,a.byProject)||
     ['missing','unverified','notRun','asserted'].some(k=>a[k]!==review.acceptance[k]))return fail('verification');
  return {group,full,receipts};
}
// Keep the original strict result. Separately inspect *every* inventory entry,
// including failed runs. Never discard a missing report or split a joint result.
function seriesReview(input,index){
  const {projects,rounds,flows,runIds}=input;
  if(!runIds.length)return unavailable('missing-rounds');
  const lanes=flows.map((_,i)=>new Map(projects.map(p=>[p,{
    flow:i+1,project:p,positions:[],breaks:[]
  }])));
  const state={audit:true,previous:time(input.startedAt),targets:new Map(),lanes};
  for(const [i,id] of runIds.entries()){
    const position=i+1,report=index.get(id);
    let entry;
    try{entry=verify(input,report,state);}catch{return unavailable('malformed-report',position);}
    if(entry.reason)return unavailable(entry.reason,position);
    const mode=executionMode(input,report,i);
    if(!mode)return unavailable('mode',position);
    const {run,acceptance}=report;
    for(const p of run.projects){
      const lane=lanes[entry.group].get(p);
      const scope=acceptance.unselectedProjects?.length?'selected':'full';
      if(entry.interrupted){
        // The paired result is indivisible even if one case on it was green.
        lane.breaks.push({position,reason:'interrupted',state:run.state,mode,scope,
          prior:lane.positions,unresolved:acceptance.unresolved.length});
        lane.positions=[];
        delete lane.mode;
        delete lane.scope;
        continue;
      }
      const {signature}=entry.receipts.find(receipt=>receipt.p===p);
      const [logical,spec,kit]=signature;
      if(lane.signature&&!equal(lane.signature,[logical,spec,kit]))return unavailable('lane-change',position);
      if(lane.positions.length&&(lane.mode!==mode||lane.scope!==scope)){
        lane.breaks.push({position,reason:'mode-change',mode:lane.mode,scope:lane.scope,prior:lane.positions});
        lane.positions=[];
      }
      lane.signature=[logical,spec,kit];
      lane.mode=mode;
      lane.scope=scope;
      lane.positions.push(position);
    }
  }
  return {status:'reviewed',series:lanes.flatMap(group=>[...group.values()].map(({signature,...lane})=>({
    ...lane,count:lane.positions.length,atTarget:lane.positions.length===rounds
  })))};
}
function inspect(input){
  const {projects,rounds,flows,runIds,reports}=input;
  const index=new Map(),targets=new Map(),lanes=flows.map(()=>new Map(projects.map(p=>[p,{count:0}])));
  let checked=0;
  const rows=[];
  const result=(reason,position)=>({
    status:reason?'incomplete':'complete',scope:'daily-reports',rounds,checked,rows,
    ...(reason&&{reason,position}),
    completed:lanes.map(lane=>Object.fromEntries([...lane].map(([p,v])=>[p,v.count]))),
    // The input is not a signed log. These claims require independent evidence.
    externalReview:['inventory','installedBuild','hostAndMode','initialStates','deviceRelease','externalIntervention']
  });
  const invalidIndex=(reason,pos)=>({...result(reason,pos),seriesReview:unavailable(reason,pos)});
  const expected=new Set();
  for(const [i,id] of runIds.entries()){
    if(expected.has(id))return invalidIndex('duplicate-run',i+1);
    expected.add(id);
  }
  for(const value of reports){
    const report=unpack(value),id=report?.run?.runId;
    if(!expected.has(id))return invalidIndex('unlisted-report');
    if(index.has(id))return invalidIndex('duplicate-report',runIds.indexOf(id)+1);
    index.set(id,report);
  }
  let strict;
  const state={previous:time(input.startedAt),targets,lanes};
  for(const [pos,id] of runIds.entries()){
    const report=index.get(id);
    if(!report)return {...(strict??result('missing-report',pos+1)),seriesReview:unavailable('missing-report',pos+1)};
    if(strict)continue;
    const entry=verify(input,report,state);
    if(entry.reason){
      strict=result(entry.reason,pos+1);
      continue;
    }
    const mode=executionMode(input,report,pos);
    if(!mode||state.mode&&state.mode!==mode){
      strict=result(mode?'mode-change':'mode',pos+1);
      continue;
    }
    state.mode=mode;
    const {group,full,receipts}=entry;
    for(const {p,lane,signature,count} of receipts){
      lane.signature=signature;
      rows.push({position:pos+1,flow:group+1,project:p,round:++lane.count,scope:full?'full':'selected',checks:count});
      checked+=count;
    }
  }
  strict??=result(lanes.every(m=>[...m.values()].every(l=>l.count===rounds))?undefined:'missing-rounds');
  return {...strict,seriesReview:seriesReview(input,index)};
}

try{
  const chunks=[];
  let size=0;
  for await(const chunk of process.stdin){
    if((size+=chunk.length)>64*1024*1024)throw Error();
    chunks.push(chunk);
  }
  const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  validate(input);
  let output;
  try{output=inspect(input);}catch{output={status:'incomplete',reason:'malformed-report'};}
  console.log(JSON.stringify(output));
  process.exitCode=output.status==='complete'?0:1;
}catch{
  console.log(JSON.stringify({status:'invalid',reason:'input'}));
  process.exitCode=2;
}
