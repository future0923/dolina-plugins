import {tripProgress,assessTrip,batchSummary,reviewDelivery,deliveryKey,deviceAudit,reserveRound,serviceDigest,tripPreflight,validateTrip,verifyTarget} from './unattended.mjs';
import {opened,policy,kept,archived} from './storage.mjs';
import {preflight as networkPreflight,beginCapture,endCapture,correlate} from './network.mjs';
import {catalogKeyFor,savedCaseSteps,selectCase,usesTestData} from './catalog.mjs';
import {isDeepStrictEqual} from 'node:util';
import {baselines,assessRun,runTitle,workflow,diagnosisReview,pageSignalAdvice} from './workflow.mjs';
import {lstatSync, mkdtempSync, renameSync, symlinkSync, openSync, readSync, fstatSync, closeSync, constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {rememberBuild,toolchain} from './build-history.mjs';
import {mysqlStatus} from './mysql-team.mjs';
import {accountFile,accountFor,accountPool,accountSequence} from './http.mjs';
import {apiContext,accountStamp} from './api-operation.mjs';
import {openTeam} from './team.mjs';
import {mutation, lockLegacy, openLegacy} from './writer.mjs';
import {configNames, targetRef, platformRepository, inspectProject, platformLabels, selectedRepository, resolveSource, testsDirectory} from './source-config.mjs';
import {projectRules, recordRules, ruleChanges} from './rules.mjs';
import {deviceList} from './devices.mjs';
import {stableAndroid} from './android-fleet.mjs';
import {deviceModule} from './agent-device.mjs';
import {startRuntime} from '../templates/project/kit/device.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { EventEmitter } from 'node:events';
import { readFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import {lockDevice,syncSimulators} from './device-lock.mjs';
import {readSuite,suiteDigest,sharedSuiteDigest,materializeSuite,inspectInputs} from './team-files.mjs';
import {readSuiteLease,advanceData} from './resource-lock.mjs';
import {outcome} from './outcomes.mjs';
import {deviceEnv,targetOptions,catalogTargets,bindTargets,clearTargetEnv,preflightTargets,prepareScreen,targetReport,retryScope,recordTarget,caseDevice,safeDeviceLabel} from './run-targets.mjs';
import {probeSnapshot} from './ios-driver.mjs';
import {validateWriteScope,splitWriteScope,createWriteGuard,currentAccountGrant,independentWrites,assignAccounts,reserveApi,readRecoveryProof} from './write-guard.mjs';
import {exploring} from './explore.mjs';
import { location } from './location.mjs';
import { basename, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
const REQUEST_CONFLICT='REQUEST_CONFLICT · 这个 requestId 已用于参数不同、其他会话或其他计划的运行。编号在全部会话中共用，新运行请换一个从未用过的 requestId，例如加上时间或随机后缀。只有重查同一请求才沿用原 ID';

const reporter = fileURLToPath(new URL('./reporter.mjs', import.meta.url));
const apiUnconfirmed='WRITE_RELEASE_UNVERIFIED · 接口工作进程尚未确认释放，请核对原运行和数据状态，勿重放写入';
const terminal = new Set(['passed', 'failed', 'cancelled', 'interrupted', 'error']);
function startReceipt(runId, state, deduplicated, purpose, series, incremental) {
  const nextForResult = terminal.has(state)
    ? {name:'run_report', arguments:{runId}}
    : {name:'run_status', arguments:{runId, waitFor:'completion',...(incremental&&{afterSeq:0})}};
  return {runId, state, deduplicated, purpose, ...(series&&{series}), nextForResult};
}
const format = value => JSON.stringify(value);
const inputHash=value=>createHash('sha256').update(value).digest('hex');
// One working tree per run, shared by its workers. Never link the whole
// node_modules: npm's file:./kit would resolve back to the editable project.
function linkRunDependencies(source,dir){
  const modules=join(dir,'node_modules');
  mkdirSync(join(modules,'@dolina'),{recursive:true,mode:0o700});
  symlinkSync(realpathSync(join(dir,'kit')),join(modules,'@dolina','testlab'),'junction');
  const installed=realpathSync(join(source,'node_modules'));
  for(const entry of readdirSync(installed,{withFileTypes:true})){
    if(entry.name.toLowerCase()==='@dolina'||entry.name.startsWith('.')||
       !(entry.isDirectory()||entry.isSymbolicLink()))continue;
    symlinkSync(realpathSync(join(installed,entry.name)),join(modules,entry.name),'junction');
  }
}
// Invalidate late forks before removing the private tree. An orphan
// Playwright worker can survive both its parent and the MCP service.
function removeRunCopy(output,created=false){
  const dir=join(output,'execution'),ticket=join(dir,'.run-lease.sqlite');
  const stat=lstatSync(ticket,{throwIfNoEntry:false});
  if(!created&&!stat)return;
  if(realpathSync(dir)!==dir)throw Error('运行目录已变化');
  if(stat){
    if(!stat.isFile()||stat.nlink!==1)throw Error('运行锁已变化');
    advanceData(ticket);
  }
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
function managedSuite(suite){
  const pkg=suite.files.find(f=>f.path==='package.json');
  if(!pkg||!suite.files.some(f=>f.path==='kit/index.ts'))return false;
  const {dependencies,devDependencies}=JSON.parse(pkg.content.replace(/^\uFEFF/,''));
  return (devDependencies?.['@dolina/testlab']??dependencies?.['@dolina/testlab'])==='file:./kit';
}
function suiteInputs(suite){
  return {digest:suiteDigest(suite),shared:sharedSuiteDigest(suite),
    files:new Map(suite.files.map(({path,content})=>[inputHash(path),inputHash(content)]))};
}

// Check only the snapshot the runner actually leased. An edited kit may
// support the same API, but must not be advertised as the bundled one.
function entryKit(inputs){
  if(!inputs)return 'unknown';
  try{
    for(const name of ['index.ts','device.mjs','device.d.mts']){
      const digest=inputs.files.get(inputHash('kit/'+name));
      if(!digest)return 'incomplete';
      if(digest!==inputHash(readFileSync(new URL('../templates/project/kit/'+name,import.meta.url))))
        return 'review';
    }
    return 'template';
  }catch{return 'unknown';}
}

function attemptCode(loaded,inputs){
  if(!loaded)return {state:'unknown'};
  const {modules,kit,spec,overflow,incomplete,indexChanged}=loaded;
  const entries=Object.entries(modules);
  const changed=entries.filter(([id,digest])=>!digest||inputs?.files.has(id)&&inputs.files.get(id)!==digest).map(([id])=>id);
  const unknown=!inputs||!kit||!spec||overflow||incomplete||entries.some(([id])=>!inputs.files.has(id));
  return {state:changed.length||indexChanged?'changed':unknown?'unknown':'matched',spec,kit,modules,closed:loaded.closed,
    workerDigest:inputHash(format(entries.sort(([a],[b])=>a<b?-1:a>b?1:0))),
    ...(changed.length&&{changed}),...(overflow&&{overflow}),...(incomplete&&{incomplete}),...(indexChanged&&{indexChanged})};
}
// A custom project may omit workers or enable fullyParallel. Apply the cap
// in Playwright itself, without modifying the user's config or test directory.
function cappedConfig(cwd,config,output,selectedProjects,split) {
  mkdirSync(output,{recursive:true,mode:0o700});
  const file=join(output,'mobile.config.mjs');
  writeFileSync(file,`
    import exported from ${JSON.stringify(pathToFileURL(join(cwd,config)).href)};
    import {resolve} from 'node:path';
    const root=${JSON.stringify(cwd)};
    const base=exported.default??exported;
    if(${split} && (base.globalSetup || base.globalTeardown || base.webServer))
      throw Error('检测到共享的项目初始化或清理，请传 independentDevices:false');
    const paths=entry=>Object.fromEntries(['testDir','snapshotDir','tsconfig']
      .filter(key=>entry[key]).map(key=>[key,resolve(root,entry[key])]));
    const projects=base.projects.map(project=>({...project,...paths(project),workers:1}));
    for(const name of ${JSON.stringify(selectedProjects)}) {
      const selected=projects.filter(p=>p.name===name);
      if(selected.length!==1||selected[0].dependencies?.length||selected[0].teardown)
        throw Error('并行需要独立的项目，存在依赖时请传 independentDevices:false');
    }
    export default {...base,testDir:root,...paths(base),projects};
  `,{flag:'wx',mode:0o600});
  return file;
}

function signalGroup(pid, signal) {
  if(process.platform==='win32'){
    spawnSync('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:5000});
    return;
  }
  try { process.kill(-pid,signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function planCells({plannedSteps:count,plannedStepTitles:titles}) {
  if(!Number.isSafeInteger(count)||count<1||count>10000)return;
  if(titles!==undefined && (!Array.isArray(titles)||titles.length!==count||
    titles.some(t=>typeof t!=='string'||!t.trim()||t.length>180)||new Set(titles).size!==count))return;
  return Array.from({length:count},(_,i)=>({title:titles?.[i]??'',state:'pending'}));
}

// One wrapper can contain many required assertions. Keep the finer-grained
// saved checklist across discovery, case start and retries. Ties retain the
// author's step plan. Only actual check evidence can settle a checklist cell.
function displayPlan(saved,declared) {
  if(!declared)return saved;
  if(saved?.stepPlanKind==='checks'&&saved.plannedSteps>declared.plannedSteps&&planCells(saved))
    return saved;
  return declared;
}

// Freeze queue-time display data in the run itself. Never consult today's
// catalog to fill in the blanks of an old run. A project's checks are not
// individual case plans unless Playwright discovers exactly one case.
function projectPlans(plans,event) {
  if(event.kind==='run.stepPlans') {
    for(const project of event.projects) {
      const specific=Object.hasOwn(event.requiredChecksByProject??{},project)?event.requiredChecksByProject[project]:[];
      const checks=[...new Set([...event.requiredChecks,...specific])];
      const titles=checks.length?checks:event.titles;
      if(titles?.length)plans.set(project,{plannedSteps:titles.length,plannedStepTitles:titles,
        ...(checks.length&&{stepPlanKind:'checks'})});
    }
  } else if(event.kind==='run.begin') {
    // Parallel workers publish cumulative counts, but only their own plans.
    const projects=event.unitProject?[event.unitProject]:new Set([...plans.keys(),...Object.keys(event.plannedByProject??{})]);
    for(const project of projects) {
      const count=event.plannedByProject?.[project];
      if(count!==1)plans.delete(project);
      else if(Object.hasOwn(event.singlePlans??{},project))plans.set(project,displayPlan(plans.get(project),event.singlePlans[project]));
      else if(plans.get(project)?.stepPlanKind!=='checks')plans.delete(project);
    }
  }
}

function pendingPlans(plans,cases) {
  if(!plans.size)return;
  const started=new Set([...cases.values()].map(c=>c.project));
  const pending=[...plans].filter(([project])=>!started.has(project));
  if(!pending.length)return;
  return {stepPlansByProject:Object.fromEntries(pending.map(([key,plan])=>[key,planCells(plan)])),
    stepPlanKindsByProject:Object.fromEntries(pending.filter(([,p])=>p.stepPlanKind).map(([key,p])=>[key,p.stepPlanKind]))};
}

// Observations are separate from formal coverage. The reporter streams the
// attachment on step.end and repeats it when the case ends. Keep only the
// verdict for each declared label, never the underlying values or screenshots.
function observedChecks(params) {
  const projects=new Map();
  for(const project of params.projects??[]){
    const labels=new Set([...(params.requiredChecks??[]),...(params.requiredChecksByProject?.[project]??[])]);
    if(labels.size)projects.set(project,labels);
  }
  if(!projects.size)return;
  const attempts=new Map();
  const severity=['matched','incomplete','mismatched'];
  function record(entry,data){
    if(!projects.get(entry.project)?.has(data?.label))return;
    const result=!Object.hasOwn(data,'expected')||!Object.hasOwn(data,'actual')?1:
      isDeepStrictEqual(data.actual,data.expected)?0:2;
    entry.verdicts.set(data.label,Math.max(result,entry.verdicts.get(data.label)??0));
  }
  return {
    accept(e){
      if(!e.caseId)return;
      const attempt=e.attempt??0;
      const entry=attempts.get(e.caseId);
      if(e.kind==='case.begin'){
        if(entry && entry.attempt>=attempt)return;
        attempts.set(e.caseId,{attempt,project:e.project,verdicts:new Map()});
        return;
      }
      if(!entry||entry.ended||entry.attempt!==attempt)return;
      if(e.kind==='case.end')entry.ended=true;
      if(e.kind==='check')record(entry,e.data);
      if(e.kind==='step.end'&&!e.skipped)for(const item of e.evidence??[])
        if(item?.kind==='check')record(entry,item.data);
    },
    summary(){
      const states=new Map([...projects.keys()].map(project=>[project,new Map()]));
      for(const {project,verdicts} of attempts.values()){
        const group=states.get(project);
        for(const [label,result] of verdicts)group.set(label,Math.max(group.get(label)??0,result));
      }
      const byProject={};
      for(const [project,values] of states){
        const required=projects.get(project).size;
        const counts={required,matched:0,mismatched:0,incomplete:0,unobserved:required-values.size};
        for(const result of values.values())counts[severity[result]]++;
        byProject[project]=counts;
      }
      return {byProject};
    }
  };
}

// A plan is per case attempt. Project the exact same event stream for the
// live card and stored report. Keep operation and screenshot ownership intact.
function beginStepPlan(item, event, plans, counts) {
  delete item.stepPlan;
  delete item.plannedSteps;
  delete item.stepPlanKind;
  const {attempt=0,project}=event;
  const fallback=counts[project]===1&&plans.get(project);
  const plan=displayPlan(fallback,event.plannedSteps!==undefined?event:undefined);
  const cells=plan&&planCells(plan);
  if(!cells)return;
  item.plannedSteps=cells.length;
  item.stepPlan=cells;
  const named=plan.plannedStepTitles&&new Map(cells.map(cell=>[cell.title,cell]));
  if(plan.stepPlanKind==='checks'&&named) {
    item.stepPlanKind='checks';
    // lab.check attaches evidence to the assertion before expect can throw.
    // Its final case-level copy has no step ID. A matching title alone (or
    // an unrelated setup failure) must never turn a check green or red.
    const apply=(data,stepId)=>{
      const cell=named.get(data?.label);
      if(!cell||cell.state==='failed')return;
      const valid=Object.hasOwn(data,'expected')&&Object.hasOwn(data,'actual')&&isDeepStrictEqual(data.actual,data.expected);
      cell.state=valid?'passed':'failed';
      if(stepId!=null)cell.stepId=stepId;
    };
    return e=>{
      if((e.attempt??0)!==attempt)return;
      if(e.kind==='check')apply(e.data);
      if(e.kind==='step.end')for(const record of e.evidence??[])
        if(record.kind==='check')apply(record.data,e.evidenceStepId??e.stepId);
    };
  }
  const running=new Map();
  let next=0;
  return event=>{
    if((event.attempt??0)!==attempt || !item.stepPlan)return;
    const {kind,stepId}=event;
    if(kind==='step.begin'){
      if(event.parentId!=null || !(event.semantic ? event.semantic==='business' : event.category==='test.step'))return;
      // A named phase may be skipped or repeated without moving any other
      // light. Unlisted setup, cleanup and nested assertions stay in the log.
      const cell=named ? named.get(event.title) : cells[next++];
      if(!cell){
        // A numeric declaration that has overrun no longer has a reliable total.
        if(!named){delete item.plannedSteps;delete item.stepPlan;}
        return;
      }
      Object.assign(cell,{title:event.title,stepId,state:'running'});
      running.set(stepId,cell);
    }else if(kind==='step.end'){
      const cell=running.get(stepId);
      if(cell && cell.stepId===stepId)cell.state=event.skipped?'skipped':event.error?'failed':'passed';
      running.delete(stepId);
    }else if(kind==='case.end'){
      for(const cell of running.values())if(cell.state==='running')
        cell.state=['failed','timedOut'].includes(event.result)?'failed':'skipped';
      running.clear();
    }
  };
}

// Keep the live projection small. A report contains the complete trace and evidence;
// keep one status per step independently of the bounded title and image buffers.
function projectLiveCase(snapshot, event) {
  const {kind, caseId, attempt=0, stepId} = event;
  if (kind === 'case.begin') {
    const {title, project, file='', line=0} = event;
    const item={caseId,title,project,...caseDevice(event,snapshot.targets),file,line,attempts:[],stepStates:[]};
    snapshot.cases.set(caseId,item);
    snapshot.active.set(caseId, {attempt, atMs:event.atMs, steps:new Map(), attachments:new Map(),
      plan:snapshot.history?undefined:beginStepPlan(item,event,snapshot.plans,snapshot.plannedByProject)});
    return;
  }
  const active = snapshot.active.get(caseId);
  if (!active || active.attempt !== attempt) return;
  const item = snapshot.cases.get(caseId);
  active.plan?.(event);
  if (kind === 'case.end') {
    item.result = ({unexpected:'failed',expected:'passed'})[event.outcome] ?? event.outcome;
    item.attempts = [];
    snapshot.active.delete(caseId);
    return;
  }
  if(kind==='artifact'&&['image/jpeg','image/png'].includes(event.contentType)){
    // Some reporters attach after step.end. Resolve the exact owner within
    // this attempt. A case attachment never belongs to the latest step.
    const owner=active.steps.get(stepId);
    const index=stepId&&!owner ? item.trace?.findIndex(s=>s.stepId===stepId) : -1;
    const stepNumber=owner ? owner.stepIndex+1 : index>=0 ? item.stepCount-item.trace.length+index+1 : undefined;
    const frames=item.frames??=[];
    item.frameCount=(item.frameCount??0)+1;
    frames.push({stepId,stepNumber,id:event.artifactId,name:event.name,contentType:event.contentType,bytes:event.bytes,purged:false,
      title:owner?.title??(index>=0?item.trace[index].title:item.title)});
    if(frames.length>100)frames.shift();
    return;
  }
  if (kind === 'step.begin') {
    const {category,semantic,title} = event;
    if (!(semantic ? ['business','assertion'].includes(semantic) : category==='test.step')) {
      if(category==='test.attach')active.attachments.set(stepId,event.atMs);
      return;
    }
    const stepIndex=item.stepStates.push('running')-1;
    item.stepCount=item.stepStates.length;
    item.lastStep=title;
    const trace=item.trace??=[];
    trace.push({stepId,title,semantic,category,atMs:event.atMs});
    if(trace.length>128)trace.shift();
    active.steps.set(stepId, {stepId,title,category,semantic,stepIndex,atMs:event.atMs});
  } else if (kind === 'step.end') {
    // Standalone evidence is its own report row. Evidence already linked to
    // a parent belongs to that step and must not shift the following indices.
    const state=event.skipped?'skipped':event.error?'failed':'passed';
    const atMs=active.attachments.get(stepId);
    if(active.attachments.delete(stepId) && event.evidenceStepId==null && event.evidence?.length){
      item.stepCount=item.stepStates.push(state);
      const trace=item.trace??=[];
      const label=event.evidence[0]?.data?.label;
      trace.push({stepId,atMs,title:typeof label==='string'?label:'test.attach',category:'test.attach'});
      if(trace.length>128)trace.shift();
    }
    const ended=active.steps.get(stepId);
    if(ended){
      item.stepStates[ended.stepIndex]=state;
      if(snapshot.history && state==='failed' && (!item.failure || item.failure.step>ended.stepIndex+1)){
        item.failure={step:ended.stepIndex+1,title:ended.title};
      }
    }
    const completed=item.trace?.find(s=>s.stepId===stepId);
    if(completed)Object.assign(completed,{durationMs:event.durationMs,skipped:event.skipped,...(event.error&&{error:'失败'})});
    const step = active.steps.get(event.evidenceStepId);
    const rule = step && Array.isArray(event.evidence)
      && event.evidence.find(record=>record?.kind==='check' && typeof record.data?.rule==='string')?.data.rule;
    if (rule) step.evidence=[{kind:'check',data:{rule}}];
    if (!active.steps.delete(stepId) && !rule) return;
  } else return;
  const current = [...active.steps.values()].at(-1);
  item.attempts = current ? [{atMs:active.atMs,steps:[current],checks:[],observations:[]}] : [];
}

// Only the open history sheet asks for these rows. Do not materialize sibling
// reports, images, observations or request bodies on the conversation path.
function historyLanes(db,runId) {
  const snapshot={history:true,cases:new Map(),active:new Map()};
  const events=db.prepare(`SELECT body FROM events WHERE run=? AND
    json_extract(body,'$.kind') IN ('case.begin','step.begin','step.end','case.end') ORDER BY seq`);
  for(const {body} of events.iterate(runId))projectLiveCase(snapshot,JSON.parse(body));
  const lanes=new Map();
  for(const item of snapshot.cases.values()){
    const {project,result,stepStates}=item;
    if(!project)continue;
    const lane=lanes.get(project)??{project,steps:0,state:'passed'};
    lane.steps+=stepStates.length;
    if(result==='failed'){
      lane.state='failed';
      if(item.failure&&!lane.failure)lane.failure=item.failure;
    }else if(lane.state!=='failed' && !['passed','flaky'].includes(result)){
      lane.state=result??'not_run';
    }
    lanes.set(project,lane);
  }
  return [...lanes.values()];
}

// The runner's disposable input directory is private to one attempt. Never
// copy arbitrary working files from a pinned suite or report identity data.
function readIdentity(dir,platform) {
  let fd;
  try {
    if(!lstatSync(dir).isDirectory()||lstatSync(join(dir,'identity-'+platform+'.invalid'),{throwIfNoEntry:false}))return;
    const path=join(dir,'identity-'+platform+'.tag');
    const entry=lstatSync(path);
    if(!entry.isFile()||entry.nlink!==1||entry.size!==16)return;
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const actual=fstatSync(fd);
    if(!actual.isFile()||actual.nlink!==1||actual.dev!==entry.dev||actual.ino!==entry.ino||
        actual.size!==16||(process.platform!=='win32'&&(actual.mode&0o077)))return;
    const bytes=Buffer.alloc(17);
    if(readSync(fd,bytes,0,17,0)!==16)return;
    const tag=bytes.subarray(0,16).toString('latin1');
    if(/^[a-f0-9]{16}$/.test(tag))return tag;
  } catch { /* Missing, incomplete or unsafe output cannot bind a follow-up. */ }
  finally {if(fd!==undefined)closeSync(fd);}
}
const identityError=()=>Error('IDENTITY_UNAVAILABLE · 请在本地原会话以相同的设备、应用和环境重新做单端只读身份预检');
const identityTarget=(platform,environment,options)=>format([
  platform,environment,options[platform+'Device'],options.appIds?.[platform]??options.appId
]);

// Playwright grep is a regular expression over the full title. A different
// spelling (including no filter at all) does not prove a different case.
// Only disjoint file paths or distinct literal final tags can rule out overlap.
function overlapsWriteSelection(previous,file,grep) {
  if(file&&previous.file&&file!==previous.file&&
     !file.endsWith('/'+previous.file)&&!previous.file.endsWith('/'+file))return false;
  const finalTag=pattern=>/^@([\w-]+)\$$/.exec(pattern)?.[1];
  const a=finalTag(previous.grep),b=finalTag(grep);
  return !a||!b||a===b;
}

// An ordinary series is a ceiling on *attempts*, never a grant or a pass
// counter. Persist the plan from the first launch, before any worker starts.
function dailyPlan(input,scope){
  if(input===undefined)return;
  const {limit,previousRunId,allowRepair=false}=input??{};
  if(!scope||!Number.isInteger(limit)||limit<2||limit>100||
     typeof allowRepair!=='boolean'||Object.keys(input).some(k=>!['limit','previousRunId','allowRepair'].includes(k))||
     previousRunId!==undefined&&(typeof previousRunId!=='string'||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previousRunId)))
    throw Error('WRITE_SERIES_SCOPE · 仅限已授权多次的本地单端日常正式用例，首轮前登记总尝试次数，后续引用上一次正式编号');
  return {limit,...(previousRunId&&{previousRunId}),...(allowRepair&&{allowRepair}),scope};
}

// An explicitly repairable plan binds the project and its declarations,
// configuration and data. Only test source can vary after a verified failure.
// Each launch still requires the exact current catalog key and pinned copy.
function repairScope(root,suite,entry){
  if(!managedSuite(suite)||!suite.flows.some(flow=>flow.id===entry.id))
    throw Error('WRITE_SERIES_SCOPE · 修复复验需要可固定代码的本地命名用例');
  const fixed=suite.files.filter(({path})=>!(/^(?:tests?|kit|helpers|pages|flows|support)\/.*\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)||
    /^[^/]+\.(?:spec|test)\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)));
  return inputHash(format(['daily-repair',realpathSync(root),fixed]));
}

function dailySettled(service,id,query,source,state){
  const proof=readRecoveryProof(service,id,query,source);
  return proof.state==='verified'||state==='failed'&&proof.state==='not-started';
}

// All catalog keys include the whole suite. A passing selection may follow
// a repair only when another predeclared selection on this same write turn
// proves the exact old -> new transition. Never transfer its grant or budget.
function verifiedPeerRepair(service,rows,source,query,previous,catalogId,catalogKey){
  const groups=new Map();
  let own;
  for(const row of rows){
    const params=JSON.parse(row.params);
    if(row.id===previous)own=params;
    if(!params.catalogId||params.catalogId===catalogId)continue;
    const chain=groups.get(params.catalogId)??[];
    chain.push({row,params});
    groups.set(params.catalogId,chain);
  }
  const pinned=(id,flow)=>{
    const report=readReport(service.db,service.dir,id);
    const {run,acceptance}=report;
    if(!run.codePinned||!run.inputDigest||!run.codeSummary?.matched||
       run.codeSummary.changed||run.codeSummary.unknown||
       catalogKeyFor(service.tests,run.inputDigest,flow.catalogId)!==flow.catalogKey||
       (run.state==='passed'&&!(acceptance.fullRegression||acceptance.selectedRegression)))return;
    return catalogKeyFor(service.tests,run.inputDigest,catalogId);
  };
  if(!groups.size||pinned(previous,own)!==own.catalogKey)return false;
  for(const chain of groups.values()){
    const plan=chain.at(-1).params.dailySeries;
    if(!plan?.allowRepair||chain.at(-1).row.state!=='passed')continue;
    // Follow the uninterrupted suffix back to the original failed suite.
    // A revision can pass before it fails. At each boundary the last
    // attempt on the older revision must justify the change. Check all
    // intervening attempts, including earlier passes on that revision.
    const visited=new Set();
    let current;
    for(let i=chain.length-1;i>=0;i--){
      const {row,params}=chain[i],daily=params.dailySeries;
      if(!row.ended||!daily?.allowRepair||daily.scope!==plan.scope||daily.limit!==plan.limit||
         daily.previousRunId!==chain[i-1]?.row.id||params.assistance!==own.assistance||
         params.skipCapture!==own.skipCapture||params.explicitIsolation!==own.explicitIsolation||
         archived(service.db,row.id))break;
      if(row.state!=='passed'&&row.state!=='failed')break;
      const revision=pinned(row.id,params);
      if(!revision||!dailySettled(service,row.id,query,source,row.state))break;
      if(revision===current)continue;
      if(visited.has(revision))break;
      if(current===undefined){
        if(revision!==catalogKey)break;
      }else{
        if(row.state!=='failed')break;
        if(revision===own.catalogKey)return true;
      }
      current=revision;
      visited.add(revision);
    }
  }
  return false;
}

// Called under the same BEGIN IMMEDIATE as insertion. A stopped, failed or
// queued request consumes one position. Only a deduplicated request is free.
function checkDailyChain(service,source,platform,key,file,grep,plan,grant,catalogKey,catalogId){
  const rows=service.db.prepare(`SELECT r.id,r.params,r.ended,r.state FROM runs r JOIN run_origins o ON r.id=o.run
    WHERE o.conversation=? AND json_extract(r.params,?)=?
      AND (? OR json_type(r.params,'$.dailySeries') IS NOT NULL) ORDER BY r.rowid`)
    .all(source,'$.writeTurns.'+platform,key,plan?1:0);
  let previous,lastKey,lastState,count=0;
  const versions=new Set();
  for(const row of rows){
    const params=JSON.parse(row.params);
    if(!(catalogId&&params.catalogId===catalogId)&&!overlapsWriteSelection(params,file,grep))continue;
    const old=params.dailySeries;
    if(!plan||!old||old.limit!==plan.limit||old.scope!==plan.scope||old.allowRepair!==plan.allowRepair||
       old.previousRunId!==previous||archived(service.db,row.id))
      throw Error('WRITE_SERIES_CONFLICT · 已登记的尝试范围不匹配。保留修复和原失败，不得为续跑回退代码或补登记');
    if(!row.ended||!['passed','failed','error'].includes(row.state))
      throw Error('WRITE_SERIES_STOPPED · 请核对原运行 '+row.id+'，未结束或已取消时不得续跑');
    previous=row.id;
    lastKey=params.catalogKey;
    lastState=row.state;
    versions.add(lastKey);
    count++;
  }
  if(!plan)return;
  if(count>=plan.limit)throw Error('WRITE_SERIES_LIMIT · 本轮已用完登记次数，失败也计入尝试');
  if(previous!==plan.previousRunId)throw Error('WRITE_SERIES_ORDER · 续跑必须引用同一范围最近一次正式编号');
  if(!previous)return;
  const query={platform,accountTag:grant.accountTags[platform],dataTag:grant.dataTags[platform]};
  if(plan.allowRepair&&lastKey!==catalogKey&&
     (versions.has(catalogKey)||lastState==='passed'&&
      !verifiedPeerRepair(service,rows,source,query,previous,catalogId,catalogKey)))
    throw Error('WRITE_SERIES_REVISION · 仅允许失败后复验新修订。其他用例须已在本轮核实同一修复和恢复，不得回退旧版本');
  // Check the device/account ledger, never a worker-supplied event. Each link
  // was admitted only after its predecessor was independently verified.
  if(!dailySettled(service,previous,query,source,lastState))throw Error('WRITE_SERIES_RECOVERY · 原运行 '+previous+' 未核实恢复，先按原编号核对');
}

export class Runs {
  #identities=new Map();

  #identity(id,source) {
    const item=this.#identities.get(id);
    if(!item||typeof source!=='string'||!source||source!==item.source||this.team)return;
    if(Date.now()>=item.expires||archived(this.db,id)){
      this.#identities.delete(id);
      return;
    }
    if(this.db.prepare("SELECT conversation FROM run_origins JOIN runs ON run=id WHERE id=? AND state='passed'").get(id)?.conversation===source)return item;
  }

  hasTestIdentity(id,source) {
    const item=this.#identity(id,source);
    return !!item&&!item.used;
  }

  #matchOriginal(runId,source,platform,item,direct=false) {
    const mismatch=()=>direct?Error('WRITE_RECOVERY_MISMATCH · 请核对原工程、会话、设备、环境和应用，保留原运行的待恢复记录'):identityError();
    if(typeof runId!=='string'||!item||item.platform!==platform)throw mismatch();
    const row=this.db.prepare('SELECT params,request,conversation FROM runs LEFT JOIN run_origins ON id=run WHERE id=?').get(runId);
    if(!row||archived(this.db,runId))throw mismatch();
    const params=JSON.parse(row.params);
    // A desktop launch may have no conversation. Only accept that exception
    // for the host's one-use current-account binding, never an orphaned chat.
    const desktop=!row.conversation&&params.catalogKey&&params.writeBinding===createHash('sha256')
      .update(format([row.request,params.catalogKey,'current-account'])).digest('hex');
    if((row.conversation!==source&&!desktop)||params.team?.scope!==this.team?.scope||
       !params.writeBinding||!params.projects.includes(platform)||
       identityTarget(platform,params.environment,params)!==item.target)throw mismatch();
  }

  identityProof(runId,query,source) {
    const {identityRunId,platform,...other}=query;
    if(Object.hasOwn(other,'accountTag'))throw identityError();
    const item=this.#identity(identityRunId,source);
    this.#matchOriginal(runId,source,platform,item);
    return readRecoveryProof(this,runId,{...other,platform,accountTag:item.tag},source);
  }

  runTargets(projects,planId,iosDevice,androidDevice,ignoreEnvironment=false) {
    // Scheduled runs use only the explicit targets covered by the approved plan digest.
    const targets = {};
    const deviceIds = [];
    const pending = [];
    for (const [platform, key] of deviceEnv) {
      if (!projects.includes(platform)) continue;
      const explicit=platform==='ios'?iosDevice:androidDevice;
      if(platform==='android'&&explicit) {
        const row=this.db.prepare("SELECT json_extract(model,'$.kind') kind FROM devices WHERE key=?").get('android:'+explicit);
        if(row?.kind==='emulator') {
          pending.push({platform,key,kind:'emulator',registered:new Set(['android:'+explicit])});
          continue;
        }
      }
      const serial=explicit??(ignoreEnvironment?undefined:process.env[key]);
      if (serial) {
        targets[key] = serial;
        deviceIds.push(`${platform}:${serial}`);
      } else if (!planId) {
        const kind = platform === 'ios' ? 'simulator' : 'emulator';
        const rows = this.db.prepare("SELECT key FROM devices WHERE json_extract(model,'$.kind')=? AND json_extract(model,'$.platform')=? AND coalesce(json_extract(model,'$.automatic'),0)=0").all(kind,platform);
        if (rows.length) pending.push({platform,key,kind,registered:new Set(rows.map(r=>r.key))});
      }
    }
    return {targets,deviceIds,pending};
  }

  async onlineSimulators(simulatorPlatforms) {
    const {devices} = await deviceList({simulatorPlatforms});
    const issues=[];
    const live=await stableAndroid(devices.filter(d => d.state === 'Booted' || d.state === 'device'),issues);
    if(issues.length&&!live.some(d=>d.platform==='android'))
      throw Error('DEVICE_CHECK_FAILED · '+issues[0].message);
    return live;
  }

  active = new Map();
  waiting = new Map();
  capacity = Math.max(1, Math.floor(availableParallelism() / 2));
  queueTimer = null;
  latestFailure = null;
  progressCache = new Map();
  changes = new EventEmitter();

  constructor(project, data, owner) {
    const paths = location(project, data);
    this.paths = paths;
    this.project = paths.project;
    this.dir = paths.dir;
    this.team = openTeam(paths);
    mkdirSync(this.dir, { mode: 0o700, recursive: true });
    this.db = owner ?? openLegacy(this.dir,this.project);
    if (!owner) this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, params TEXT NOT NULL,
        state TEXT NOT NULL, owner INTEGER NOT NULL, started TEXT NOT NULL, ended TEXT
      );
      CREATE TABLE IF NOT EXISTS rule_snapshots(run TEXT, rule TEXT, digest TEXT NOT NULL, source TEXT NOT NULL, changed TEXT, PRIMARY KEY(run,rule));
      CREATE INDEX IF NOT EXISTS rule_snapshot_rule ON rule_snapshots(rule);
      CREATE TABLE IF NOT EXISTS source_binding(id INTEGER PRIMARY KEY CHECK(id=1), repository TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS platform_targets(platform TEXT PRIMARY KEY, repository TEXT NOT NULL, branch TEXT NOT NULL, ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS platform_sources(platform TEXT PRIMARY KEY, directory TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_info(id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, name TEXT NOT NULL, dirs TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_summary(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_options(name TEXT PRIMARY KEY, value INTEGER);
      CREATE TABLE IF NOT EXISTS plan_origins(run TEXT PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_origins(run TEXT PRIMARY KEY, conversation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS diagnoses(id TEXT PRIMARY KEY, run TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS diagnoses_run ON diagnoses(run);
      CREATE TABLE IF NOT EXISTS explorations(id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (key TEXT PRIMARY KEY, model TEXT NOT NULL, managed INTEGER NOT NULL, preview TEXT, captured INTEGER, build TEXT);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, run TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifact_expiry ON artifacts(expires) WHERE bytes IS NOT NULL;
      CREATE TABLE IF NOT EXISTS events (
        run TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(run,seq)
      );`);
    opened(this);
    for (const row of this.db.prepare('SELECT id,owner FROM runs WHERE ended IS NULL').all()) {
      if (!alive(row.owner)) this.finish(row.id, 'interrupted');
    }
    const root=realpathSync(this.dir);
    for(const {id} of this.db.prepare("SELECT id FROM runs WHERE state IN ('interrupted','cancelled','error')").iterate()){
      if(!/^[a-f0-9-]{36}$/.test(id))continue;
      try{removeRunCopy(join(root,id));}catch{/* Still in use or changed. Retry at the next startup. */}
    }
  }

  sourceDirectory() {
    return this.db.prepare('SELECT repository FROM source_binding WHERE id=1').get()?.repository;
  }

  get tests() {
    return this.team?.directory ?? testsDirectory(this.project);
  }

  get localTests() {
    return testsDirectory(this.project);
  }

  teamStatus() {
    return mysqlStatus(this);
  }

  targets() {
    const rows = this.db.prepare('SELECT platform,repository,branch,ref FROM platform_targets').all();
    return Object.fromEntries(rows.map(({platform,...target}) => [platform,target]));
  }

  setTarget({platform,branch},project) {
    if (!Object.hasOwn(platformLabels,platform)) throw Error('请选择 iOS 或 Android');
    if (branch === 'HEAD') {
      mutation(this.db,'resetTarget').run(platform);
    } else {
      const info = this.inspect(true,project);
      const repository = platformRepository(info,platform);
      if (!repository) throw Error('未找到该平台的 Git 工程');
      const ref = targetRef(repository,branch);
      mutation(this.db,'setTarget').run(platform,repository,branch,ref);
    }
    return this.inspect(true,project);
  }

  picks() {
    return Object.fromEntries(this.db.prepare('SELECT platform, directory FROM platform_sources').all()
      .map(row => [row.platform, row.directory]));
  }

  // The conversation project the host sent, or the directories remembered from the last inspection.
  projectContext(project) {
    let root = null;
    try { root = project && realpathSync(project.root); } catch {}
    if (root === this.project && Array.isArray(project.dirs) && project.dirs.every(dir => typeof dir === 'string')) {
      const name = typeof project.name === 'string' && project.name ? project.name : basename(root);
      return {root, name, dirs: project.dirs.filter(dir => existsSync(dir))};
    }
    const saved = this.db.prepare('SELECT name, dirs FROM project_info WHERE id=1').get();
    return {root: this.project, name: saved?.name ?? basename(this.project), dirs: saved ? JSON.parse(saved.dirs) : [this.project]};
  }

  // Returns the refreshed project card plus a one-line notice the host shows after the click.
  bindSource({directory, platform}, project) {
    const context = this.projectContext(project);
    let notice;
    if (platform) {
      const found = inspectProject(context, this.sourceDirectory(), {});
      if (!found.directories.some(entry => entry.directory === directory && entry.found[platform])) throw Error('所选目录里没有这个平台的工程');
      mutation(this.db, 'platformSource').run(platform, directory);
      notice = `已记住：${context.name} 的 ${platformLabels[platform]} 从 ${basename(directory)} 构建`;
    } else {
      const repository = selectedRepository(directory);
      mutation(this.db, 'source').run(repository);
      notice = `已记住 ${context.name} 的业务源码：${basename(repository)}`;
    }
    return {...this.inspect(true, project), notice};
  }

  inspect(includeSources = true, project) {
    const tests = this.tests;
    const config = configNames.find(name => existsSync(join(tests, name)));
    const runner = existsSync(join(tests, 'node_modules', '@playwright', 'test', 'cli.js'));
    const setup = {config: config ?? null, runner, state: config && runner ? 'ready' : 'SETUP_REQUIRED'};
    if (!includeSources) return {project: this.project, tests, ...setup};
    const context = this.projectContext(project);
    const inspected = inspectProject(context, this.sourceDirectory(), this.picks(), this.tests, this.targets());
    mutation(this.db, 'project').run(context.root, context.name, JSON.stringify(context.dirs));
    mutation(this.db, 'summary').run(JSON.stringify(inspected.summary));
    return {project: this.project, ...inspected, ...setup, ...(this.team && {team:this.team.status()})};
  }

  // Every project data folder under the shared data root that has been inspected and not forgotten.
  projectDatabases(visit, {includeUnlisted = false, noWait = false} = {}) {
    const root = dirname(this.dir);
    for (const entry of readdirSync(root, {withFileTypes: true})) {
      const file = join(root, entry.name, 'runs.sqlite');
      if (!entry.isDirectory() || !existsSync(file)) continue;
      const db = file === join(this.dir, 'runs.sqlite') ? this.db : new DatabaseSync(file,{readOnly:true});
      try {
        if (db !== this.db) db.exec(noWait?'PRAGMA busy_timeout=0':'PRAGMA busy_timeout=5000');
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_info'").get()) continue;
        const info = db.prepare("SELECT root, name, dirs FROM project_info WHERE id=1").get();
        if (info) visit(db, {...info, dirs: JSON.parse(info.dirs)},file);
        else if (includeUnlisted) visit(db, null, file);
      } finally {
        if (db !== this.db) db.close();
      }
    }
  }

  remembered() {
    const projects = [];
    this.projectDatabases((db, info) => {
      if (!existsSync(info.root)) return;
      // Do not spawn git processes for every inactive project when opening a dashboard.
      const saved = db !== this.db && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_summary'").get()
        ? db.prepare('SELECT body FROM project_summary WHERE id=1').get() : null;
      let summary;
      const targets = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='platform_targets'").get()
        ? Object.fromEntries(db.prepare('SELECT platform, repository, branch, ref FROM platform_targets').all()
          .map(({platform, ...target}) => [platform, target]))
        : {};
      if (saved && !Object.keys(targets).length) summary = JSON.parse(saved.body);
      else {
        const binding = db.prepare('SELECT repository FROM source_binding WHERE id=1').get()?.repository;
        const picks = Object.fromEntries(db.prepare('SELECT platform, directory FROM platform_sources').all().map(row => [row.platform, row.directory]));
        try { summary = inspectProject(info, binding, picks, undefined, targets).summary; }
        catch { summary = {kind:'待检查', brief:'待检查', tests:'待检查', source:'暂时无法读取源码信息'}; }
      }
      const runs = db.prepare('SELECT count(*) AS count FROM runs').get().count;
      projects.push({root: info.root, name: info.name, runs, ...summary,
        tag: summary.kind,
        detail: `测试 ${summary.tests} · ${summary.source}`,
        forget: `Test Lab 不再沿用 ${info.name} 的源码目录和测试位置。运行记录保留，下次在 ${info.name} 的对话里用 Test Lab 时重新识别。`});
    });
    return {projects: projects.sort((a, b) => a.name.localeCompare(b.name)), note: '在哪个项目里发起对话，就测哪个项目'};
  }

  forget(root) {
    if (typeof root !== 'string') throw Error('缺少项目目录');
    let found = false;
    this.projectDatabases((reader, info, file) => {
      if (info.root !== root) return;
      const guard = reader === this.db ? null : lockLegacy(dirname(file),root);
      let db;
      try {
        db = guard ? openLegacy(dirname(file),root) : this.db;
        db.exec('BEGIN IMMEDIATE');
        if (db.prepare('SELECT root FROM project_info WHERE id=1').get()?.root!==root) throw Error('项目已变化');
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_summary'").get()) mutation(db,'forgetSummary').run();
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='platform_targets'").get()) mutation(db,'forgetTargets').run();
        for (const op of ['forgetProject','forgetSources','forgetPlatforms']) mutation(db,op).run();
        db.exec('COMMIT');
        found = true;
      } catch (error) {
        if (db?.isTransaction) db.exec('ROLLBACK');
        throw error;
      } finally {
        if (guard) { db?.close(); guard.close(); }
      }
    });
    if (!found) throw Error('Test Lab 没有记住这个项目');
    return this.remembered();
  }

  row(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    if (!row) throw Error('RUN_NOT_FOUND');
    return row;
  }

  // Reconstruct only facts visible to the originating conversation. Reading
  // this snapshot never claims an action, acknowledges a prompt or runs cleanup.
  resumeRuns({purpose,beforeRunId},source) {
    if(!source||typeof source!=='string')throw Error('RUN_NOT_FOUND');
    if(purpose!==undefined&&!['debug','regression'].includes(purpose))throw Error('无效的运行用途');
    const scope=this.team?.scope??null;
    let cursor=Number.MAX_SAFE_INTEGER;
    if(beforeRunId!==undefined){
      const previous=typeof beforeRunId==='string'&&this.db.prepare(`SELECT r.rowid pos FROM runs r JOIN run_origins o
        ON r.id=o.run WHERE r.id=? AND o.conversation=? AND json_extract(r.params,'$.team.scope') IS ?`)
        .get(beforeRunId,source,scope);
      if(!previous)throw Error('RUN_NOT_FOUND');
      cursor=previous.pos;
    }
    const rows=this.db.prepare(`SELECT r.id,r.state,r.params FROM runs r JOIN run_origins o ON r.id=o.run
      WHERE o.conversation=? AND json_extract(r.params,'$.team.scope') IS ? AND r.rowid<?
        AND (? IS NULL OR coalesce(json_extract(r.params,'$.purpose'),'regression')=?)
      ORDER BY r.rowid DESC LIMIT 9`).all(source,scope,cursor,purpose??null,purpose??null);
    const runs=rows.slice(0,8).map(({id:runId,state,params})=>{
      const p=JSON.parse(params),ended=terminal.has(state);
      const nextForResult=ended?{name:'run_report',arguments:{runId,brief:true}}:
        {name:'run_status',arguments:{runId,waitFor:'completion',afterSeq:0}};
      const identity={runId,state,purpose:p.purpose??'regression',nextForResult};
      const bound=!!(p.writeBinding||p.apiBinding);
      const unavailable={...identity,historyUnavailable:true,...(bound&&{reviewWrite:true})};
      if(archived(this.db,runId))return unavailable;
      try{
        const {run,summary,acceptance,verification,cases,errors,plannedByProject,projectStates}=readReport(this.db,this.dir,runId);
        const checks={passed:0,failed:0,blocked:0,not_run:0,error:0,not_applicable:0};
        for(const entry of verification)for(const c of entry.checkResults??[]){
          if(Object.hasOwn(checks,c.value))checks[c.value]++;
        }
        // Only configured projects and small counters cross this boundary.
        // A case without its terminal event may already have performed a write.
        const byProject=Object.fromEntries(p.projects.map(project=>{
          const planned=plannedByProject[project],result=projectStates?.[project];
          return [project,{started:0,passed:acceptance.byProject[project].passed,failed:0,withoutEnd:0,
            ...(Number.isSafeInteger(planned)&&planned>=0&&{planned}),
            ...(['passed','failed','blocked'].includes(result)&&{releasedResult:result})}];
        }));
        let confirmed=0;
        let reviewWrite=acceptance.unresolved.length>0||
          (bound&&['interrupted','cancelled','error'].includes(state));
        const uncertain=o=>o?.kind==='apiMutation'&&['blocked','unconfirmed'].includes(o.value);
        for(const item of cases){
          const last=item.attempts.at(-1);
          if(last&&Object.hasOwn(byProject,item.project)){
            const group=byProject[item.project];
            group.started++;
            if(!last.status)group.withoutEnd++;
            else if(item.result==='failed')group.failed++;
          }
          for(const attempt of item.attempts){
            const records=attempt.restoration??attempt.observations.filter(o=>o.kind==='restore');
            confirmed+=records.filter(record=>record.value==='verified').length;
            // Step evidence can survive a disconnect before onTestEnd sends
            // the canonical observation. Never infer a new action from either.
            if(attempt.observations.some(uncertain)||
              attempt.steps.some(step=>step.evidence?.some(e=>e.kind==='observe'&&uncertain(e.data)))||
              (bound&&ended&&(!attempt.status||attempt.status==='interrupted')))reviewWrite=true;
          }
        }
        if(ended)for(const group of Object.values(byProject)){
          if(group.planned>=group.started)group.notStarted=group.planned-group.started;
        }
        return {...identity,outcome:run.outcome,summary,checks,byProject,
          ...(reviewWrite&&{reviewWrite:true}),...(run.codePinned===true&&{codePinned:true}),
          ...(ended?{fullRegression:acceptance.fullRegression,notRun:acceptance.notRun,missingChecks:acceptance.missingChecks.length}:{inProgress:true}),
          ...(ended&&acceptance.unselectedProjects&&{selectedRegression:acceptance.selectedRegression,unselectedProjects:acceptance.unselectedProjects}),
          errors:errors.length,recovery:{verifiedEvents:confirmed,unresolved:acceptance.unresolved.length},
          code:run.codeSummary,...(p.repair&&{repair:{id:p.repair.id,originalRunId:p.repair.originalRunId}})};
      }catch{
        // A damaged report must not hide independent runs or imply success.
        return unavailable;
      }
    });
    return {runs,...(rows.length>8&&{nextForResult:{name:'run_list',
      arguments:{resume:true,purpose,beforeRunId:runs.at(-1).runId}}})};
  }

  list(filter) {
    if(filter!==undefined&&!['debug','regression'].includes(filter))throw Error('无效的运行用途');
    const rows = this.db.prepare(`SELECT id AS runId,state,started AS startedAt,ended AS endedAt,params,plan AS sourcePlan
      FROM runs LEFT JOIN plan_origins ON plan_origins.run=runs.id
      WHERE json_extract(params,'$.team.scope') IS ?
      AND (? IS NULL OR coalesce(json_extract(params,'$.purpose'),'regression')=?)
      AND NOT EXISTS (SELECT 1 FROM runtime_options WHERE name='archived:'||runs.id)
      ORDER BY runs.rowid DESC LIMIT 100`).all(this.team?.scope ?? null,filter??null,filter??null)
      .map(({params, ...row}) => {
        const {projects, environment, grep, planTitle, purpose='regression'} = JSON.parse(params);
        return {...row,...(kept(this.db,row.runId)&&{kept:true}),outcome:outcome(this.db,row.runId,row.state), projects, environment, planTitle, purpose, title:runTitle({projects,grep,planTitle,purpose})};
      });
    const latest = rows[0];
    if (latest?.state === 'failed' && latest.outcome!=='blocked') {
      if (this.latestFailure?.id !== latest.runId) {
        const final = new Map();
        for (const {body} of this.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' ORDER BY seq").iterate(latest.runId)) {
          const {caseId, outcome} = JSON.parse(body);
          final.set(caseId, outcome);
        }
        this.latestFailure = {id:latest.runId, count:[...final.values()].filter(outcome => outcome==='unexpected' || outcome==='failed').length};
      }
      latest.failedCases = this.latestFailure.count;
    }
    return rows;
  }

  background() { return this.db.prepare("SELECT value FROM runtime_options WHERE name='background'").get()?.value !== 0; }
  configure({background}) {
    if(typeof background!=='boolean')throw Error('后台运行设置无效');
    mutation(this.db, 'background').run(Number(background));return {background};
  }
  retry({runId, requestId,writeScope,skipCapture}, sourceConversation,host,userGesture=false) {
    if(writeScope!==undefined)throw Error('WRITE_SCOPE_INVALID · 重跑不能沿用或追加写入授权');
    const row = this.row(runId);
    if (archived(this.db,runId)) throw Error('详细记录已清理，请重新运行用例');
    if (!terminal.has(row.state) || row.state === 'passed') throw Error('只有失败、中断或取消的运行可以重跑');
    const params=JSON.parse(row.params);
    if(params.team?.scope!==this.team?.scope)throw Error('RUN_NOT_FOUND');
    if(params.repair)throw Error('REPAIR_SCOPE · 副本复验请通过 case_repair 核对');
    if(params.disposition)throw Error('WRITE_SCOPE_INVALID · 保留现状的授权不能重跑，请核实现状和本次授权');
    if(params.debugStep&&params.writeBinding)throw Error('WRITE_SCOPE_INVALID · 写入单步请先核对结果和恢复状态，再用本次 writeScope 重新启动');
    if(params.catalogKey&&params.writeBinding&&userGesture)throw Error('请从用例列表重新运行，并确认本次测试数据授权');
    if(params.apiBinding)throw Error('ACCOUNT_REQUIRED · 请用新的 run_start 重新绑定接口账号，避免切换到默认身份');
    const {purpose,requiredChecks,environment,grep,repeat,retries,planTitle,file}=params;
    const report=this.report(runId);
    const failed=row.state==='failed'?report.cases.filter(c=>c.result==='failed'):[];
    // A cancelled or blocked retry may not have reached the runner. Keep
    // its exact selection instead of silently expanding to every matching test.
    const failedTests=failed.length?failed.map(c=>c.caseId):params.failedTests??[];
    const targets=report.run.targets;
    const scope=retryScope(params,failed,targets);
    return this.start({requestId,skipCapture,purpose,requiredChecks,environment,select:params.debugStep?{step:params.debugStep}:params.caseTag?{caseTag:params.caseTag}:grep?{grep}:{},repeat,retries,...scope},
      {runId,failedTests,source:scope.source,targets,file,planTitle},sourceConversation,host,undefined,undefined,undefined,undefined,userGesture);
  }

  // Platforms of a project with several directories build from the checkout project_inspect chose for them.
  locatedSources(project, projects) {
    const context = this.projectContext(project);
    if (context.dirs.length < 2) return {};
    const found = inspectProject(context, this.sourceDirectory(), this.picks(), this.tests, this.targets());
    const undecided = found.pending.find(entry => projects.includes(entry.platform));
    if (undecided) throw Error(`${{ios: "iOS", android: "Android"}[undecided.platform]} 有 ${undecided.candidates.length} 个工程，请让用户在项目卡片上选择用哪个`);
    return Object.fromEntries(Object.entries(found.platforms).map(([platform, entry]) => [platform, entry.directory]));
  }

  start({ requestId, unattended=false, stability, dailySeries, assistance=false, purpose='regression', requiredChecks=[], requiredChecksByProject, projects, environment, select = {}, repeat = 1, retries = 0, source, flow, catalogKey, catalogLaunch, allowTestData, iosDevice, androidDevice, appId, appIds, writeScope, apiAccount, independentDevices:explicitIsolation, skipCapture=false }, previous, sourceConversation,host,project,planId,planTitle,approvedTeam,userGesture=false,repair,sourceTurn) {
    if (!Array.isArray(projects) || !projects.length || projects.length > 16 ||
        projects.some(p => typeof p !== 'string' || !/^[\w.-]{1,64}$/.test(p))) throw Error('Invalid projects');
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160 ||
        typeof environment !== 'string' || !environment.trim() || environment.length > 128) throw Error('Invalid requestId or environment');
    if (select === null || typeof select !== 'object' || Array.isArray(select) || Object.keys(select).length>1 ||
        Object.keys(select).some(k => !['grep','step','caseTag'].includes(k)) ||
        (select.grep !== undefined && (typeof select.grep !== 'string' || select.grep.length > 512))) throw Error('Invalid selection');
    if(typeof assistance!=='boolean')throw Error('Invalid assistance setting');
    assistance=assistance && !!sourceConversation && !userGesture && !planId && !previous;
    const debugStep=select.step, caseTag=select.caseTag;
    if (debugStep!==undefined || select.caseTag!==undefined) {
      const id=debugStep!==undefined?debugStep:select.caseTag;
      if(typeof id!=='string'||!/^[A-Za-z][\w-]{0,63}$/.test(id))throw Error('INVALID_SELECTION · 需要字母开头的标识，限 64 位字母、数字、下划线或短横线');
      if(debugStep!==undefined && (purpose!=='debug'||source!==undefined||planId||
          repeat!==1||retries||flow!==undefined||catalogKey!==undefined||!sourceConversation))
        throw Error('DEBUG_STEP_SCOPE · 单步仅用于当前会话的独立 debug，不自动重试或沿用完整流程');
      select={grep:debugStep ? '(?:^|\\s)@tl-step-'+id+'$' : '(?:^|\\s)@'+id+'(?:\\s|$)'};
    }
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100 || !Number.isInteger(retries) || retries < 0 || retries > 10) throw Error('Invalid run limits');
    const mobile=[...new Set(projects.filter(p=>deviceEnv.has(p)))];
    const options=targetOptions({mobile,appId,appIds,iosDevice,androidDevice,planId,source});
    if (projects.includes('ios')) syncSimulators(this);
    let plan;
    if(source !== undefined) {
      const old = this.db.prepare('SELECT params FROM runs WHERE request=?').get(requestId);
      const stored = old && JSON.parse(old.params).source;
      if(old && (!stored || stored.app!==source?.app || (stored.followTargets&&!previous ? undefined : stored.revision)!==source?.revision)) throw Error(REQUEST_CONFLICT);
      plan = stored ?? previous?.source ?? resolveSource(this.project, source, projects, this.sourceDirectory(), this.tests, this.locatedSources(project, projects), this.targets());
    }
    // Preserve the original display label across renames and idempotent retries.
    const existingRequest = this.db.prepare('SELECT params,plan FROM runs LEFT JOIN plan_origins ON run=id WHERE request=?').get(requestId);
    if (existingRequest && existingRequest.plan!==(planId ? String(planId) : null)) throw Error(REQUEST_CONFLICT);
    let label = existingRequest ? JSON.parse(existingRequest.params).planTitle :
      planId && typeof planTitle==='string' ? Array.from(planTitle.trim()).slice(0,80).join('') : previous?.planTitle;
    const saved = existingRequest && JSON.parse(existingRequest.params);
    let captured;
    if(!saved&&this.team){
      const lease=readSuiteLease(this,this.tests);
      try{captured=this.team.capture(flow);}finally{lease.close();}
    }
    const binding = saved ? saved.team : captured?.ref;
    // Compare the snapshot that will actually be frozen for execution.
    // A checkout or file edit can race the scheduled job's last describe.
    if (planId && (approvedTeam || binding) && (!approvedTeam || !binding ||
        binding.scope!==approvedTeam.scope || binding.version!==approvedTeam.version ||
        binding.digest!==approvedTeam.digest || this.tests!==approvedTeam.directory)) {
      throw Error('团队套件已变化，请重新确认计划');
    }
    let file=previous?.file,catalogId=saved?.catalogId,partialSelection=caseTag!==undefined,independentDevices=false, titles;
    // The request carries only the selected projects. Retain the original
    // catalog scope across edits, including its absence on legacy replays.
    let catalogProjects=saved?.catalogProjects,catalogSpecial=saved?.catalogSpecial,repairKey,restoreWrites=false;
    if (saved && saved.catalogKey!==catalogKey) throw Error(REQUEST_CONFLICT);
    if (catalogKey!==undefined) {
      if (typeof catalogKey!=='string') throw Error('catalogKey 必须是 workspace_snapshot 返回的字符串');
      const extra = [
        flow!==undefined && 'flow', select.grep!==undefined && 'select', retries && 'retries',
        repeat!==1 && 'repeat', planId && 'planId', requiredChecks.length && 'requiredChecks',
        requiredChecksByProject!==undefined && 'requiredChecksByProject',
      ].filter(Boolean);
      if (extra.length) throw Error(`用 catalogKey 运行时，筛选、验收和重试都取自用例条目。去掉 ${extra.join('、')} 后重试，只保留 catalogKey、requestId、environment、purpose、projects、设备和 appId/appIds`);
      const reviewSuite=!saved&&!captured&&dailySeries?.allowRepair===true?
        readSuite(this.tests,{complete:true}):undefined;
      const entry=saved??selectCase(this,reviewSuite?{suite:reviewSuite,ref:{digest:suiteDigest(reviewSuite)}}:captured,catalogKey,projects,true);
      if(reviewSuite)repairKey=repairScope(this.tests,reviewSuite,entry);
      if (!saved) {
        titles=entry.steps;
        label=entry.title;
        catalogId=entry.id;
        catalogProjects=entry.projects;
        catalogSpecial=entry.special===true;
        restoreWrites=entry.restoreWrites===true;
        if (binding&&!entry.file) binding.flow=entry.id;
      }
      file=entry.file;
      independentDevices=entry.independentDevices===true;
      partialSelection=saved?!!saved.partialSelection:projects.length!==entry.projects.length;
      select={grep:entry.grep};
      repeat=entry.repeat??1;
      retries=entry.retries??0;
      requiredChecks=entry.requiredChecks??[];
      if(entry.requiredChecksByProject) requiredChecksByProject=Object.fromEntries(
        Object.entries(entry.requiredChecksByProject).filter(([name])=>projects.includes(name)));
    } else if (flow !== undefined) {
      const entry = captured?.suite.flows.find(f=>f.id===flow);
      if (typeof flow!=='string' || binding?.flow!==flow || (!entry && !saved) ||
          (entry && JSON.stringify([...projects].sort())!==JSON.stringify([...entry.projects].sort()))) throw Error(!entry && !saved
            ? `flow 只用于已签出的团队编排，当前没有名为 ${flow} 的团队编排。本地 testlab.flows.json 条目请先用 workspace_snapshot 的 section=overview 取 catalogKey，再只传 catalogKey 运行`
            : `团队编排 ${flow} 的平台是 ${entry.projects.join('、')}，projects 需要与之一致`);
      if (select.grep!==undefined || retries || repeat!==1) throw Error('选择编排后请沿用编排的筛选与重试设置');
      const definition=saved??entry;
      if(!saved)titles=savedCaseSteps(this,captured.suite,entry);
      independentDevices=definition.independentDevices===true;
      if (definition.requiredChecks || definition.requiredChecksByProject) {
        if (!saved && (requiredChecks.length || requiredChecksByProject)) throw Error('请选择编排内的验收项');
        requiredChecks=definition.requiredChecks??[];
        requiredChecksByProject=definition.requiredChecksByProject;
      }
      select={grep:saved ? saved.grep : entry.grep};
      repeat=saved?.repeat ?? entry.repeat ?? 1;
      retries=saved?.retries ?? entry.retries ?? 0;
    } else if (binding?.flow) throw Error(REQUEST_CONFLICT);
    if(explicitIsolation!==undefined&&typeof explicitIsolation!=='boolean')throw Error('independentDevices 应为布尔值');
    if(explicitIsolation!==undefined&&!planId&&!previous)independentDevices=explicitIsolation;
    let grant,aliases,writeBinding,api,apiBinding,identity,sequence;
    const identityId=writeScope?.identityRunId;
    const disposition=writeScope?.disposition;
    if(disposition!==undefined&&(disposition!=='keep-current'||userGesture||binding||this.team||repair||
       unattended||stability||writeScope.recoverRunId!==undefined||writeScope.accountSequence!==undefined||
       writeScope.accountPool!==undefined||writeScope.dataTags!==undefined||projects.length!==mobile.length))
      throw Error('WRITE_KEEP_SCOPE · 保留现状仅适用于已明确授权的普通本地移动账号，不能用于专项往返、换号、清理或共享数据');
    if(catalogLaunch!==undefined||allowTestData!==undefined) {
      if(userGesture!==true||catalogLaunch!==true||!catalogKey||purpose!=='regression'||planId||plan||previous||
          writeScope!==undefined||apiAccount!==undefined||explicitIsolation!==undefined||
          mobile.some(p=>!options[p+'Device']||!(appId||options.appIds?.[p])))
        throw Error('WRITE_SCOPE_INVALID · 请在用例列表确认本次设备与应用');
      const requiresGrant=mobile.length>0&&(saved?!!saved.writeBinding:usesTestData(this,catalogKey,captured));
      if(requiresGrant&&allowTestData!==true)throw Error('WRITE_NOT_AUTHORIZED · 请确认本次测试数据授权');
      if(allowTestData!==undefined) {
        if(!requiresGrant||repeat!==1||retries)throw Error('WRITE_SCOPE_INVALID · 仅限本次测试数据变更');
        writeBinding=createHash('sha256').update(format([requestId,catalogKey,'current-account'])).digest('hex');
        if(!saved){
          // Only a fresh, explicitly selected local case can run against
          // today's state. Never infer this from a retry, title or device.
          const local=restoreWrites&&!catalogSpecial&&!binding&&!this.team&&!repair&&projects.length===1;
          grant=currentAccountGrant(mobile,local?{db:this.db,catalogKey}:undefined);
        }
      }
    }
    if(apiAccount!==undefined) {
      if(!projects.includes('api')||planId||plan||previous||!sourceConversation)
        throw Error('ACCOUNT_INVALID · 请在本次接口运行中指定账号别名');
      apiBinding=createHash('sha256').update(format([requestId,apiAccount])).digest('hex');
      if(!saved)[api]=accountPool(this,environment,[apiAccount],true);
    }
    if(writeScope!==undefined) {
      if(!sourceConversation||planId||plan||previous||repeat!==1||retries)throw Error('WRITE_SCOPE_INVALID · 写入需要当前会话和单次运行');
      writeBinding=createHash('sha256').update(format([requestId,writeScope])).digest('hex');
      if(!saved&&Object.hasOwn(writeScope,'accountSequence')){
        if(!unattended||!stability||typeof sourceTurn!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sourceTurn)||
          binding||userGesture||!isDeepStrictEqual(projects,['android'])||
          !isDeepStrictEqual(writeScope.projects,projects)||Object.keys(writeScope).length!==2)
          throw Error('ROUNDTRIP_SCOPE · 切换登录仅限已授权的本地 Android 五轮测试');
        sequence=accountSequence(this,environment,writeScope.accountSequence,stability.round,androidDevice,appId??appIds?.android);
        writeScope={projects,accountTag:sequence.selected.tag};
      }
      if(identityId!==undefined&&!saved) {
        const {identityRunId,...scope}=writeScope;
        identity=this.#identity(identityRunId,sourceConversation);
        if(!identity||userGesture||repair||projects.length!==1||projects[0]!==identity.platform||
            !Array.isArray(scope.projects)||scope.projects.length!==1||scope.projects[0]!==identity.platform||
            Object.keys(scope).some(k=>!['projects','dataTags','verifyRunId','recoverRunId','disposition'].includes(k))||
            identity.target!==identityTarget(identity.platform,environment,options))throw identityError();
        const original=scope.recoverRunId??scope.verifyRunId;
        if(original!==undefined)this.#matchOriginal(original,sourceConversation,identity.platform,identity);
        else if(identity.used)throw identityError();
        writeScope={...scope,accountTag:identity.tag};
      }
      if(!saved&&writeScope?.accountPool!==undefined) {
        const occupied=[...this.active.values(),...this.waiting.values()].map(job=>job.grant).filter(Boolean);
        if(api)occupied.push({accountTags:{api:api.accountTag},dataTags:{api:api.dataTag}});
        const assigned=assignAccounts(dirname(this.dir),writeScope,accountPool(this,environment,writeScope.accountPool),occupied);
        aliases=assigned.aliases;
        writeScope=assigned.scope;
      }
      if(!saved) {
        grant=validateWriteScope(writeScope,projects);
        if(grant.projects.some(p=>!options[p+'Device']||!(appId||options.appIds?.[p])))
          throw Error('WRITE_SCOPE_INVALID · 请明确本次授权的设备和应用');
        if(grant.original&&disposition){
          // No desktop-origin exception or implicit links through earlier recovery
          // attempts. The guard separately checks the pending account and app.
          const row=this.db.prepare(`SELECT r.params FROM runs r JOIN run_origins o ON o.run=r.id
            WHERE r.id=? AND r.ended IS NOT NULL AND o.conversation=?`).get(grant.original,sourceConversation);
          const original=row&&JSON.parse(row.params);
          if(!original||original.projects?.length!==1||original.team||original.unattended||original.stability||
             original.accountContract||original.writeOriginal)
            throw Error('WRITE_KEEP_SCOPE · 仅支持原会话已结束的普通单平台写入');
        }
        if(grant.original&&!identity){
          const [platform]=grant.projects;
          this.#matchOriginal(grant.original,sourceConversation,platform,
            {platform,target:identityTarget(platform,environment,options)},true);
        }
      }
    }
    if(api&&grant&&(Object.values(grant.accountTags).includes(api.accountTag)||
      api.dataTag&&Object.values(grant.dataTags).includes(api.dataTag)))
      throw Error('WRITE_SCOPE_INVALID · 接口和移动写入共享资源，请分开运行或换用独立账号');
    // A complete set of distinct account AND data bindings is sufficient
    // evidence for an ad-hoc run. Never override a saved flow or explicit false.
    if(explicitIsolation===undefined && !catalogKey && !flow && independentWrites(grant) &&
       grant.dataTags.ios && grant.dataTags.android && (!api||api.dataTag))independentDevices=true;
    if(typeof unattended!=='boolean'||(stability!==undefined&&!unattended)||
        unattended&&(!writeScope||writeScope.recoverRunId||writeScope.verifyRunId||userGesture||assistance))
      throw Error('ROUNDTRIP_SCOPE · 需要原会话的单次正式写入范围');
    // Correlate fresh request IDs after a write was interrupted. The turn is
    // host metadata, never a model argument or an extra permission. Recovery
    // and read-only checks remain available, including after a service restart.
    const writeTurns=saved?saved.writeTurns:grant?.mode==='write'&&sourceConversation&&!userGesture&&
      typeof sourceTurn==='string'&&/^[0-9a-f-]{36}$/i.test(sourceTurn)
      ? Object.fromEntries(grant.projects.map(p=>[p,inputHash(format([sourceConversation,sourceTurn,binding?.scope,
          identityTarget(p,environment,options),grant.accountTags[p]]))])):undefined;
    // A concurrent probe and cleanup share the same original. Only report
    // the in-flight operation, never upgrade a probe to a cleanup or mark it done.
    let recovery;
    if(saved?.writeOriginal){
      const {writeOriginal,recoveryKey,recoveryMode}=saved;
      recovery={writeOriginal,recoveryKey,recoveryMode};
    }else if(grant?.original){
      const [p]=grant.projects;
      recovery={writeOriginal:grant.original,recoveryKey:inputHash(format([sourceConversation,binding?.scope,
        grant.original,identityTarget(p,environment,options),grant.accountTags[p],grant.dataTags[p]])),recoveryMode:grant.mode};
    }
    const receiptKey=saved?saved.receiptKey:unattended&&writeTurns?deliveryKey(sourceConversation,sourceTurn):undefined;
    const accountContract=saved?saved.accountContract:sequence?.contract;
    const daily=dailyPlan(dailySeries,saved?saved.dailySeries?.scope:
      writeTurns&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sourceTurn)&&
      grant?.mode==='write'&&catalogKey&&catalogId&&!catalogSpecial&&purpose==='regression'&&
      !binding&&!unattended&&!disposition&&!repair&&!previous&&!plan&&!planId&&!userGesture&&
      projects.length===1&&mobile.length===1&&!retries&&repeat===1&&!aliases&&!this.team&&
      inputHash(format([writeTurns[mobile[0]],grant.dataTags[mobile[0]],repairKey??catalogKey,catalogId,catalogProjects,
        file,select.grep,requiredChecks,requiredChecksByProject,assistance,
        ...(repairKey?[explicitIsolation,skipCapture]:[])])));
    const params = format({ ...(daily&&{dailySeries:daily}), ...(disposition&&{disposition}), ...(accountContract&&{accountContract}), ...(receiptKey&&{receiptKey}), ...recovery, ...(writeTurns&&{writeTurns}), ...(unattended&&{unattended,stability,tripService:saved?.tripService??serviceDigest()}), ...(repair&&{repair:repair.ref}), ...(assistance&&{assistance}), ...(debugStep&&{debugStep}), ...(caseTag&&{caseTag}), ...(apiBinding&&{apiBinding}), ...(writeBinding&&{writeBinding}), ...(explicitIsolation!==undefined&&{explicitIsolation}), ...workflow(purpose,requiredChecks,requiredChecksByProject,projects), ...options, ...(skipCapture===true&&{skipCapture:true}), ...(catalogKey && {catalogKey}), ...(catalogId && {catalogId}), ...(catalogProjects && {catalogProjects}), ...(catalogSpecial&&{catalogSpecial}), ...(partialSelection && {partialSelection}), ...(file && {file}), ...(binding && {team:binding}), ...(label && {planTitle:label}), ...(plan && {source:plan}), projects: [...new Set(projects)].sort(), environment, grep: select.grep ?? null, repeat, retries, ...(previous && {previous:previous.runId}), ...(previous?.failedTests.length && {failedTests:previous.failedTests}) });
    const tripParams=unattended?JSON.parse(params):undefined;
    if(unattended)validateTrip(tripParams,sourceConversation);
    let priorTrip;
    const runId = randomUUID();
    const series=purpose==='debug'&&(select.grep||file)
      ? createHash('sha256').update(format([environment,file,select.grep,plan,binding?.scope])).digest('hex') : undefined;
    // A single device selected from a multi-platform catalog can notify
    // without certifying the other platform or granting a repair replay.
    const formalWatch=purpose==='regression' && !!sourceConversation && (projects.length>1||
      assistance&&mobile.length===1&&!previous&&!retries&&repeat===1&&!caseTag&&
      (!!catalogKey||!!flow||!select.grep));
    const incremental=!!sourceConversation && projects.length>1 &&
      independentDevices && !plan && !previous && !planId && !retries && repeat===1;
    const snapshotEligible=!binding&&sourceConversation&&projects.length===1&&!plan&&!previous&&!api&&!grant&&!apiBinding&&!writeBinding&&
      !select.grep&&!file&&!catalogKey&&!retries&&repeat===1&&
      requiredChecks.length+(requiredChecksByProject?.[projects[0]]?.length??0)>=2;
    // Assistance controls early diagnosis for full read-only attempts. A
    // candidate replay is still a separate debug run with its own checks.
    const watchFailures=snapshotEligible&&assistance&&
      (!mobile.length||(options[mobile[0]+'Device']&&(options.appId||options.appIds)));
    const receipt=(id,state,duplicate)=>({
      ...(daily&&{dailySeries:{limit:daily.limit,previousRunId:daily.previousRunId,...(daily.allowRepair&&{allowRepair:true}),
        next:'先核实恢复及剩余授权，续跑用本次 runId 作为 previousRunId。失败计一次。失败时 not-started 仅证明未进入受保护写入，仍需重新核实身份和基线。'+
          (daily.allowRepair?'失败后修复测试代码可用最新目录键，沿用 allowRepair 和上限，按新版本单独验收。':'按原版复验，保留修复，不为续跑回退代码。')}}),
      ...startReceipt(id,state,duplicate,purpose,series,
        formalWatch || watchFailures || assistance&&mobile.length>0 || this.active.get(id)?.remainingProjects!==undefined || this.waiting.get(id)?.incremental),
      ...(this.active.has(id)&&{codePinned:this.active.get(id).codePinned}),
      ...(sourceConversation&&!userGesture&&!planId&&mobile.length&&{
        execution:{mode:unattended?'unattended':assistance?'conversation':'script',
          entryAdvice:assistance?'declared-only':'off',
          ...(assistance&&{entryKit:this.active.get(id)?.entryKit??'unknown'}),
          next:assistance?'仅处理用例声明的协助。entryKit 非 template 先查实际导出和入口声明。收到 changes 先查证，released 为 false 时不抢设备、不重启。是否实际求助和复核看 run_report。':
            unattended?'严格独立运行，不向会话求助。':'本轮只执行脚本。后续需要原会话跟进时，先核实工程入口声明和协助范围，再用 assistance:true。不要为切换模式重发本轮。'}})
    });
    const prior = () => {
      const existing = this.db.prepare('SELECT * FROM runs WHERE request=?').get(requestId);
      if (!existing) return null;
      if (existing.params !== params||(assistance||unattended||writeScope!==undefined)&&(userGesture||
          this.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(existing.id)?.conversation!==sourceConversation))
        throw Error(REQUEST_CONFLICT);
      return receipt(existing.id,existing.state,true);
    };
    const existing = prior();
    if (existing) return existing;
    // A completed recovery has no remaining device operation. A fresh model
    // request must not create a failed run, or claim a fresh observation.
    const completedRecovery=()=>{
      if(!recovery||!grant?.original||
         this.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(grant.original)?.conversation!==sourceConversation)return;
      const [platform]=grant.projects;
      const proof=readRecoveryProof(this,grant.original,{platform,accountTag:grant.accountTags[platform],
        dataTag:grant.dataTags[platform]},sourceConversation);
      if(proof.state==='not-started')return {started:false,originalRunId:grant.original,recoveryProof:proof,
        next:'原运行未进入受保护写入，未发起清理。先核对当前账号和基线。该记录不能证明已经恢复或通过。'};
      if(proof.state==='kept')return {started:false,originalRunId:grant.original,recoveryProof:proof,
        next:'原运行已按用户决定保留现状，不再核验或清理。没有恢复证明，不得计作通过。'};
      if(proof.state==='verified')return {started:false,originalRunId:grant.original,recoveryProof:proof,
        ...(projects.length>1&&{notStartedProjects:projects}),
        next:'原运行已核实恢复。本次只返回历史凭据，未启动新运行、未读取当前页面，不再发送核验或清理。'};
    };
    const settled=completedRecovery();
    if(settled)return settled;
    const activeRecovery=()=>{
      const active=this.db.prepare(`SELECT r.id,r.state,json_extract(r.params,'$.recoveryMode') mode
        FROM runs r JOIN run_origins o ON r.id=o.run WHERE r.ended IS NULL AND o.conversation=?
        AND json_extract(r.params,'$.recoveryKey')=? LIMIT 1`).get(sourceConversation,recovery.recoveryKey);
      if(!active)return completedRecovery();
      return {started:false,originalRunId:recovery.writeOriginal,inFlight:{runId:active.id,state:active.state,mode:active.mode},
        ...(projects.length>1&&{notStartedProjects:projects}),
        nextForResult:{name:'run_status',arguments:{runId:active.id,waitFor:'completion'}},
        next:active.mode==='verify'
          ?'原运行正在只读核验，本次未启动清理。等待结果，仍未恢复时再按原授权处理。'
          :'原运行正在恢复，本次未创建新任务。等待结果，再查原运行的恢复凭据。'};
    }
    const review=id=>readReport(this.db,this.dir,id,new Map(),undefined,false,false);
    const preflightFail=tripPreflight(this.db,tripParams,sourceConversation,requestId,review,prior);
    const info = this.inspect(false);
    if (info.state !== 'ready') return preflightFail('SETUP_REQUIRED');
    if(unattended&&!captured){
      const inputs=inspectInputs(info.tests);
      if(!inputs.ready)return preflightFail('ROUNDTRIP_INPUT · '+inputs.next);
    }
    const cli = join(info.tests, 'node_modules', '@playwright', 'test', 'cli.js');
    const output = join(realpathSync(this.dir), runId);
    const args = [cli, 'test', '--config', info.config, '--output', join(output, 'artifacts'), '--reporter', reporter + ',html',
      '--workers=1', '--retries=' + retries, '--repeat-each=' + repeat, ...projects.map(p => '--project=' + p)];
    if (debugStep) args.push('--no-deps');
    if (file) args.push('(?:^|/)'+file.replace(/[.*+?^$\{\}()|[\]\\]/g,'\\$&')+'$');
    if (select.grep) args.push('--grep=' + select.grep);
    // Estimate a lease only from completed runs with the same suite and options.
    const durations = this.db.prepare(`SELECT started, ended FROM runs
      WHERE state='passed' AND params=? ORDER BY rowid DESC LIMIT 5`).all(params)
      .map(row => Date.parse(row.ended) - Date.parse(row.started)).filter(ms => ms > 0).sort((a,b) => a-b);
    const mid = Math.floor(durations.length / 2);
    const estimatedMs = durations.length ? (durations[mid] + durations[Math.floor((durations.length - 1) / 2)]) / 2 : null;
    const started = Date.now();
    const fromCatalog=!!catalogKey&&mobile.length>0&&!plan;
    const reuse=fromCatalog&&userGesture===true&&purpose==='regression'&&!previous&&!writeScope&&!Object.keys(options).length;
    const resolved=reuse?catalogTargets(this,mobile,catalogKey,environment):options;
    const {targets,deviceIds,pending}=this.runTargets(projects,planId,resolved.iosDevice,resolved.androidDevice,fromCatalog);
    // Reject before reserving the round or consuming the one-time identity check.
    if(unattended&&pending.some(item=>item.platform==='android'))
      throw Error('ROUNDTRIP_TARGET · 正式无人值守只接受单台 Android 真机，模拟器不计入。模拟器请省略 unattended 做普通正式回归；本次身份核实未消耗，可直接沿用');
    if(userGesture&&!planId&&skipCapture!==true){
      const networkCheck=networkPreflight(this,deviceIds,binding?.scope);
      if(networkCheck)return {networkCheck};
    }
    let bindings;
    try{bindings=bindTargets(this,{mobile,options:resolved,owner:sourceConversation,plan,planId,targets,pending,previous});}
    catch(error){
      if(error.message.startsWith('DEVICE_UNREGISTERED'))return preflightFail(error.message);
      throw error;
    }
    const rules = projectRules(info.tests);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(unattended||writeTurns||recovery){
        // A peer can have committed this request while we waited for the lock.
        const replay=prior()??(recovery&&activeRecovery());
        if(replay){this.db.exec('COMMIT');return replay;}
      }
      if(writeTurns)for(const [platform,key] of Object.entries(writeTurns)){
        checkDailyChain(this,sourceConversation,platform,key,file,select.grep,daily,grant,catalogKey,catalogId);
        // Only a fully matched predeclared chain has already checked *all*
        // overlaps and the last recovery receipt. Unplanned runs retain the
        // original replay guard, even after a successful recovery.
        if(daily)continue;
        // A split run can still be active after a failed peer has released its
        // own resources. Only service receipts can establish that boundary or
        // prove cancellation before launch. An interrupted write always wins.
        const blocked=this.db.prepare(`SELECT r.id,r.params FROM runs r JOIN run_origins o ON r.id=o.run
          WHERE o.conversation=? AND json_extract(r.params,?)=? AND
            ((r.state NOT IN ('passed','failed','error') AND NOT EXISTS (
              SELECT 1 FROM events e WHERE e.run=r.id AND
                ((r.state='cancelled' AND json_extract(e.body,'$.kind')='run.cancelledQueued') OR
                 (r.state='running' AND json_extract(e.body,'$.kind')='project.result'
                  AND json_extract(e.body,'$.project')=? AND (json_extract(e.body,'$.state')='failed'
                    OR json_extract(e.body,'$.preflightOnly')=1)
                  AND json_extract(e.body,'$.released')=1))))
            OR EXISTS (
              SELECT 1 FROM events e WHERE e.run=r.id AND
              (json_extract(e.body,'$.interruptedWrite')=? OR
               (r.state='error' AND json_extract(e.body,'$.kind')='run.begin'))))
          ORDER BY r.rowid DESC`).all(sourceConversation,'$.writeTurns.'+platform,key,platform,platform);
        const interrupted=blocked.find(r=>overlapsWriteSelection(JSON.parse(r.params),file,select.grep));
        if(interrupted)throw Error('WRITE_TURN_REPLAY · 本轮已有运行 '+interrupted.id+
          '。查询原进度和恢复凭据，只核实或恢复原操作。恢复不增加执行次数，不得换编号重跑。');
      }
      if(unattended)priorTrip=reserveRound(this.db,tripParams,sourceConversation,review,requestId);
      const at = new Date(started).toISOString();
      const saved = mutation(this.db, 'start')
        .run(runId,requestId,params,'queued',process.pid,at);
      if (saved.changes && planId) mutation(this.db, 'plan').run(runId,String(planId));
      if (saved.changes && sourceConversation) mutation(this.db, 'origin').run(runId,sourceConversation);
      if (saved.changes) recordRules(this.db,runId,at,rules);
      if(saved.changes && repeat===1 && (titles?.length||requiredChecks.length||Object.keys(requiredChecksByProject??{}).length))
        this.recordEvent(runId,{kind:'run.stepPlans',projects,titles,requiredChecks,requiredChecksByProject});
      this.db.exec('COMMIT');
      if (!saved.changes) return prior();
      // Idempotent retries return the original receipt. A different request
      // must not turn the same observation into a second ordinary write.
      if(identity&&grant.mode==='write')identity.used=true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    let suiteLease;
    if(!captured){
      try{suiteLease=readSuiteLease(this,info.tests);}
      catch(error){
        this.append(runId,{kind:'runner.error',phase:'preflight',message:error.message});
        this.finish(runId,'error');
        return receipt(runId,'error',false);
      }
    }
    const launch = releases => {
      if(identity&&this.#identity(identityId,sourceConversation)!==identity)throw identityError();
      const apiLease=api&&reserveApi(dirname(this.dir),api,{runner:true});
      if(apiLease)releases.push(apiLease);
      let cwd = captured ? this.team.freeze(output,captured.suite,info.tests) : info.tests;
      let inputs=captured?suiteInputs(captured.suite):undefined;
      const inputRoot=suiteLease?.root??realpathSync(info.tests);
      let codeTicket;
      if(!captured){
        // Custom suites can depend on files outside the portable format.
        // Keep their existing working directory and reader lock.
        let suite;
        try{suite=readSuite(cwd,{complete:true});}catch{}
        if(daily?.allowRepair&&(!suite||!managedSuite(suite)))
          throw Error('WRITE_SERIES_SCOPE · 无法固定修复版本，未启动');
        if(!suite&&unattended)throw Error('ROUNDTRIP_INPUT · 工程输入已变化，请重新检查 preflight.authoring.executionInputs');
        if(suite)inputs=suiteInputs(suite);
        // Validate the exact files we are about to freeze. A separate catalog
        // read can race an editor save and authorize a different revision.
        if(catalogKey)selectCase(this,suite?{suite,ref:{digest:inputs.digest}}:undefined,catalogKey,projects);
        if(suite&&!repair&&managedSuite(suite)){
          if(realpathSync(cwd)!==inputRoot)throw Error('REUSE_CHANGED · 测试目录已切换');
          mkdirSync(output,{recursive:true,mode:0o700});
          const dir=join(output,'execution');
          materializeSuite(dir,suite);
          releases.push(()=>{
            try{removeRunCopy(output,true);}
            catch{this.append(runId,{kind:'runner.error',phase:'cleanup',message:'运行代码副本清理失败'});}
          });
          codeTicket=advanceData(join(dir,'.run-lease.sqlite'));
          linkRunDependencies(inputRoot,dir);
          if(suiteDigest(readSuite(inputRoot,{complete:true}))!==inputs.digest)
            throw Error('REUSE_CHANGED · 固定代码时测试工程发生变化，请重新发起运行');
          // Detached workers pin only their private copy. Keep the preload
          // for coverage and leave device/account tickets independent.
          cwd=dir;
          suiteLease.close();
          suiteLease=job.suiteLease=undefined;
        }
      }
      if(repair){
        repair.recheck();
        if(inputs?.digest!==repair.ref.before||realpathSync(cwd)!==repair.root)throw Error('REPAIR_CHANGED');
        mkdirSync(output,{recursive:true,mode:0o700});
        cwd=join(output,'candidate');
        materializeSuite(cwd,repair.suite);
        releases.push(()=>{try{
          if(suiteDigest(readSuite(cwd,{complete:true}))!==repair.ref.after)throw Error();
        }catch{
          this.append(runId,{kind:'runner.error',phase:'verification',message:'REPAIR_CHANGED · 复验过程中副本内容发生变化'});
        }
        try{rmSync(cwd,{recursive:true,force:true});}catch{
          this.append(runId,{kind:'runner.error',phase:'cleanup',message:'修复副本清理失败'});
        }});
        symlinkSync(realpathSync(join(info.tests,'node_modules')),join(cwd,'node_modules'),'junction');
        inputs=suiteInputs(readSuite(cwd,{complete:true}));
        if(inputs.digest!==repair.ref.after)throw Error('REPAIR_CHANGED');
      }
      if (previous?.failedTests.length) {
        mkdirSync(output, {recursive:true, mode:0o700});
        const selection = join(output, 'retry-selection.json');
        writeFileSync(selection, JSON.stringify({status:'failed', failedTests:previous.failedTests}), {mode:0o600});
        args.push('--last-failed', '--last-failed-file', selection);
      }
      const runnerEnv = {...process.env, ...targets};
      clearTargetEnv(runnerEnv,targets);
      for(const key of Object.keys(runnerEnv))if(key.toUpperCase()==='TESTLAB_ACCOUNT_SEQUENCE')delete runnerEnv[key];
      // Respect an existing project transformer. No hit is better than
      // claiming a method ran based on a static reference alone.
      if(!runnerEnv.PW_TEST_SOURCE_TRANSFORM && !runnerEnv.PW_TEST_SOURCE_TRANSFORM_SCOPE) {
        runnerEnv.PW_TEST_SOURCE_TRANSFORM=fileURLToPath(new URL('./coverage.cjs',import.meta.url));
        runnerEnv.PW_TEST_SOURCE_TRANSFORM_SCOPE=realpathSync(cwd)+sep;
      }
      for(const name of Object.keys(runnerEnv))if(/^TESTLAB_(ACTION_PERMIT|TRIP_AUDIT|TRIP_RECOVERY)$/i.test(name))delete runnerEnv[name];
      delete runnerEnv.TESTLAB_DEBUG_STEP;
      if(debugStep)runnerEnv.TESTLAB_DEBUG_STEP=debugStep;
      delete runnerEnv.TESTLAB_INPUT_DIR;
      for(const key of Object.keys(runnerEnv))if(key.toUpperCase()==='TESTLAB_IDENTITY_PLATFORM')delete runnerEnv[key];
      const platform=mobile[0];
      const preflight=purpose==='debug'&&typeof sourceConversation==='string'&&sourceConversation&&!userGesture&&
        !binding&&!previous&&!planId&&!plan&&!repair&&!grant&&!api&&!debugStep&&repeat===1&&!retries&&
        projects.length===1&&platform&&options[platform+'Device']&&(options.appId||options.appIds?.[platform]);
      if(preflight)runnerEnv.TESTLAB_IDENTITY_PLATFORM=platform;
      delete runnerEnv.TESTLAB_ASSISTANCE;
      delete runnerEnv.TESTLAB_NAVIGATION;
      if(assistance)runnerEnv.TESTLAB_ASSISTANCE='1';
      delete runnerEnv.TESTLAB_FIXTURES;
      delete runnerEnv.TESTLAB_API_ACCOUNT;
      if(api)runnerEnv.TESTLAB_API_ACCOUNT=api.name;
      for(const p of ['ios','android']) {
        const key='TESTLAB_'+p.toUpperCase()+'_ACCOUNT';
        delete runnerEnv[key];
        if(aliases?.[p])runnerEnv[key]=aliases[p];
      }
      let localOnly=false;
      try {
        const entries=JSON.parse(readFileSync(join(cwd,'testlab.environments.json'),'utf8'));
        const url=entries[environment]?.baseURL;
        localOnly=!!entries && typeof entries==='object' && !Array.isArray(entries) && !Object.hasOwn(entries,environment);
        const account=url && !api && accountFor(this,environment,url);
        if(account?.fixtures)runnerEnv.TESTLAB_FIXTURES=JSON.stringify(account.fixtures);
      } catch { /* Suites can use their own environment provider. */ }
      // Device independence is a statement about business data as well.
      // A shared account, overlapping data or implicit fixtures override it.
      const count=mobile.length+Number(!!api);
      const candidates=independentDevices && count>=2 && projects.length===count &&
        !plan && !previous && !planId && !runnerEnv.TESTLAB_FIXTURES && repeat===1 && retries===0;
      const verified=grant
        ? independentWrites(grant)||!!api&&mobile.length===1&&grant.mode==='write'
        : explicitIsolation===true;
      let isolated=false, split=false;
      if(candidates && (verified||!api&&!grant&&localOnly&&environment==='local')) {
        const configText=readFileSync(join(cwd,info.config),'utf8');
        const stock=configText===readFileSync(new URL('../templates/project/playwright.config.ts',import.meta.url),'utf8');
        if(stock||verified) {
          split=incremental && (purpose==='debug'||verified) && !/globalSetup|globalTeardown|webServer/.test(configText);
          if(!stock||api)args[args.indexOf('--config')+1]=cappedConfig(cwd,info.config,output,projects,split);
          args[args.indexOf('--workers=1')]='--workers='+count;
          isolated=true;
        }
      }
      delete runnerEnv.TESTLAB_DEVICE_SDK;
      delete runnerEnv.TESTLAB_HANDOFF_SDK;
      delete runnerEnv.TESTLAB_IOS_SESSION;
      delete runnerEnv.TESTLAB_ANDROID_PROBES;
      delete runnerEnv.TESTLAB_DEVICE_STATE_DIR;

      delete runnerEnv.TESTLAB_SOURCE_RECEIPT;
      if (plan) {
        mkdirSync(output,{recursive:true,mode:0o700});
        const manifest=join(output,'source-plan.json');
        writeFileSync(manifest,format({source:plan,output}),{mode:0o600});
        args.unshift(fileURLToPath(new URL('./source-run.mjs',import.meta.url)),manifest);
      }
      mutation(this.db, 'running').run(runId);
      const scopes=split?splitWriteScope(grant):null;
      const slot = { codePinned:!!codeTicket, formalWatch, watchFailures:!!(watchFailures&&inputs), child:null, children:new Set(), guards:new Set(), deviceIds, grant, assistance, host, timer: null, cancelling: false, sourceConversation, controller:new AbortController(),
        estimatedReleaseAt: estimatedMs === null ? null : Math.round(Date.now() + estimatedMs) };
      if(assistance&&mobile.length)slot.entryKit=entryKit(inputs);
      if(split)slot.remainingProjects=new Set(projects);
      this.active.set(runId, slot);
      const watch = Number.isSafeInteger(host) && host>1 ? setInterval(()=>{
        if (!alive(host) && !this.background()) this.cancel(runId);
      },1000) : null;
      const excluded=new Set();
      const block=(platform,error)=>{
        if(!isolated||slot.controller.signal.aborted)throw error;
        excluded.add(platform);
        this.append(runId,{kind:'runner.error',phase:'preflight',project:platform,message:platform+' · '+error.message});
      };
      let runtime, ended, phase='running', attempted=false, diagnostic = '';
      const closeGuard=async guard=>{
        const failures=guard.failures();
        await guard.close();
        slot.guards.delete(guard);
        for(const project of guard.retained())this.append(runId,{kind:'data.kept',project});
        for(const {platform,pending,error} of failures) {
          const reason=error??(pending&&disposition
            ? `WRITE_KEEP_UNCONFIRMED · 原运行 ${pending} 的现状未确认，保留待办。按原授权只读核实现状，不要自动清理或重放。`
            : pending
            ? `RESTORE_UNVERIFIED · 测试数据恢复未确认。已授权清理时用 writeScope.recoverRunId=${pending} 和 lab.recoverTestData 清理并复核。按一次执行的目标，核实恢复后分别报告原业务结果和恢复结果，不换编号重跑。`
            : 'WRITE_NOT_STARTED · 本次授权未进入变更阶段，请核对账号、设备和初始状态。');
          this.append(runId,{kind:'runner.error',phase:'preflight',message:platform+' · '+reason,
            ...(pending&&{pendingWriteRunId:pending,pendingWritePlatform:platform}),
            ...(pending===runId&&{interruptedWrite:platform})});
        }
        return failures.length>0;
      };
      const finish = async (code, signal) => {
        slot.progress?.close();
        clearInterval(watch);clearTimeout(slot.timer);
        endCapture(this,runId);
        slot.child = null;
        if(slot.guard && await closeGuard(slot.guard))ended='blocked';
        let identityTag;
        if(preflight&&slot.inputDir&&!slot.cancelling&&code===0&&ended==='passed')
          identityTag=readIdentity(slot.inputDir,platform);
        const audit=unattended&&slot.inputDir?deviceAudit(join(slot.inputDir,'actions.jsonl')):undefined;
        if(sequence&&audit)audit.loginRestored=slot.guard?.loginRestored()===true;
        if (slot.inputDir) {
          try { rmSync(slot.inputDir,{recursive:true,force:true}); } catch { diagnostic='人工步骤临时目录清理失败'; }
        }
        try { await runtime?.stop(); }
        catch (error) {
          this.append(runId,{kind:'runner.error',phase:'preflight',message:'设备会话清理失败 '+error.message});
          ended='blocked';
        }
        for (const release of releases) if(release?.()===false){
          this.append(runId,{kind:'runner.error',phase:'preflight',message:apiUnconfirmed});
          ended='blocked';
        }
        suiteLease?.close();
        this.active.delete(runId);
        if(unattended){
          this.recordEvent(runId,{kind:'trip.result',runId,audit,assisted:!!slot.assisted,build:slot.tripBuild,journal:slot.guard?.tripResult(),
            released:!slot.cancelling&&ended!=='blocked',durationMs:Date.now()-started});
        }
        if (!ended && !slot.cancelling) {
          const exit = signal ? `收到信号 ${signal}` : `退出码 ${code}`;
          const reason = `测试运行器提前退出（${exit}），未收到结束事件。`;
          diagnostic = diagnostic ? reason + '\n' + diagnostic : reason;
        }
        if (!ended && diagnostic) this.append(runId, {kind:'runner.error', message:diagnostic});
        let passed = code === 0 && ended === 'passed' && !excluded.size;
        // A successful Playwright exit can still have skipped a whole platform
        // or swallowed a failed assertion. Keep the runner result and evidence,
        // but don't publish a green formal run when its contract wasn't met.
        if (passed && !slot.cancelling && (disposition||purpose==='regression' && !previous &&
            (requiredChecks.length || Object.keys(requiredChecksByProject??{}).length))) {
          try {
            const {acceptance}=readReport(this.db,this.dir,runId,new Map(),undefined,true);
            if(disposition&&!acceptance.retention?.confirmed){
              this.append(runId,{kind:'runner.error',phase:'verification',message:'WRITE_KEEP_UNCONFIRMED · 缺少本轮现状核实回执，不重放写入'});
              passed=false;
            }else if(unattended&&!acceptance.roundTrip?.eligible){
              this.append(runId,{kind:'runner.error',phase:'verification',
                message:'ROUNDTRIP_UNVERIFIED · '+(acceptance.roundTrip?.reasons.join(', ')||'缺少运行证据')});
              passed=false;
            }else if(purpose==='regression'&&!acceptance.allVerified) {
              const missing=Object.entries(acceptance.byProject)
                .filter(([,p])=>p.missingChecks.length||p.missing||!p.passed)
                .map(([project,p])=>project+' · '+(p.missingChecks.join('、')||'缺少用例结果'));
              this.append(runId,{kind:'runner.error',phase:'verification',
                message:acceptance.changedCode?.length?'CODE_CHANGED · 工作进程加载的代码与本轮输入不一致，保留断言结果并独立复验':
                  '验收未完成 · '+(missing.join(' / ').slice(0,800)||'请核对断言、跳过项和数据恢复')});
              passed=false;
            }
          } catch {
            this.append(runId,{kind:'runner.error',phase:'verification',message:'验收证据无法核对'});
            passed=false;
          }
        }
        const infraError = !ended || (!passed && (!attempted || phase==='building'));
        const status = slot.cancelling ? 'cancelled' : passed ? 'passed' : infraError ? 'error' : 'failed';
        if(identityTag&&status==='passed'&&!this.team) {
          try {
            const {acceptance,run,cases}=readReport(this.db,this.dir,runId,new Map(),undefined,true);
            const target=run.targets?.[platform];
            if(acceptance.allVerified&&!acceptance.retried&&cases.length===1&&cases[0].project===platform&&
                target?.state==='installed'&&target.device===options[platform+'Device']&&
                target.appId===(options.appId??options.appIds[platform])){
              const ttl=30*60_000;
              this.#identities.set(runId,{source:sourceConversation,platform,tag:identityTag,expires:Date.now()+ttl,
                target:identityTarget(platform,environment,options)});
              setTimeout(()=>this.#identities.delete(runId),ttl).unref();
            }
          } catch { /* No verifiable receipt. Leave the actual test result intact. */ }
        }
        this.finish(runId, status);
        this.dispatch();
      };
      const diagnostics=new Map();
      const remaining=new Set(Object.keys(plan?.platforms??{}));
      const plannedByProject={};
      const notify=(project,state,released,failure,preflightOnly=false)=>{
        if(slot.cancelling)return;
        const result={project,state,released};
        this.append(runId,{kind:'project.result',...result,...(failure&&{failure}),...(preflightOnly&&{preflightOnly})});
      };
      const launchRunner = (unit,done=finish) => {
        const project=unit?.project;
        const platform=project??(projects.length===1?projects[0]:undefined);
        const env=unit?.env??runnerEnv;
        // Only an isolated, single-attempt debug worker with the assigned
        // driver can accept a navigation request. Never arm a write scope.
        if(assistance&&purpose==='debug'&&!grant&&!plan&&repeat===1&&retries===0&&
          ['ios','android'].includes(platform)&&env.TESTLAB_DEVICE_STATE_DIR&&env['TESTLAB_'+platform.toUpperCase()+'_APP_ID']){
          const key=platform+':'+env[deviceEnv.get(platform)];
          if(slot.deviceIds.includes(key)){
            (slot.navigation??=new Map()).set(platform,{key,scope:binding?.scope});
            env.TESTLAB_NAVIGATION=platform;
          }
        }
        const tickets=codeTicket?[codeTicket]:[];
        if(suiteLease){
          if(realpathSync(info.tests)!==suiteLease.root)throw Error('REUSE_CHANGED · 测试目录已切换');
          tickets.push(suiteLease.ticket);
        }
        let operationScope;
        if(apiLease&&(!project||project==='api')){
          tickets.push(...apiLease.tickets);
          const config=join(cwd,'testlab.environments.json');
          const bytes=readFileSync(config);
          const baseURL=JSON.parse(bytes)[environment]?.baseURL;
          const file=accountFile(this),stamp=accountStamp(file);
          const current=baseURL&&accountFor(this,environment,baseURL,api.name);
          if(!current||current.accountTag!==api.accountTag||current.dataTag!==api.dataTag||this.team?.scope!==binding?.scope)
            throw Error('ACCOUNT_INVALID · 请核对接口账号和环境是否发生变化');
          // The worker uses its own authenticated session. Only arm
          // durable operations when a later MCP readback is also available.
          if(current.authorization&&repeat===1&&!retries&&slot.inputDir){
            const digest=createHash('sha256').update(bytes).digest('hex');
            const context=apiContext(this,environment,sourceConversation,digest,current,api.name);
            slot.apiPermit=join(slot.inputDir,'api-'+randomUUID());
            writeFileSync(slot.apiPermit,'',{flag:'wx',mode:0o600});
            operationScope={root:dirname(this.dir),context,environment,baseURL,cwd,digest,file,stamp,permit:slot.apiPermit,host};
          }
        }
        delete env.TESTLAB_RUN_LEASE;
        const runnerArgs=unit?.args??args;
        if(tickets.length){
          env.TESTLAB_RUN_LEASE=format({owner:process.pid,tickets,operationScope});
          const preload='--import='+new URL('./runner-lease.mjs',import.meta.url).href;
          // Source builds spawn Playwright separately. Pin both processes.
          if(plan)runnerArgs.splice(2,0,preload);
          runnerArgs.unshift(preload);
        }
        const child = spawn(process.execPath, runnerArgs, {
          cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          env: { ...(unit?.env??runnerEnv), TESTLAB_ENV: environment, TESTLAB_RUN_ID: runId, TESTLAB_SKIP_CAPTURE:skipCapture===true||planId?'1':'0', FORCE_COLOR: '0', PLAYWRIGHT_HTML_OPEN: 'never', PLAYWRIGHT_HTML_OUTPUT_DIR: join(output, 'html',project??'') },
        });
        if(!unit)slot.child=child;
        slot.children.add(child);
        const log=text=>{
          if(unit)unit.log=(unit.log+text).slice(-2048);
          else diagnostic=(diagnostic+text).slice(-2048);
        };
        child.stderr.setEncoding('utf8').on('data', log);
        const lines = createInterface({ input: child.stdio[3], crlfDelay: Infinity });
        lines.on('line', line => {
          try {
            const event = JSON.parse(line);
            if(event.kind==='trip.result'||event.kind==='data.kept')return;
            if(event.kind==='run.begin'){
              event.inputDigest=inputs?.digest;
              event.codePinned=slot.codePinned;
              if(inputs){
                event.inputRoot=inputHash(inputRoot);
                if(!slot.recordedInputs){
                  event.inputFiles=Object.fromEntries(inputs.files);
                  event.sharedDigest=inputs.shared;
                  slot.recordedInputs=true;
                }
              }
            }
            if(event.kind==='case.end'){
              event.code=attemptCode(event.loaded,inputs);
              if(event.code.state==='changed'||event.code.incomplete||event.code.overflow)event.proven=false;
              delete event.loaded;
            }
            if(event.kind==='project.result'||event.kind==='run.stepPlans')return;
            if(unit) {
              if(event.kind==='run.begin'){
                plannedByProject[project]=event.plannedByProject?.[project]??event.total;
                Object.assign(event,{total:Object.values(plannedByProject).reduce((a,b)=>a+b,0),plannedByProject,projects,unitProject:project});
              }
              if(event.kind==='run.end'){unit.ended=event.status;return;}
              if(event.kind==='runner.error')event.message=project+' · '+event.message;
              if(event.kind==='case.begin')unit.cases.add(event.caseId);
            }
            if(['source.install','source.failure'].includes(event.kind)&&!remaining.has(event.platform))return;
            if(event.kind==='source.install'&&event.device!==runnerEnv[deviceEnv.get(event.platform)])return;
            if(['source.plan','source.diagnosis'].includes(event.kind))diagnostics.set(event.platform,event.evidence);
            if (!slot.cancelling && ['source.install','source.failure'].includes(event.kind) && remaining.delete(event.platform)) {
              const spec=plan.platforms[event.platform];
              const ios=event.platform==='ios';
              const code=event.kind==='source.install'?'installed':event.code;
              try {rememberBuild({dir:this.dir,team:binding},spec,ios?'simulator':'android',ios?toolchain():process.platform,code,event.scheme??diagnostics.get(event.platform)?.scheme,diagnostics.get(event.platform));} catch {}
            }
            if (event.kind === 'run.end') ended = event.status;
            if (event.kind === 'case.begin') {
              attempted=true;
              event.deviceLabel=safeDeviceLabel(event.deviceLabel,[runnerEnv.TESTLAB_IOS_UDID,runnerEnv.TESTLAB_ANDROID_SERIAL]);
              delete event.deviceKind;
            }
            if (event.kind === 'run.phase' && ['building','running'].includes(event.phase)) {
              phase=event.phase;
              if (!slot.cancelling) mutation(this.db, 'phase').run(phase,runId);
            }
            // The worker supplies evidence, never an actionable notification or release.
            delete event.attention;
            delete event.interruptedWrite;
            delete event.pendingWriteRunId;
            delete event.pendingWritePlatform;
            if(!slot.cancelling&&event.kind==='case.end'&&event.outcome==='unexpected'&&
                event.result==='failed'&&event.helpers?.length&&event.code?.state==='matched'&&slot.watchFailures)event.attention='repair';
            if(!slot.cancelling&&purpose==='regression'){
              if(!unit&&event.kind==='case.end'&&['unexpected','failed'].includes(event.outcome))event.attention??='attempt';
              if(event.kind==='step.end'&&event.evidence?.some?.(e=>e.kind==='observe'&&
                e.data?.kind==='groupCheck'&&['failed','error','blocked'].includes(e.data.value)))event.attention='check';
            }
            if(!['network.state','network.request','device.target'].includes(event.kind))this.append(runId, event);
            if(unit && !unit.failed && event.kind==='case.end' && ['unexpected','failed'].includes(event.outcome)){
              unit.failed=true;
              notify(project,'failed',false,{caseId:event.caseId,attempt:event.attempt,result:event.result});
            }
          } catch { log('Invalid runner event'); }
        });
        child.once('error', error => log(error.message));
        child.once('close', (code,signal)=>{
          slot.children.delete(child);
          done(code,signal);
        });
      };
      // Each independent debug project owns a process, device session and
      // single-use grant. A case failure is actionable before worker teardown,
      // but another run must not claim its resources until teardown completes.
      const runProject=async project=>{
        const signal=slot.controller.signal;
        const record=target=>this.append(runId,{kind:'device.target',...target});
        const error=message=>this.append(runId,{kind:'runner.error',phase:'preflight',message:project+' · '+message});
        const index=project==='api'?deviceIds.length:deviceIds.findIndex(id=>id.startsWith(project+':'));
        const ids=deviceIds.filter((_,i)=>i===index);
        const env={...runnerEnv};
        for(const peer of projects)if(peer!==project){
          delete env['TESTLAB_'+peer.toUpperCase()+'_ACCOUNT'];
          if(deviceEnv.has(peer)){
            delete env[deviceEnv.get(peer)];
            delete env['TESTLAB_'+peer.toUpperCase()+'_APP_ID'];
          }
        }
        if(project!=='ios')delete env.TESTLAB_IOS_XCTESTRUN;
        const selected=args.filter(arg=>!arg.startsWith('--project=')||arg==='--project='+project)
          .map(arg=>arg.startsWith('--workers=')?'--workers=1':arg);
        selected[selected.indexOf('--output')+1]=join(output,'artifacts',project);
        const unit={project,env,args:selected,log:'',cases:new Set()};
        let session,guard,state='blocked',preflightOnly=true;
        try {
          const {phone,android}=await preflightTargets(this,{bindings:bindings.filter(b=>b.platform===project),env,record,signal});
          signal.throwIfAborted();
          if(scopes.has(project)){
            const dir=join(slot.inputDir,project);
            mkdirSync(dir,{mode:0o700});
            guard=await createWriteGuard({runId,environment,storageRoot:dirname(this.dir),targets:env,dir,writeScope:scopes.get(project),
              registeredDevices:{[project]:resolved[project+'Device']}});
            slot.guards.add(guard);
            env.TESTLAB_WRITE_SOCKET=guard.path;
            signal.throwIfAborted();
          }
          if(ids.length){
            env.TESTLAB_DEVICE_SDK=deviceModule(this);
            // The managed module drives the real device, so the kit may probe it with adb.
            env.TESTLAB_ANDROID_PROBES='adb';
            const sdk=await import(env.TESTLAB_DEVICE_SDK);
            session=await startRuntime(sdk,[releases[index]]);
            env.TESTLAB_DEVICE_STATE_DIR=session.stateDir;
            signal.throwIfAborted();
            if(phone)await probeSnapshot(this,{sdk,runtime:session,phone,env,record,signal});
            if(android)await prepareScreen(this,{android,record,signal});
          }
          signal.throwIfAborted();
          if(skipCapture!==true)beginCapture(this,runId,ids,binding?.scope);
          preflightOnly=false;
          const code=await new Promise(resolve=>launchRunner(unit,resolve));
          if(!unit.ended&&!slot.cancelling)error('测试运行器提前退出，未收到结束事件。'+unit.log);
          if(unit.ended)state=code===0&&unit.ended==='passed'&&!unit.failed?'passed':'failed';
        } catch(e) {
          if(!slot.cancelling)error(e.message);
        } finally {
          if(this.network?.platform===project)endCapture(this,runId);
          if(guard && await closeGuard(guard))state='blocked';
          let released=true;
          try {await session?.stop();}
          catch(e){released=false;state='blocked';error('设备会话清理失败 '+e.message);}
          for(const [key,input] of slot.inputs??[])if(unit.cases.has(input.caseId))slot.inputs.delete(key);
          if(releases[index]?.()===false){released=false;state='blocked';error(apiUnconfirmed);}
          if(index>=0)releases[index]=null;
          slot.deviceIds=slot.deviceIds.filter(id=>!ids.includes(id));
          if(slot.grant){
            const omit=map=>Object.fromEntries(Object.entries(map).filter(([p])=>p!==project));
            slot.grant={accountTags:omit(slot.grant.accountTags),dataTags:omit(slot.grant.dataTags)};
          }
          slot.remainingProjects.delete(project);
          notify(project,state,released,undefined,preflightOnly);
          this.dispatch();
        }
        return state;
      };
      const begin = async () => {
        try {
          if(split){
            slot.inputDir=mkdtempSync(join(tmpdir(),'testlab-wait-'));
            runnerEnv.TESTLAB_INPUT_DIR=slot.inputDir;
            slot.permit=join(slot.inputDir,'actions.permit');
            writeFileSync(slot.permit,'',{flag:'wx',mode:0o600});
            runnerEnv.TESTLAB_ACTION_PERMIT=slot.permit;
            const results=await Promise.allSettled(projects.map(runProject));
            for(const result of results)if(result.status==='rejected')
              this.append(runId,{kind:'runner.error',message:result.reason.message});
            ended=slot.cancelling?'interrupted':results.every(r=>r.value==='passed')?'passed':'failed';
            this.append(runId,{kind:'run.end',status:ended,durationMs:Date.now()-started});
            const reports=projects.filter(p=>existsSync(join(output,'html',p,'index.html')));
            if(reports.length)writeFileSync(join(output,'html','index.html'),
              '<!doctype html><meta charset="utf-8"><title>Playwright</title>'+reports.map(p=>'<p><a href="./'+p+'/index.html">'+p+'</a></p>').join(''),{mode:0o600});
            return finish(ended==='passed'?0:1);
          }
          const record=target=>this.append(runId,{kind:'device.target',...target});
          const signal=slot.controller.signal;
          const ready={};
          const inspectGroup=async group=>{
            if(!group.length)return;
            try {
              const checked=await preflightTargets(this,{bindings:group,env:runnerEnv,plan,record,signal});
              if(checked.phone)ready.phone=checked.phone;
              if(checked.android)ready.android=checked.android;
            } catch(error){block(group[0].platform,error);}
          };
          if(isolated)await Promise.all(bindings.map(binding=>inspectGroup([binding])));
          else if(bindings.length)await inspectGroup(bindings);
          const {phone,android}=ready;
          if(unattended)slot.tripBuild=verifyTarget(android?.evidence,priorTrip,inputs?.digest);
          if(sequence){
            if(android.evidence.version!==sequence.version||String(android.evidence.build)!==sequence.build)
              throw Error('ROUNDTRIP_BUILD · 已安装版本与本机测试账号配置不一致，未切换登录');
            runnerEnv.TESTLAB_ACCOUNT_SEQUENCE='1';
          }
          if(excluded.size===projects.length){ended='blocked';return finish(1);}
          if(slot.cancelling)return finish();
          // A validated catalog click can wait for an on-device action. Only
          // a conversation may send replies via inputEvent / run_input.
          const interactive = sourceConversation || (userGesture === true && catalogLaunch === true);
          if (interactive || grant?.currentAccount) {
            slot.inputDir=mkdtempSync(join(tmpdir(),'testlab-wait-'));
            if(interactive)runnerEnv.TESTLAB_INPUT_DIR=slot.inputDir;
            if(grant) {
              if(identity&&this.#identity(identityId,sourceConversation)!==identity)throw identityError();
              slot.permit=join(slot.inputDir,'actions.permit');
              writeFileSync(slot.permit,'',{flag:'wx',mode:0o600});
              runnerEnv.TESTLAB_ACTION_PERMIT=slot.permit;
              if(grant.original)runnerEnv.TESTLAB_TRIP_RECOVERY='1';
              if(unattended){
                runnerEnv.TESTLAB_TRIP_AUDIT=slot.inputDir;
                slot.progress=tripProgress(()=>{
                  if(this.active.get(runId)!==slot||slot.cancelling)return;
                  try{
                    this.append(runId,{kind:'runner.error',phase:'execution',
                      message:'ROUNDTRIP_DEADLINE · 无人值守运行持续无新业务或恢复记录，系统已发起停止。按原运行核对未执行项和数据状态。'});
                  }finally{this.cancel(runId);}
                });
              }
              const checks=purpose==='regression'&&projects.length===1?[...requiredChecks,...(requiredChecksByProject?.[projects[0]]??[])]:[];
              slot.guard=await createWriteGuard({runId,environment,storageRoot:dirname(this.dir),targets:runnerEnv,dir:slot.inputDir,writeScope:grant,excluded,dailySeries:!!daily,
                registeredDevices:{android:resolved.androidDevice,ios:resolved.iosDevice},
                tripOptions:{checks,batch:stability,strict:unattended,prior:priorTrip,progress:slot.progress},sequence});
              slot.guards.add(slot.guard);
              for(const platform of slot.guard.unavailable)excluded.add(platform);
              runnerEnv.TESTLAB_WRITE_SOCKET=slot.guard.path;
              if(slot.cancelling)return finish();
            }
          }
          if(slot.cancelling)return finish();
          if(excluded.size===projects.length){ended='blocked';return finish(1);}
          if (deviceIds.length) {
            runnerEnv.TESTLAB_DEVICE_SDK = deviceModule(this);
            runnerEnv.TESTLAB_ANDROID_PROBES = 'adb';
            const sdk=await import(runnerEnv.TESTLAB_DEVICE_SDK);
            runtime = await startRuntime(sdk,releases.slice(0,deviceIds.length));
            runnerEnv.TESTLAB_DEVICE_STATE_DIR = runtime.stateDir;
            signal.throwIfAborted();
            if(!excluded.has('ios')) {
              try {await probeSnapshot(this,{sdk,runtime,phone,env:runnerEnv,record,signal});}
              catch(error){block('ios',error);}
            }
          }
          if (slot.cancelling) return finish();
          if(android&&!excluded.has('android')) {
            try {await prepareScreen(this,{android,record,signal});}
            catch(error){block('android',error);}
          }
          if(excluded.size===projects.length){ended='blocked';return finish(1);}
          for(const platform of excluded) {
            args.splice(args.indexOf('--project='+platform),1);
            delete runnerEnv[deviceEnv.get(platform)];
            delete runnerEnv['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
            delete runnerEnv['TESTLAB_'+platform.toUpperCase()+'_ACCOUNT'];
          }
          if(!planId&&skipCapture!==true)beginCapture(this,runId,deviceIds.filter(id=>!excluded.has(id.split(':')[0])),binding?.scope);
          launchRunner();
        } catch (error) {
          if(!slot.cancelling)this.append(runId,{kind:'runner.error',phase:'preflight',message:error.message});
          ended='blocked';
          return finish(1);
        }
      };
      void begin();
    };
    const job = {deviceIds, grant, host, launch, incremental, suiteLease, resolving:pending.length > 0,
      predecessor:repair?.ref.originalRunId};
    this.waiting.set(runId, job);
    if (job.resolving) {
      this.onlineSimulators(pending.map(d=>d.platform)).then(live => {
        if (!this.waiting.has(runId)) return; // Cancelled during discovery.
        for (const entry of pending) {
          const {platform,key,kind,registered}=entry;
          const matches = live.filter(d => d.kind === kind && registered.has(`${d.platform}:${d.id}`));
          const serial = platform === 'ios' ? matches[0]?.id : matches[0]?.serial;
          if (matches.length > 1) throw Error(`DEVICE_NOT_SELECTED · ${platformLabels[platform]} 有多台已登记的模拟器在线，请指定 ${platform}Device`);
          if (!serial) throw Error(`DEVICE_OFFLINE · 请先启动已登记的 ${platformLabels[platform]} 模拟器`);
          entry.resolved=matches[0].id;
          if(this.network?.key===platform+':'+matches[0].id)this.network.serial=serial;
          targets[key] = serial;
          deviceIds.push(`${platform}:${serial}`);
        }
        job.resolving = false;
        this.dispatch();
      }).catch(error => {
        if (!this.dropQueued(runId)) return;
        this.append(runId,{kind:'runner.error',phase:'preflight',message:error.message});
        this.finish(runId,'error');
        this.dispatch();
      });
    }
    this.dispatch();
    return receipt(runId,this.row(runId).state,false);
  }

  dropQueued(id) {
    this.waiting.get(id)?.suiteLease?.close();
    return this.waiting.delete(id);
  }

  cancelQueued(id) {
    const write=this.waiting.get(id)?.grant?.mode==='write';
    if(!this.dropQueued(id))return false;
    if(write)this.recordEvent(id,{kind:'run.cancelledQueued'});
    this.finish(id,'cancelled');
    return true;
  }

  dispatch() {
    clearTimeout(this.queueTimer);
    this.queueTimer = null;
    const reserved = new Set();
    for (const [id, job] of this.waiting) {
      if (Number.isSafeInteger(job.host) && job.host > 1 && !alive(job.host) && (job.predecessor||!this.background())) {
        this.cancelQueued(id);
        continue;
      }
      // Even without a device lock (API), wait for teardown and the final
      // assertion set. Do not reserve capacity or delay independent jobs.
      if(job.predecessor){
        if(this.active.has(job.predecessor))continue;
        if(this.row(job.predecessor).state!=='failed'){
          this.cancelQueued(id);
          continue;
        }
      }
      if (this.active.size >= this.capacity) break;
      if (job.resolving || job.deviceIds.some(device => reserved.has(device))) {
        job.deviceIds.forEach(device => reserved.add(device));
        continue;
      }
      const releases=[];
      try {
        for (const device of job.deviceIds) {
          const split=device.indexOf(':');
          releases.push(lockDevice(this,device.slice(0,split),device.slice(split+1)));
        }
        job.launch(releases);
      } catch (error) {
        for (const release of releases) release();
        if (error.code==='DEVICE_BUSY') {
          job.busy=true;
          job.deviceIds.forEach(device => reserved.add(device));
          continue;
        }
        this.append(id,{kind:'runner.error',phase:'preflight',message:error.message});
        this.dropQueued(id);
        this.finish(id,'error');
        continue;
      }
      this.waiting.delete(id);
    }
    if (this.waiting.size) this.queueTimer=setTimeout(()=>this.dispatch(),500);
  }

  purge(runId) {
    const row = this.row(runId);
    if (archived(this.db,runId)) throw Error('详细记录已清理');
    if (kept(this.db,runId)) throw Error('请先取消保留');
    if (!terminal.has(row.state)) throw Error('运行结束后可以删除附件');
    const output = join(realpathSync(this.dir),row.id);
    if (existsSync(output)) {
      if (realpathSync(output) !== output) throw Error('附件目录已变化');
      for (const name of ['artifacts','html']) rmSync(join(output,name),{recursive:true,force:true});
    }
    mutation(this.db, 'purge').run(row.id);
    mutation(this.db, 'purgeLog').run(row.id);
    this.changes.emit('team-sync',row.id);
    return {runId:row.id,purged:true};
  }

  deleteDiagnosis({runId,id}, gesture) {
    if (gesture !== true) throw Error('请在运行报告里确认删除诊断');
    if (typeof runId !== 'string' || !runId || typeof id !== 'string' || !id) throw Error('无效的诊断标识');
    const binding = JSON.parse(this.row(runId).params).team;
    if (binding?.scope !== this.team?.scope) throw Error('RUN_NOT_FOUND');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!mutation(this.db,'deleteDiagnosis').run(runId,id).changes) throw Error('诊断不存在，请刷新报告');
      // Preserve the original request parameters and count only successful team deletions.
      if (binding) mutation(this.db,'countDiagnosisDeletion').run(runId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.changes.emit('team-sync',runId);
    return {runId,id,deleted:true};
  }

  saveDiagnosis({runId, caseId, category, issueKey, verified, inferred = [], missing = []}, sourceConversation) {
    if(JSON.parse(this.row(runId).params).team?.scope!==this.team?.scope)throw Error('RUN_NOT_FOUND');
    if (archived(this.db,runId)) throw Error("详细记录已清理");
    if (!['product','test','environment','data','flaky','unknown'].includes(category)) throw Error('无效的诊断分类');
    if(issueKey!==undefined&&(typeof issueKey!=='string'||!/^[a-z][a-z0-9_-]{0,38}$/.test(issueKey)))
      throw Error('issueKey 须以小写字母开头，最多 39 个小写字母、数字、下划线或连字符');
    const sections = [verified, inferred, missing];
    if (sections.some(items => !Array.isArray(items) || items.length > 12 ||
        items.some(text => typeof text !== 'string' || !text.trim() || text.length > 1000)) ||
        sections.every(items => !items.length)) throw Error('诊断需要有效的证据或说明');
    if (caseId !== undefined && !this.report(runId).cases.some(item => item.caseId === caseId)) throw Error('用例不属于这次运行');
    const id = randomUUID();
    const body = {id, caseId, category, issueKey, verified, inferred, missing, sourceConversation, at:new Date().toISOString()};
    mutation(this.db, 'diagnose').run(id, runId, JSON.stringify(body));
    this.changes.emit('team-sync',runId);
    return {id, runId, diagnosisReview:diagnosisReview(readDiagnoses(this.db,runId))};
  }

  artifact(runId, id) {
    // Exploration images require the owning trace and team check in explore_status.
    if(typeof runId!=='string'||runId.startsWith('explore:'))throw Error('ARTIFACT_NOT_FOUND');
    const row = this.db.prepare(`SELECT mime,bytes FROM artifacts WHERE run=:run AND id=COALESCE(
      (SELECT json_extract(body,'$.blobId') FROM events WHERE run=:run AND json_extract(body,'$.kind')='artifact'
       AND json_extract(body,'$.artifactId')=:id LIMIT 1),:id)`).get({run:runId,id});
    if (!row) throw Error('ARTIFACT_NOT_FOUND');
    return {contentType:row.mime, purged:row.bytes===null, body:row.bytes && Buffer.from(row.bytes).toString('base64')};
  }

  // An image block never falls back to sending raw base64 as model text.
  artifactFrame(runId,id,source) {
    if(typeof source!=='string'||!source||typeof runId!=='string'||typeof id!=='string'||
      !this.db.prepare(`SELECT 1 FROM run_origins o JOIN runs r ON r.id=o.run
        WHERE r.id=? AND o.conversation=? AND json_extract(r.params,'$.team.scope') IS ?`)
        .get(runId,source,this.team?.scope??null))return;
    let image;
    try {image=this.artifact(runId,id);}
    catch(error){if(error.message==='ARTIFACT_NOT_FOUND')return;throw error;}
    if(!image.body||Buffer.byteLength(image.body,'base64')>2*1024*1024)return;
    if(image.contentType==='image/png'?image.body.startsWith('iVBORw0KGgo'):
      image.contentType==='image/jpeg'&&image.body.startsWith('/9j/'))
      return {type:'image',mimeType:image.contentType,data:image.body};
  }

  append(id, event) {
    // Only the service can issue receipts. Runner events cannot forge them.
    if (event.kind==='assist.receipt'||event.kind==='run.cancelledQueued') return;
    if((event.kind==='runner.error'||event.kind==='source.failure')&&this.active.get(id)?.formalWatch)event.attention='error';
    if (event.kind==='user.wait'||event.kind==='assist.wait') {
      const slot=this.active.get(id);
      if(slot)slot.assisted=true;
      return this.inputEvent(id,event);
    }
    if (event.kind === 'artifact') {
      if (!['image/png','image/jpeg','text/plain'].includes(event.contentType) || typeof event.body !== 'string' || event.body.length > 2800000) return;
      const bytes=Buffer.from(event.body,'base64');
      if (!bytes.length || bytes.length > 2*1024*1024) return;
      // Keep distinct logical owners even when several steps saw the same frame.
      const artifactId=randomUUID();
      const slot=this.active.get(id);
      const images=slot && event.contentType.startsWith('image/') && (slot.images??=new Map());
      const digest=images && event.contentType+':'+createHash('sha256').update(bytes).digest('hex');
      const blobId=images && images.get(digest);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (!blobId) mutation(this.db, 'artifact').run(artifactId,id,event.contentType,bytes,Date.now()+14*86400000);
        const {body,blobId:ignored, ...metadata}=event;
        this.recordEvent(id,{...metadata,artifactId,...(blobId && {blobId}),bytes:bytes.length});
        this.db.exec('COMMIT');
        if (images && !blobId) images.set(digest,artifactId);
      } catch(error) { this.db.exec('ROLLBACK'); throw error; }
    } else this.recordEvent(id,event);
    this.changes.emit(id);
    if(event.attention||event.kind==='project.result')this.changes.emit('project:'+id);
  }

  recordEvent(id,event) {
    mutation(this.db, 'event')
      .run(id, new Date().toISOString(), format(event), id);
    this.inputEvent(id,event);
  }

  finish(id, state) {
    const now=Date.now();
    if(mutation(this.db, 'finish').run(state, new Date(now).toISOString(), id).changes)
      mutation(this.db,'expiryForRun').run(now+policy(this).files*86400000,id);
    this.changes.emit(id);
    this.active.get(id)?.inputs?.clear();
    this.changes.emit('complete:' + id);
    this.changes.emit('team-sync',id);
    this.changes.emit('finished');
  }

  queueReason(runId) {
    const job=this.waiting.get(runId);
    if (!job) return;
    // Never enumerate devices or start a simulator while reporting queue progress.
    // The scheduler owns the serials. Only show a registered name to the user.
    for (const key of job.deviceIds) {
      const split=key.indexOf(':');
      const platform=key.slice(0,split);
      const lease=exploring(this,platform,key.slice(split+1));
      const holder=[...this.active.entries()].find(([,slot])=>slot.deviceIds?.includes(key));
      if (!lease && !holder) continue;
      const row=this.db.prepare("SELECT json_extract(model, '$.name') AS name FROM devices WHERE key=? AND json_valid(model)").get(key);
      const label=lease?.deviceName || row?.name || (platformLabels[platform]??platform)+' 设备';
      if (lease) {
        const left=Math.max(0,Math.ceil((lease.expires-Date.now())/1000));
        const time=[Math.floor(left/60),left%60].map(n=>String(n).padStart(2,'0')).join(':');
        return label+' 正在用于探索'+(left>0?'，租约 '+time+' 后到期。':'，等待设备释放。');
      }
      return label+' 正被运行 '+holder[0].slice(0,8)+' 占用，等待设备释放。';
    }
    if (this.active.size>=this.capacity) return '已达到并发上限，等待可用的运行名额。';
    if (job.busy) return '目标设备已被占用，正在等待设备释放。';
  }

  progress(runId) {
    const row=this.row(runId);
    if (terminal.has(row.state)) {
      this.progressCache.delete(runId);
      return {runId,state:row.state};
    }
    const params=JSON.parse(row.params);
    const snapshot=this.progressCache.get(runId) ?? {
      checks:observedChecks(params),
      cursor:0, cases:new Map(), active:new Map(), builds:new Map(), targets:{}, plans:new Map(), planned:0, plannedByProject:{}
    };
    for(const {seq,body} of this.db.prepare('SELECT seq,body FROM events WHERE run=? AND seq>? ORDER BY seq').iterate(runId,snapshot.cursor)){
      const e=JSON.parse(body);
      snapshot.cursor=seq;
      snapshot.checks?.accept(e);
      projectPlans(snapshot.plans,e);
      if(e.kind==='device.target')recordTarget(snapshot.targets,e);
      if(e.kind==='project.result' && e.released)(snapshot.projectStates??={})[e.project]=e.state;
      if(e.kind==='run.begin'){
        snapshot.planned=e.total;
        snapshot.plannedByProject=e.plannedByProject??{};
      }
      if(e.kind==='run.phase') snapshot.phaseTitle=e.title;
      if(e.kind==='source.install'){
        const {platform,revision,commit,repository}=e;
        snapshot.builds.set(platform,{platform,revision,commit,repository});
      }
      if(e.caseId) projectLiveCase(snapshot,e);
    }
    this.progressCache.set(runId,snapshot);
    if(this.progressCache.size>64) this.progressCache.delete(this.progressCache.keys().next().value);
    const {cursor,planned,plannedByProject}=snapshot;
    const phaseTitle=this.queueReason(runId) ?? snapshot.phaseTitle;
    const cases=[...snapshot.cases.values()];
    const summary={total:cases.length,passed:0,failed:0};
    for(const item of cases) if(item.result==='passed'||item.result==='failed') summary[item.result]++;
    const {projects,grep,environment,source,purpose='regression',planTitle}=params;
    const installed = source && {app:source.app,revision:source.revision,commit:source.commit,builds:[...snapshot.builds.values()]};
    const queuePosition=[...this.waiting.keys()].indexOf(runId)+1 || null;
    return {runId,state:row.state,nextSeq:cursor,progress:{planned,plannedByProject,...(snapshot.checks&&{checkProgress:snapshot.checks.summary()}),...pendingPlans(snapshot.plans,snapshot.cases),...(snapshot.projectStates&&{projectStates:snapshot.projectStates}),phaseTitle,queuePosition,summary,cases,
      run:{runId,state:row.state,projects,environment,startedAt:row.started,purpose,title:runTitle({projects,grep,planTitle,purpose}),
        ...(installed && {source:installed})}}};
  }

  // A case can wait twice in the same step. Only pair adjacent attachment
  // siblings, ignoring concurrent cases, never a screenshot from an earlier wait.
  waitArtifact(runId,event,parent,frame,cursor){
    if(frame?.stepId!==parent||frame.name!==`等待现场.${frame.contentType==='image/png'?'png':'jpg'}`)return;
    const previous=this.db.prepare(`SELECT body FROM events WHERE run=? AND seq<?
      AND json_extract(body,'$.caseId')=? ORDER BY seq DESC LIMIT 4`)
      .all(runId,cursor,event.caseId).map(({body})=>JSON.parse(body));
    if(event.kind==='step.end'){
      const [start,end,,imageStart]=previous;
      if(start?.kind!=='step.begin'||start.stepId!==event.stepId||start.category!=='test.attach'||start.parentId!==parent||
        end?.kind!=='step.end'||end.evidenceStepId!==parent||end.error||end.skipped||end.evidence||
        imageStart?.kind!=='step.begin'||imageStart.stepId!==end.stepId||imageStart.category!=='test.attach'||imageStart.parentId!==parent||
        previous.some(e=>(e.attempt??0)!==(event.attempt??0)))return;
    }
    const image=previous[event.kind==='step.end'?2:0];
    if(image?.kind==='artifact'&&image.artifactId===frame.id&&(image.attempt??0)===(event.attempt??0))return frame.id;
  }

  // Playwright sends attachments on step.end and replays them as observe at
  // case end. Accept only a live parent, never infer a gesture or an answer.
  observeWait(runId,slot,event){
    const {kind,caseId,attempt=0,stepId}=event;
    const facts=kind==='step.end'&&Array.isArray(event.evidence)?event.evidence:
      kind==='observe'?[event]:[];
    const signal=facts.find(f=>f?.kind==='observe'&&pageSignalAdvice(f.data,'sampling'))?.data;
    const decision=signal??facts.find(f=>f?.kind==='observe'&&f.data?.kind==='pageDecision')?.data;
    // Separate budgets: a status hint cannot consume the paired image review.
    for(const reviews of [slot.waitReviews,slot.signalReviews]){
      if(!reviews?.size)continue;
      for(const [project,item] of reviews){
        if(!item)continue;
        const ended=kind==='run.end'||kind==='runner.error'||kind==='project.result'&&project===event.project;
        const advanced=caseId===item.caseId&&(kind==='case.begin'||attempt===item.attempt&&(
          ['case.end','user.wait','assist.wait','check'].includes(kind)||
          kind==='step.begin'&&event.category==='test.step'||
          kind==='step.end'&&(stepId===item.stepId||event.error||event.attention)||
          facts.some(f=>f?.kind==='check'||['pageWait','pageSignal'].includes(f?.data?.kind)&&f.data.phase==='timeout')));
        if(ended||advanced||item.expires<=Date.now())reviews.set(project,null);
      }
    }
    const key=signal?'signalReviews':'waitReviews';
    if(!decision||(!signal&&(decision.intent!=='wait'||decision.reason!=='undeclared'||decision.route!=='viewport'||
       decision.candidates!==0))||event.error||event.skipped||event.attention||slot.inputs?.size||
       slot[key]?.has(event.project)||slot[key]?.size===2||
       !Number.isSafeInteger(decision.frames)||decision.frames<4||decision.frames>1000000||
       !Number.isSafeInteger(decision.remainingMs)||decision.remainingMs<5000||decision.remainingMs>(signal?120000:300000))return;
    this.progress(runId);
    const snapshot=this.progressCache.get(runId),live=snapshot?.active.get(caseId);
    if(!live||live.attempt!==attempt)return;
    const parent=kind==='step.end'?event.evidenceStepId:stepId??(live.steps.size===1?live.steps.keys().next().value:undefined);
    if(!parent||!live.steps.has(parent))return;
    const current=snapshot.cases.get(caseId),project=current?.project;
    if(!['android','ios'].includes(project)||event.project!==undefined&&event.project!==project||
       slot[key]?.has(project)||snapshot.projectStates?.[project])return;
    const {frames,remainingMs}=decision;
    const detail=signal?{page:signal.value,route:signal.route,advice:pageSignalAdvice(signal,'sampling')}:
      {artifactId:this.waitArtifact(runId,event,parent,current.frames?.at(-1),snapshot.cursor)};
    (slot[key]??=new Map()).set(project,{caseId,attempt,stepId:parent,seq:snapshot.cursor,frames,remainingMs,
      ...detail,expires:Date.now()+Math.min(15000,remainingMs-1000)});
    this.changes.emit('project:'+runId);
  }

  // Runner notifications are transient, scoped to one run and never part of a report.
  inputEvent(runId,event) {
    const slot=this.active.get(runId);
    if (!slot?.sourceConversation || slot.cancelling) return;
    if(slot.assistance===true)this.observeWait(runId,slot,event);
    const {caseId,attempt=0,stepId,kind}=event;
    if(slot.assistanceChecks?.size)this.observeAssistance(runId,slot,event);
    if(kind==='assist.wait'){
      const {token,id,deadlineAt,label,rule,observed,options,action,claim}=event.data??{};
      if(claim!==undefined){
        // The worker must come back through the live reporter after checking
        // the page. A delivered choice alone cannot dispatch a gesture.
        const item=slot.inputs?.get(token);
        if(!item||item.assistance?.action!=='scroll'||item.receipt!=='delivered'||item.option!==claim||
          !Number.isInteger(claim)||claim<0||item.caseId!==caseId||item.attempt!==attempt||item.stepId!==stepId||
          slot.assistanceChecks?.get(id)!==item||!this.navigationLive(slot,item))return;
        const file=join(slot.inputDir,'navigate-'+token);
        const expires=Math.min(item.deadlineAt,Date.now()+5000);
        this.recordAssistance(runId,item,'armed');
        item.permit=file;
        const host=Number.isSafeInteger(slot.host)&&slot.host>1?slot.host:undefined;
        writeFileSync(file+'.tmp',format({pid:process.pid,host,expires,claim}),{flag:'wx',mode:0o600});
        renameSync(file+'.tmp',file);
        return;
      }
      if(!slot.assistance||!slot.inputDir||!stepId||typeof token!=='string'||!/^[a-f0-9-]{36}$/.test(token)||
        slot.assistanceTokens?.has(token)||(id!==undefined&&(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id)||slot.assistanceIds?.has(id)))||
        slot.inputs?.has(token)||!Number.isSafeInteger(deadlineAt)||deadlineAt<=Date.now()||deadlineAt>Date.now()+300000||
        !Array.isArray(options)||!options.length||options.length>8||new Set(options).size!==options.length||
        ![label,rule,observed,...options].every(s=>typeof s==='string'&&s.trim()&&s.length<=180))return;
      this.progress(runId);
      const snapshot=this.progressCache.get(runId),live=snapshot?.active.get(caseId);
      if(!live||live.attempt!==attempt||!live.steps.has(stepId))return;
      const project=snapshot.cases.get(caseId)?.project;
      const assistance={request:randomUUID(),caseId,attempt,stepId,project,deadlineAt,label,rule,observed,options};
      const item={caseId,attempt,stepId,deadlineAt,assistance};
      // Pin only this invocation's paired attachment. A screenshot at step
      // end, an earlier retry or the latest frame on another phone is unrelated.
      if(id&&event.data.entryFrame===true&&action===undefined&&['android','ios'].includes(project)){
        const frame=snapshot.cases.get(caseId).frames?.at(-1);
        if(frame?.stepId===stepId&&frame.name===`entry-${id}.${frame.contentType==='image/png'?'png':'jpg'}`)
          item.frameId=frame.id;
      }
      if(action!==undefined){
        if(action!=='scroll'||!id||attempt!==0||!this.navigationLive(slot,item)||
          !options.every(o=>['up','down','left','right'].includes(o)))return;
        assistance.action=action;
      }
      this.recordAssistance(runId,item,'pending');
      (slot.assistanceTokens??=new Set()).add(token);
      (slot.inputs??=new Map()).set(token,item);
      // Older kits omit the prerequisite invocation ID. Never correlate by
      // title, step order or a later successful test in that case.
      if(id){
        (slot.assistanceIds??=new Set()).add(id);
        (slot.assistanceChecks??=new Map()).set(id,item);
      }
    } else if (kind==='user.wait') {
      const {token,question,deadlineAt,revision,state}=event.data ?? {};
      if (!slot.inputDir || typeof token!=='string' || !/^[a-f0-9-]{36}$/.test(token) || !stepId) return;
      const current=slot.inputs?.get(token);
      if (current) {
        if (current.caseId!==caseId || current.attempt!==attempt || current.stepId!==stepId
          || current.state!=='checking' || revision!==current.revision
          || !['paused','pending'].includes(state)) return;
        current.state=state;
      } else {
        if (typeof question!=='string' || !question.trim() || question.length>180 ||
            !Number.isSafeInteger(deadlineAt) || deadlineAt<=Date.now() || deadlineAt>Date.now()+300000) return;
        // An attachment can arrive after the owning step has finished or retried.
        this.progress(runId);
        const live=this.progressCache.get(runId)?.active.get(caseId);
        if (!live || live.attempt!==attempt || !live.steps.has(stepId)) return;
        (slot.inputs??=new Map()).set(token,{token,question,deadlineAt,caseId,attempt,stepId,revision:0,state:'pending'});
      }
    } else if (slot.inputs?.size && ['step.end','case.end','case.begin'].includes(kind)) {
      const count=slot.inputs.size;
      for (const [key,item] of slot.inputs) {
        if (item.caseId===caseId && (kind==='case.begin' || (item.attempt===attempt &&
          (kind==='case.end' || item.stepId===stepId)))) {
          slot.inputs.delete(key);
          if(item.permit)rmSync(item.permit,{force:true});
        }
      }
      if (count===slot.inputs.size) return;
    } else return;
    this.changes.emit('input:'+runId);
  }

  navigationLive(slot,item){
    const target=slot.navigation?.get(item.assistance.project);
    return target&&target.scope===this.team?.scope&&slot.deviceIds.includes(target.key)&&!slot.cancelling&&Date.now()<item.deadlineAt&&
      (!Number.isSafeInteger(slot.host)||slot.host<=1||alive(slot.host));
  }

  // Persist only the correlation digest, scope and outcome. The token, free
  // text and candidate list never enter the receipt or the event feed.
  recordAssistance(runId,item,state){
    const {request,caseId,attempt,stepId,project,deadlineAt,action}=item.assistance;
    const key=createHash('sha256').update(request).digest('hex');
    const body={kind:'assist.receipt',key,state,scope:{caseId,attempt,stepId,project,deadlineAt,action},option:item.option,
      ...(item.frameOffered&&{frameOffered:true})};
    mutation(this.db,'event').run(runId,new Date().toISOString(),format(body),runId);
    item.receipt=state;
  }

  observeAssistance(runId,slot,event){
    const {kind,caseId,attempt=0}=event;
    if(kind==='case.end'||kind==='case.begin'){
      for(const [id,item] of slot.assistanceChecks){
        if(caseId===item.caseId&&(kind==='case.begin'||attempt===item.attempt))slot.assistanceChecks.delete(id);
      }
      return;
    }
    // step.end has live attachment evidence. The reporter repeats it on
    // test end. Accept only a matching confirmation after actual delivery.
    const records=kind==='step.end'?event.evidence:kind==='observe'?[event]:undefined;
    if(!Array.isArray(records))return;
    for(const record of records){
      const fact=record?.data;
      if(record?.kind!=='observe'||fact?.kind!=='prerequisite')continue;
      const item=slot.assistanceChecks.get(fact.id);
      if(!item||item.caseId!==caseId||item.attempt!==attempt||!Number.isSafeInteger(fact.seq))continue;
      if(fact.value==='blocked'){
        this.recordAssistance(runId,item,item.option===-1?'declined':fact.reason==='timeout'?'expired':'blocked');
      }else if(fact.phase==='assist'&&fact.value==='delivered'&&item.delivered&&item.option>=0){
        if(item.receipt===(item.assistance.action?'armed':'delivered')){
          this.recordAssistance(runId,item,'verifying');
          item.ackSeq=fact.seq;
        }
        continue;
      }else if(fact.phase==='verify'&&fact.value==='ready'&&item.receipt==='verifying'&&fact.seq>item.ackSeq){
        this.recordAssistance(runId,item,'verified');
      }else continue;
      slot.assistanceChecks.delete(fact.id);
    }
  }

  // Resolve on the live single-run response only. No bytes or frame lookup
  // keys in durable receipts, multi-run notifications or resumed background reads.
  assistanceFrame(runId,request,source,offer=false){
    const slot=this.active.get(runId);
    if(!source||slot?.sourceConversation!==source||!slot.assistance||slot.cancelling||typeof request!=='string')return;
    const item=[...(slot.inputs?.values()??[])].find(i=>i.assistance?.request===request);
    if(!item?.frameId||item.delivered||item.receipt!=='pending'||item.deadlineAt<=Date.now())return;
    const run=this.row(runId);
    if(terminal.has(run.state))return;
    const frame=this.artifactFrame(runId,item.frameId,source);
    if(!frame||item.deadlineAt<=Date.now())return;
    // This only proves that MCP assembled an image response. A model may
    // still disconnect or receive text only. Keep the reply state pending.
    if(offer&&!item.frameOffered){
      item.frameOffered=true;
      this.recordAssistance(runId,item,'pending');
    }
    return frame;
  }

  assistanceReceipt(runId,request,source){
    if(!source||typeof request!=='string'||!/^[a-f0-9-]{36}$/.test(request)||
       this.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId)?.conversation!==source)
      throw Error('ASSISTANCE_UNAVAILABLE');
    const key=createHash('sha256').update(request).digest('hex');
    const row=this.db.prepare(`SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='assist.receipt'
      AND json_extract(body,'$.key')=? ORDER BY seq DESC LIMIT 1`).get(runId,key);
    if(!row)throw Error('ASSISTANCE_UNAVAILABLE');
    const {scope,state,option}=JSON.parse(row.body);
    const run=this.row(runId),slot=this.active.get(runId);
    let result=state;
    if(state==='pending'){
      const live=slot?.sourceConversation===source&&!slot.cancelling&&
        [...(slot.inputs?.values()??[])].some(item=>item.assistance?.request===request&&!item.delivered);
      if(!live||terminal.has(run.state))result='closed';
      else if(scope.deadlineAt<=Date.now())result='expired';
    }else if(state==='sending'||(['delivered','armed','verifying'].includes(state)&&
      (terminal.has(run.state)||!slot||slot.cancelling||scope.deadlineAt<=Date.now()))){
      result='unconfirmed';
    }
    return {runId,state:run.state,assistanceReceipt:{request,...scope,state:result,option}};
  }

  // A suggestion is scoped to one live attempt. No instructions, paths or
  // arbitrary values cross back into the worker, only a checked index.
  replyAssistance({runId,request,option},source,action){
    const slot=this.active.get(runId);
    if(!source||slot?.sourceConversation!==source||!slot.assistance||slot.cancelling||typeof request!=='string')
      throw Error('ASSISTANCE_UNAVAILABLE');
    const match=[...(slot.inputs??[])].find(([,i])=>i.assistance?.request===request);
    if(!match||match[1].deadlineAt<=Date.now()||match[1].delivered||match[1].receipt!=='pending')throw Error('ASSISTANCE_EXPIRED');
    const [token,item]=match;
    if(action!==(option===-1?undefined:item.assistance.action))throw Error('ASSISTANCE_ACTION');
    if(action&&!this.navigationLive(slot,item))throw Error('ASSISTANCE_EXPIRED');
    if(!Number.isInteger(option)||option< -1||option>=item.assistance.options.length)throw Error('ASSISTANCE_OPTION');
    const file=join(slot.inputDir,'assist-'+token),temp=file+'.'+randomUUID();
    try {
      writeFileSync(temp,JSON.stringify({option,action}),{mode:0o600,flag:'wx'});
      if(item.deadlineAt<=Date.now())throw Error('ASSISTANCE_EXPIRED');
      item.option=option;
      // If the process dies on either side of rename, a later query must
      // never infer that sending failed, or trigger another dispatch.
      this.recordAssistance(runId,item,'sending');
      item.delivered=true;
      if(item.deadlineAt<=Date.now()){
        this.recordAssistance(runId,item,'expired');
        throw Error('ASSISTANCE_EXPIRED');
      }
      renameSync(temp,file);
      this.recordAssistance(runId,item,'delivered');
    } finally {rmSync(temp,{force:true});}
    return {state:'delivered'};
  }

  async interactiveStatus(args,source,context,connection) {
    const {runId,waitFor}=args;
    if(source&&waitFor==='completion'&&!context?.probe){
      const pending=()=>{
        const slot=this.active.get(runId);
        if(slot?.sourceConversation!==source||slot.cancelling)return;
        return [...(slot.inputs?.values()??[])].find(i=>i.assistance&&!i.delivered&&i.deadlineAt>Date.now())?.assistance;
      };
      const result=await this.waitStatus(args,source,context,pending,connection);
      const item=pending();
      if(item&&!result.input)result.value.assistance=item;
      return result;
    }
    return this.waitStatus(args,source,context,undefined,connection);
  }

  async waitStatus(args,source,context,pending,connection) {
    const {runId,waitFor}=args;
    if (!context || !source) {
      return {value:waitFor==='progress' ? this.progress(runId) : await this.status(args,pending,source,connection)};
    }
    const active=()=>{
      const slot=this.active.get(runId);
      return slot?.sourceConversation===source && !slot.cancelling ? slot : undefined;
    };
    const identify=item=>runId+':'+item.token+':'+item.revision;
    const current=()=>[...(active()?.inputs?.values()??[])].filter(item=>!item.assistance&&item.deadlineAt>Date.now());
    const question=()=>{
      const item=current().find(item=>item.state!=='checking' && !context.handled?.includes(identify(item)));
      if (!item) return;
      return {id:identify(item),question:item.question,deadlineAt:item.deadlineAt,
        paused:item.state==='paused'};
    };
    if (!['progress','completion'].includes(waitFor)) return {value:await this.status(args,undefined,source,connection)};
    const read=()=>waitFor==='progress'?this.progress(runId):this.status({...args,waitMs:0},undefined,source);
    const signal=context.signal;
    if (signal && context.probe===true) {
      const item=current().find(item=>identify(item)===signal.id);
      const action=signal.action;
      if (!item || !({paused:['resume'],pending:['pause','recheck']}[item.state]?.includes(action))) {
        return {value:{...await read(),userWait:'expired'}};
      }
      const path=join(active().inputDir,item.token);
      const revision=item.revision+1;
      const temp=path+'.'+randomUUID();
      writeFileSync(temp,JSON.stringify({revision,action}),{mode:0o600,flag:'wx'});
      renameSync(temp,path);
      item.revision=revision;
      item.state='checking';
      // Return as soon as the runner acknowledges or the step ends.
      await this.status({runId,waitFor:'completion',waitMs:Math.max(0,Math.min(1500,item.deadlineAt-Date.now()))},
        ()=>!current().includes(item) || item.state!=='checking',source,connection);
      return {value:{...await read(),userWait:current().includes(item)?item.state:'ended'}};
    }
    if (waitFor==='progress' || context.probe) return {value:await read(),input:question()};
    const previous=current().filter(item=>context.handled?.includes(identify(item)));
    if (previous.some(item=>item.state==='paused') && !question()) return {value:{...await read(),userWait:'paused'}};
    const untilExpiry=Math.max(0,Math.min(...previous.map(item=>item.deadlineAt))-Date.now());
    const waitMs=args.waitMs??30000;
    const wait=Number.isInteger(waitMs) && waitMs<=30000 ? Math.min(waitMs,untilExpiry) : waitMs;
    const value=await this.status({...args,waitMs:wait},()=>pending?.() || question() || previous.some(item=>!current().includes(item)),source,connection);
    return {value,input:question()};
  }


  // Use a single ordered cursor for observations and release receipts. A reconnect
  // may arrive after the active slot was removed, including on the last project.
  completionChanges(runId,afterSeq,source,reviewMode='take') {
    const slot=this.active.get(runId);
    if(slot?.cancelling)return;
    const owner=this.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId)?.conversation;
    if(!owner || (source!==undefined&&source!==owner))return;
    if(archived(this.db,runId))return {historyUnavailable:true,nextForResult:{name:'run_report',arguments:{runId}}};
    const row=this.row(runId);
    const params=JSON.parse(row.params);
    if(params.team?.scope!==this.team?.scope)return;
    const records=this.db.prepare(`SELECT seq,at,body FROM events WHERE run=? AND seq>? AND
      (json_extract(body,'$.kind')='project.result' OR json_extract(body,'$.attention') IS NOT NULL)
      ORDER BY seq LIMIT 33`).all(runId,afterSeq);
    if(!records.length){
      // Prefer durable failures and releases, plus real interactive requests.
      // A resumed/probe read must never consume this one-shot notification.
      if(reviewMode==='off'||source!==owner||slot?.sourceConversation!==owner||slot.assistance!==true||
        params.assistance!==true||params.unattended||!Array.isArray(params.projects)||
        row.state!=='running'||slot.inputs?.size)return;
      // A later notification must not move the cursor past an earlier one.
      const hints=[];
      for(const reviews of [slot.waitReviews,slot.signalReviews])
        for(const [project,item] of reviews??[])if(item)hints.push({reviews,project,item});
      for(const {reviews,project,item} of hints.sort((a,b)=>a.item.seq-b.item.seq)){
        if(!item||item.seq<=afterSeq||item.expires<=Date.now()||!params.projects.includes(project)||
          slot.remainingProjects&&!slot.remainingProjects.has(project))continue;
        if(reviewMode==='take')reviews.set(project,null);
        const {seq,frames,remainingMs,artifactId}=item;
        if(item.page)return {waitReview:{project,seq,frames,remainingMs,route:item.route,reason:'page-state',page:item.page,
          next:'原运行继续等待。'+item.advice+'可只读核对 network_list 和同环境已配置的 http_request health=true。此提醒不授权操作，不接管设备，不判失败。按 nextForResult 续等。'},
          nextForResult:{name:'run_status',arguments:{runId,waitFor:'completion',afterSeq:seq}}};
        const evidence=artifactId?'可用 artifact_get 传本次 runId、id=artifactId、asImage=true 查看等待现场，':'可核对已有证据，';
        return {waitReview:{project,seq,frames,remainingMs,route:'viewport',reason:'undeclared',
          ...(artifactId&&{artifactId}),
          next:'原运行继续等待。'+evidence+'检查可见范围并准备定位修复。此提醒不授权操作，不接管设备，不判失败。按 nextForResult 续等。'},
          nextForResult:{name:'run_status',arguments:{runId,waitFor:'completion',afterSeq:seq}}};
      }
      return;
    }
    const more=records.length>32;
    if(more)records.pop();
    const changes=[],caseFailures=[],latest=new Map();
    for(const {seq,at,body} of records){
      const e=JSON.parse(body);
      if(e.kind==='project.result'){
        const {project,state,released}=e;
        latest.set(project,{project,state,released});
        changes.push({seq,at,kind:e.kind,project,state,released,...e.failure});
      } else if(source===owner){
        if(e.attention==='repair')caseFailures.push({caseId:e.caseId,project:e.project});
        const project=[e.project,e.platform].find(p=>params.projects.includes(p));
        const check=e.attention==='check'&&e.evidence.find(r=>r.kind==='observe'&&
          r.data?.kind==='groupCheck'&&['failed','error','blocked'].includes(r.data.value));
        changes.push({seq,at,kind:e.kind,project,caseId:e.caseId,attempt:e.attempt,stepId:e.stepId,
          result:check?check.data.value:e.result,phase:e.phase,released:false});
      }
    }
    if(!changes.length)return;
    const ended=terminal.has(row.state);
    const nextForResult=ended&&!more?{name:'run_report',arguments:{runId}}:
      {name:'run_status',arguments:{runId,waitFor:'completion',afterSeq:records.at(-1).seq}};
    return {changes,nextForResult,...(slot&&{codePinned:slot.codePinned}),...(more&&{more}),
      ...(caseFailures.length&&{caseFailures}),
      ...(latest.size&&{projectResults:[...latest.values()],remainingProjects:[...(slot?.remainingProjects??[])]})};
  }

  async waitAny({runs,waitMs=30000,reviewMode='take'},source,signal) {
    signal?.throwIfAborted();
    if(!source||typeof source!=='string')throw Error('RUN_NOT_FOUND');
    if(!Array.isArray(runs)||!runs.length||runs.length>16||!Number.isInteger(waitMs)||waitMs<0||waitMs>30000)
      throw Error('INVALID_WAIT · runs 提供 1 到 16 条运行，waitMs 最大 30000');
    const cursors=new Map();
    for(const item of runs){
      if(!item||typeof item.runId!=='string'||!item.runId||item.runId.length>128||
          Object.keys(item).some(k=>!['runId','afterSeq'].includes(k))||
          (Object.hasOwn(item,'afterSeq')&&(!Number.isSafeInteger(item.afterSeq)||item.afterSeq<0)))
        throw Error('INVALID_WAIT · 每项传 runId 和可选的非负整数 afterSeq');
      cursors.set(item.runId,Math.min(item.afterSeq??0,cursors.get(item.runId)??Infinity));
    }
    const read=()=>{
      const results=[],pending=[],unavailable=[];
      for(const [runId,afterSeq] of cursors){
        const row=this.db.prepare(`SELECT state,params FROM runs JOIN run_origins ON run=id
          WHERE id=? AND conversation=?`).get(runId,source);
        if(!row||JSON.parse(row.params).team?.scope!==this.team?.scope){
          unavailable.push(runId);
          continue;
        }
        const update=this.completionChanges(runId,afterSeq,source,reviewMode);
        const slot=this.active.get(runId);
        // Don't answer, advance or deliver interactive requests here. Hand them
        // back to the existing owner-only single-run protocol.
        const needsInput=slot?.sourceConversation===source&&!slot.cancelling&&
          [...(slot.inputs?.values()??[])].some(i=>i.deadlineAt>Date.now()&&!i.delivered&&i.state!=='checking');
        const ended=terminal.has(row.state);
        const cursor=update?.nextForResult.arguments.afterSeq??afterSeq;
        if(ended||update||needsInput)results.push({runId,state:row.state,...update,
          ...(needsInput&&{needsInput:true,nextForResult:{name:'run_status',arguments:{runId,waitFor:'completion',afterSeq:cursor}}})});
        if(!ended||update?.more)pending.push({runId,afterSeq:cursor});
      }
      if(unavailable.length===cursors.size)throw Error('RUN_NOT_FOUND');
      return {results,unavailable,...(pending.length&&{nextForResult:{name:'run_wait_any',arguments:{runs:pending}}})};
    };
    const initial=read();
    if(!waitMs||initial.results.length||initial.unavailable.length)return initial;
    await new Promise(resolve=>{
      const channels=[];
      const done=()=>{
        clearTimeout(timer);
        for(const event of channels)this.changes.off(event,done);
        signal?.removeEventListener('abort',done);
        resolve();
      };
      const timer=setTimeout(done,waitMs);
      // Registration and initial read are synchronous on the service event loop.
      for(const id of cursors.keys())for(const prefix of ['complete:','project:','input:']){
        channels.push(prefix+id);
        this.changes.once(prefix+id,done);
      }
      signal?.addEventListener('abort',done,{once:true});
      if(signal?.aborted)done();
    });
    signal?.throwIfAborted();
    return read();
  }

  async status({ runId, afterSeq, waitFor = 'events', waitMs = waitFor === 'completion' ? 30000 : 0,reviewMode='take' }, question,source,connection) {
    connection?.throwIfAborted();
    const incremental=afterSeq!==undefined;
    const watch=waitFor==='completion'&&(incremental||source&&this.active.get(runId)?.assistance===true);
    if(afterSeq===undefined)afterSeq=0;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw Error('Invalid cursor or wait · afterSeq 为非负整数，waitMs 为 0 到 30000 的整数。等最终结果时省略 waitMs');
    if (!['events','completion'].includes(waitFor)) throw Error('Invalid wait mode');
    const read = () => this.db.prepare('SELECT seq,at,body FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 100')
      .all(runId, afterSeq).map(({seq, at, body}) => {
        const event=JSON.parse(body);
        if(event.kind==='trip.result'||event.kind==='assist.receipt')return {kind:event.kind,seq,at};
        if(event.kind==='case.end'){delete event.helpers;delete event.code;delete event.effects;}
        if(event.kind==='run.begin'){delete event.inputFiles;delete event.sharedDigest;delete event.inputRoot;}
        delete event.pendingWriteRunId;
        delete event.pendingWritePlatform;
        return {...event,seq,at};
      });
    const row = this.row(runId);
    const completion = waitFor === 'completion';
    const updates=(mode=reviewMode==='off'?'off':'peek')=>{
      if(!watch)return;
      const update=this.completionChanges(runId,afterSeq,source,mode);
      // Older assisted receipts omit the cursor. Do not replay historical
      // failure pages to those callers on every completion wait.
      if(incremental||update?.waitReview)return update;
    };
    if (waitMs && !terminal.has(row.state) && (completion || !read().length) && !question?.() && !updates()) {
      const channel = completion ? 'complete:' + runId : runId;
      await new Promise((resolve,reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          this.changes.off(channel, done);
          connection?.removeEventListener('abort',done);
          if (question) this.changes.off('input:'+runId, check);
          if (watch) this.changes.off('project:'+runId, check);
        };
        const done = () => { cleanup(); resolve(); };
        const check = () => {
          try { if (question?.() || updates()) done(); }
          catch (error) { cleanup(); reject(error); }
        };
        const timer = setTimeout(done, waitMs);
        this.changes.once(channel, done);
        connection?.addEventListener('abort',done,{once:true});
        if (question) this.changes.on('input:'+runId, check);
        if (watch) this.changes.on('project:'+runId, check);
      });
      connection?.throwIfAborted();
    }
    if (completion) return {runId, state:this.row(runId).state,...updates(reviewMode)};
    const events = read();
    return { state: this.row(runId).state, events, nextSeq: events.at(-1)?.seq ?? afterSeq };
  }

  // Old receipts predate the series key. Recover siblings from the recorded
  // selector and origin rather than grouping similar-looking case names.
  debugHistory(runId,details=false) {
    const current=this.row(runId);
    const match=JSON.parse(current.params);
    if(match.purpose!=='debug'||match.team?.scope!==this.team?.scope)return [];
    const origin=this.db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId);
    if(!origin||(!match.grep&&!match.file))return [];
    const history=[];
    for(const row of this.db.prepare(`SELECT r.id,r.started,r.ended,r.state,r.params FROM runs r
      JOIN run_origins o ON r.id=o.run WHERE o.conversation=? AND r.started<=? ORDER BY r.started DESC,r.rowid DESC`).iterate(origin.conversation,current.started)){
      const p=JSON.parse(row.params);
      if(p.purpose!=='debug'||p.team?.scope!==match.team?.scope||p.environment!==match.environment||
        p.file!==match.file||p.grep!==match.grep||format(p.source)!==format(match.source))continue;
      const gone=!!archived(this.db,row.id);
      history.push({runId:row.id,state:row.state,projects:p.projects,startedAt:row.started,endedAt:row.ended,
        archived:gone,kept:!!kept(this.db,row.id),...(details&&!gone&&{lanes:historyLanes(this.db,row.id)})});
    }
    return history;
  }

  report(runId) {
    return readReport(this.db,this.dir,runId,this.waiting,id=>this.queueReason(id));
  }

  cancel(id) {
    const row = this.row(id);
    if (terminal.has(row.state)) return { state: row.state };
    if (this.cancelQueued(id)) {
      this.dispatch();
      return {state:'cancelled'};
    }
    const slot = this.active.get(id);
    if (!slot) throw Error('RUN_OWNED_BY_ANOTHER_RELAY');
    if (!slot.cancelling) {
      slot.cancelling = true;
      slot.progress?.close();
      if(slot.permit)try{rmSync(slot.permit,{force:true});}catch{} // The guard and process group are also revoked.
      if(slot.apiPermit)try{rmSync(slot.apiPermit,{force:true});}catch{} // Continue terminating the process group.
      for(const item of slot.inputs?.values()??[])if(item.permit){
        try {rmSync(item.permit,{force:true});}catch {} // Still terminate the worker.
      }
      slot.controller?.abort();
      for(const guard of slot.guards??[])void guard.close();
      endCapture(this,id);
      mutation(this.db, 'cancel').run(id);
      const stop=signal=>{
        for(const child of slot.children??[])if(child.pid && child.exitCode===null && !child.signalCode)signalGroup(child.pid,signal);
      };
      if(slot.children?.size){
        stop('SIGINT');
        slot.timer=setTimeout(()=>stop('SIGKILL'),30000);
      }
    }
    return { state: 'cancelling' };
  }
}


const screenshotReasons=new Set(['disabled','unavailable','limit','sensitive','oversize']);

export function readDiagnoses(db,runId){
  return db.prepare('SELECT body FROM diagnoses WHERE run=? ORDER BY rowid').all(runId).map(row=>JSON.parse(row.body));
}

// Pure reader shared with the offline sync command. It cannot become a writer,
// expire attachments, or mark another process's run as interrupted.
export function readReport(db,dir,runId,waiting=new Map(),queueReason=()=>null,checkingCompletion=false,includeBatch=true) {
  const row=db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
  if (!row) throw Error('RUN_NOT_FOUND');
  if(archived(db,runId)) {
    const result=JSON.parse(db.prepare('SELECT body FROM events WHERE run=? ORDER BY seq LIMIT 1').get(runId).body);
    const params=JSON.parse(row.params);
    return {run:{runId,state:row.state,startedAt:row.started,endedAt:row.ended,projects:params.projects,
      title:runTitle(params),purpose:params.purpose??'regression',outcome:result.outcome,archived:true},
      summary:result.summary,counts:result.counts,cases:[],verification:[],errors:[],acceptance:{fullRegression:false,detailsExpired:true}};
  }
  const params=JSON.parse(row.params);
  const checks=observedChecks(params);
  let inputDigest,codePinned,trip,tripCount=0,assisted=false;
  const purged = new Map(db.prepare('SELECT id,expires FROM artifacts WHERE run=? AND bytes IS NULL').all(runId).map(row=>[row.id,row.expires]));
  const changes = ruleChanges(db,runId);
  const mark = check => changes.has(check?.rule) ? {...check,ruleChange:changes.get(check.rule)} : check;
  const cases = new Map(), activeAttempts=new Map(), plans=new Map(), errors = [], networkEvents=[];
  const builds=[],diagnostics=[],targets={},projectStates={},retained=[];
  const screenshots={total:0,steps:0,cases:0,available:0,purged:0,reasons:{}};
  let planned=0, plannedByProject={}, phaseTitle=null, buildLog="";
  for (const event of db.prepare('SELECT body FROM events WHERE run=? ORDER BY seq').iterate(runId)) {
    const e = JSON.parse(event.body);
    checks?.accept(e);
    if(e.kind==='data.kept'){retained.push(e.project);continue;}
    if(e.kind==='trip.result'){
      trip=++tripCount===1&&(e.runId===undefined||e.runId===runId)?e:undefined;
      continue;
    }
    if(e.kind==='assist.receipt'||e.kind==='input.request'||e.kind==='user.answer')assisted=true;
    projectPlans(plans,e);
    if(e.kind==='network.request'||e.kind==='network.state')networkEvents.push(e);
    if(e.kind==='device.target')recordTarget(targets,e);
    if(e.kind==='project.result' && e.released)projectStates[e.project]=e.state;
    if (e.kind === 'source.diagnosis'||e.kind==='source.plan') diagnostics.push(e);
    if (e.kind === 'source.install') { const {kind,...receipt}=e; builds.push(receipt); }
    if (e.kind === 'run.begin') { inputDigest=e.inputDigest;codePinned=e.codePinned;planned=e.total; plannedByProject=e.plannedByProject ?? {}; }
    if (e.kind === 'run.phase') phaseTitle=e.title;
    if (e.kind === 'build.log') buildLog=(buildLog+e.text).slice(-16384);
    if (e.kind === 'runner.error') errors.push(e.message);
    if (!e.caseId) continue;
    if (!cases.has(e.caseId)) cases.set(e.caseId, { caseId: e.caseId, logicalCaseId:e.logicalCaseId || (e.file && e.title ? JSON.stringify([e.file,e.title]) : undefined), title: e.title, project: e.project, ...caseDevice(e,targets), file: e.file, line: e.line, attempts: [] });
    const item = cases.get(e.caseId);
    if (e.kind === 'case.begin') {
      delete item.result;
      item.attempts.push({ atMs:e.atMs,steps: [], checks: [], observations: [] });
      activeAttempts.set(e.caseId,{attempt:e.attempt??0,plan:beginStepPlan(item,e,plans,plannedByProject)});
    }
    const active=activeAttempts.get(e.caseId);
    // A delayed event from an earlier attempt must not complete, recolour
    // or attach evidence to the current attempt.
    if(active && e.attempt!=null && e.attempt!==active.attempt)continue;
    active?.plan?.(e);
    if(active && e.kind==='case.end')delete active.plan;
    const attempt = item.attempts.at(-1);
    if (e.kind === 'step.begin') attempt.steps.push({ atMs:e.atMs,stepId: e.stepId, parentId: e.parentId, semantic:e.semantic ?? (e.category==='test.step' ? 'business' : e.category==='pw:api' && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(e.title) ? 'http' : undefined), category: e.category, title: e.title });
    if (e.kind === 'step.end') Object.assign(attempt.steps.find(s => s.stepId === e.stepId) ?? {}, { durationMs: e.durationMs, error: e.error, skipped:e.skipped });
    if (e.kind === 'step.end' && e.evidence?.length) {
      const step = attempt.steps.find(s => s.stepId === (e.evidenceStepId ?? e.stepId));
      if (step) (step.evidence ??= []).push(...e.evidence.map(item=>item.kind==='check' ? {...item,data:mark(item.data)} : item));
    }
    if (e.kind === 'check') attempt.checks.push(mark(e.data));
    if (e.kind === 'observe') {
      attempt.observations.push(e.data);
      // The reporter also links this observation to its step. Count only
      // the canonical observation, never repeat it or infer missing reasons.
      if(e.data?.kind==='screenshot'&&screenshotReasons.has(e.data.reason)) {
        const {reason}=e.data;
        screenshots.reasons[reason]=(screenshots.reasons[reason]??0)+1;
      }
    }
    if (e.kind === 'data.restore' && attempt) (attempt.restoration??=[]).push({label:e.label,value:e.value});
    if (e.kind === 'artifact' && attempt) {
      const owner = attempt.steps.find(s=>s.stepId===e.stepId) ?? attempt;
      if(e.contentType==='image/png'||e.contentType==='image/jpeg') {
        screenshots.total++;
        screenshots[owner===attempt?'cases':'steps']++;
        screenshots[purged.has(e.blobId??e.artifactId)?'purged':'available']++;
      }
      (owner.artifacts ??= []).push({id:e.artifactId,name:e.name,contentType:e.contentType,bytes:e.bytes,purged:purged.has(e.blobId??e.artifactId),expiresAt:purged.get(e.blobId??e.artifactId)});
    }
    if (e.kind === 'case.end') {
      if(e.code)attempt.code=e.code;
      if(e.baseline)attempt.baseline=e.baseline;
      Object.assign(attempt, { status: e.result, durationMs: e.durationMs, error: e.error });
      item.result = ({ unexpected: 'failed', expected: 'passed' })[e.outcome] ?? e.outcome;
    }
  }
  const summary = { total: cases.size, passed: 0, failed: 0, skipped: 0, flaky: 0, notRun: 0 };
  for (const item of cases.values()) summary[item.result ?? 'notRun']++;
  const html = join(dir, row.id, 'html', 'index.html');
  const htmlReport = terminal.has(row.state) && existsSync(html) ? { path: html, uri: pathToFileURL(html).href } : null;
  const network=correlate(cases,networkEvents);
  const {verification,acceptance}=assessRun(cases,checkingCompletion?{state:'passed'}:row,planned,errors,params,plannedByProject,retained);
  const targetInfo=targetReport(params,targets,builds);
  targetInfo.baselines=baselines(cases,params.projects,targetInfo.targets);
  const invalidateRegression=()=>{
    acceptance.fullRegression=false;
    if(acceptance.selectedRegression)acceptance.selectedRegression=false;
  };
  if(Object.values(targetInfo.baselines).some(b=>b.state==='conflict'))invalidateRegression();
  if(inputDigest)targetInfo.inputDigest=inputDigest;
  if(codePinned!==undefined)targetInfo.codePinned=codePinned;
  const codeSummary={matched:0,changed:0,unknown:0};
  for(const item of cases.values())for(const attempt of item.attempts){
    if(attempt.status)codeSummary[attempt.code?.state??'unknown']++;
  }
  if(codeSummary.matched+codeSummary.changed+codeSummary.unknown)targetInfo.codeSummary=codeSummary;
  // A missing target receipt cannot waive a requested source build. Also
  // preserve the original requirements recorded by earlier service versions.
  const requested=new Set(Object.keys(params.source?.platforms??{}));
  for(const [project,target] of Object.entries(targetInfo.targets??{}))
    if(target.requestedRevision)requested.add(project);
  const unverified=[...requested].filter(project=>targetInfo.targets?.[project]?.revisionVerified!==true);
  if(unverified.length) {
    acceptance.unverifiedRevisions=unverified;
    invalidateRegression();
  }
  if(params.unattended&&(checkingCompletion||terminal.has(row.state))){
    acceptance.roundTrip=assessTrip({params,acceptance,cases:[...cases.values()],targets:targetInfo.targets,inputs:inputDigest,
      build:trip?.build,journal:trip?.journal,audit:trip?.audit,released:trip?.released,durationMs:trip?.durationMs,assisted:assisted||trip?.assisted});
    if(!acceptance.roundTrip.eligible)acceptance.fullRegression=false;
  }
  const queueIndex = [...waiting.keys()].indexOf(runId);
  if (queueIndex>=0) phaseTitle=queueReason(runId) ?? phaseTitle;
  const diagnoses = readDiagnoses(db,runId);
  const origin = db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId);
  if(includeBatch&&!checkingCompletion&&terminal.has(row.state)&&params.unattended&&params.stability&&origin?.conversation)
    acceptance.stability=batchSummary(db,params,origin.conversation,
      id=>readReport(db,dir,id,new Map(),undefined,false,false));
  if(acceptance.roundTrip&&!checkingCompletion&&includeBatch)reviewDelivery(db,params,runId,acceptance);
  const source=params.source && {app:params.source.app,revision:params.source.revision,commit:params.source.commit,
    platforms:Object.fromEntries(Object.entries(params.source.platforms ?? {}).map(([key,{revision,commit}])=>[key,{revision,commit}])),builds,...(diagnostics.length&&{diagnostics})};
  const sourcePlan=db.prepare('SELECT plan FROM plan_origins WHERE run=?').get(runId)?.plan;
  const team=params.team && {version:params.team.version,digest:params.team.digest,flow:params.team.flow};
  return { ...(Object.keys(projectStates).length&&{projectStates}), ...(network&&{network}), ...(team && {team}), diagnoses, sourcePlan, sourceConversation:origin?.conversation, htmlReport, buildLog, planned, plannedByProject, phaseTitle, queuePosition:queueIndex < 0 ? null : queueIndex+1, run: { ...(params.repair&&{repair:params.repair}), ...(kept(db,runId)&&{kept:true}), outcome:outcome(db,runId,row.state), ...(source && {source}), ...targetInfo, sourcePlan, planTitle:params.planTitle, purpose:params.purpose??'regression',requiredChecks:params.requiredChecks??[],requiredChecksByProject:params.requiredChecksByProject,title:runTitle(params), projects:params.projects, runId, state: row.state, startedAt: row.started, endedAt: row.ended, environment: JSON.parse(row.params).environment },
    ...pendingPlans(plans,cases),...(checks&&{checkProgress:checks.summary()}),summary, screenshots, verification, acceptance, cases: [...cases.values()], errors };
}
