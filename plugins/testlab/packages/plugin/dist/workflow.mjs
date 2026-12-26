import {inspectInputs} from './team-files.mjs';
import {isDeepStrictEqual} from 'node:util';
import {lstatSync,readFileSync,realpathSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Read only the conventional kit and file names, never load project code
// during preflight. A custom kit needs review; it is never silently replaced.
export function authoring(tests) {
  const result={kit:{},specFiles:[],truncated:false};
  let root;
  try { root=realpathSync(tests); } catch {return result;}
  for (const name of ['index.ts','roundtrip.mjs','roundtrip.d.mts','pages.mjs','pages.d.mts','device.mjs','device.d.mts','webview-android.mjs','webview-hybrid.mjs','webview-ios.mjs','webview-pixels.mjs','webview-timeline.mjs']) {
    const path=join(root,'kit',name);
    try {
      const stat=lstatSync(path);
      if (!stat.isFile() || stat.size>256*1024 || realpathSync(path)!==path) {
        result.kit[name]='unreadable';
        continue;
      }
      const current=readFileSync(new URL('../templates/project/kit/'+name,import.meta.url));
      result.kit[name]=readFileSync(path).equals(current)?'current':'review';
    } catch(error) {result.kit[name]=error.code==='ENOENT'?'missing':'unreadable';}
  }
  let budget=400;
  function scan(dir,depth) {
    if (depth>6) {result.truncated=true;return;}
    let items;
    try {items=readdirSync(join(root,dir),{withFileTypes:true});}
    catch(error) {if(error.code!=='ENOENT') result.truncated=true;return;}
    for(const item of items) {
      if (--budget<0 || result.specFiles.length>=40) {result.truncated=true;break;}
      if (item.isSymbolicLink() || item.name.startsWith('.') || item.name==='node_modules') continue;
      const path=join(dir,item.name);
      if (item.isDirectory() && (depth>0 || item.name==='tests')) scan(path,depth+1);
      if (item.isFile() && /\.(spec|test)\.[cm]?[jt]sx?$/.test(item.name)) result.specFiles.push(path);
    }
  }
  scan('',0);
  if(result.specFiles.length)result.executionInputs=inspectInputs(root);
  // Expose only the shipped template directory, never run or rewrite a project.
  if(Object.values(result.kit).some(value=>value!=='current'))
    result.kitTemplate=fileURLToPath(new URL('../templates/project/kit/',import.meta.url));
  return result;
}

export const authoringPolicy='新建或修改自动化用例先做只读预检。先用反例验证关键分支，再上设备。viewport-filter 提示复核可滚动列表是否被整页排除，按编写指引用仅屏外标记的快照验证当前可见候选。复查 preflight.authoring.executionInputs，离线脚本放 support/。新写用例或调整导入后，在获准加载工程时用 case_discover 按目标平台核实模块能加载、标签能选中。核实成功再开始正式运行。独立场景分开调试，只有正式验收才全量跑。先区分业务约束与现场样本。非指定对象按条件动态选择，绑定身份再操作，按原基线核对增量和恢复。写完再用 draft:true 和原查询复查 preflight.reuse.review，检查 branch-check、顺序依赖、吞错、固定等待和自证断言。集合增删并恢复原数据优先复用 lab.roundTrip，检查 duplicate-check 和 count-only，按随包指引核对每组固定三项及空态前提。新 kit 用 selectCandidate 选目标、compareMembership 核对增量与恢复。app-restart 提示核实是否用重启代替正常返回或刷新。核对清单与各分支断言，复核空列表前提、固定候选和节点缺失断言。账号读取与返回导航分开，新 kit 用 accountNavigation。视觉检查核对同一步截图，能定位不证明可见或可点。提示不等于缺陷，无提示也要推演换数据的情况，保留真正的必验条件。传 lessons.query 查 preflight.reuse，按用途和适用条件复用。viaHelper 是同方法已核验的经验，先对照适用范围和反例。遇到 recheck 先核实，stepEvidence 只作局部线索。中断后用 run_list 传 resume:true 只读续查，复验用 run_report 传 compareRunId 查缺端、缺项和未命中调用者。共享前核实依赖，修改后复测受影响用例。只读公共定位查询失效时按编写指南用 case_repair 在副本复验，保留对象和业务断言。沿用已有授权，不重复问。保存固定用例时用 planSteps 或 testlab.steps 声明顶层业务步骤，动态流程只声明稳定阶段。编写期一律 debug，先用 debugStep 和 select.step 单独验证不稳定步骤，失败先看 localPlan，独立场景用 select.caseTag，复用已有页面和公共方法。修复后按完整范围复验，明确正式运行才用 regression。最新正式报告已满足原目标时无需补调试记录或重复正式回归。';
const startWriting='只有用户要求先审，或目标、范围、验收、数据影响需要用户决定时才提一次方案。目标明确且权限足够时直接';

// Report the next safe authoring step without initializing, opening a
// device, or treating missing execution dependencies as a writing block.
export function gettingStarted(info, files) {
  const {tests, team, config, runner} = info;
  const hint = (stage, next) => ({stage, next, draft:true});
  let entries;
  try {
    if (!lstatSync(tests).isDirectory()) return hint('review','先确认测试目录及访问权限，不覆盖现有路径。');
    entries = readdirSync(tests).filter(name => name !== '.git');
  } catch (e) {
    if (e.code !== 'ENOENT') return hint('review','无法读取测试目录，先核对路径和权限。');
    entries = [];
  }
  if (entries.includes('.testlab-init')) return hint('busy','初始化未完成，先核实进度，不重复初始化。');
  if (team?.pending || (team?.version && team.issue))
    return hint('review_team','先核实团队副本和待同步变更，保留已有文件。');
  if (!entries.length && !team?.version)
    return hint('new',startWriting+'用 project_init 准备测试工程并安装依赖。');
  if (!config) return hint('review','核对现有目录和测试配置，不在非空目录初始化。');
  if (!runner && team?.version)
    return hint('team_dependencies','复核团队套件和 digest 后，用 project_init 只安装依赖，不覆盖套件。');
  if (!runner) return hint('dependencies','复用现有工程。先核对包管理器和缺失依赖，运行前按授权补齐，不重新初始化。');
  if (files.truncated || files.specFiles.length)
    return hint('existing',startWriting+'复用已有用例和公共方法，按目标补充或修改，避免重复。');
  return hint('first_case',startWriting+'按已确定的步骤和预期编写第一条用例。');
}

// The execution purpose is part of the idempotent run, not inferred from a
// title, a failed test or the number of cases. Exploration has its own store.
export const purposes=['debug','regression'];
export function workflow(purpose, requiredChecks, requiredChecksByProject={}, projects) {
  if (!purposes.includes(purpose)) throw Error('无效的运行用途');
  if (!Array.isArray(requiredChecks) || requiredChecks.length>64 ||
      new Set(requiredChecks).size!==requiredChecks.length ||
      requiredChecks.some(x=>typeof x!=='string'||!x.trim()||x!==x.trim()||x.length>180||/[\x00-\x1f]/.test(x)))
    throw Error('请提供不重复的验收断言名称，最多 64 项');
  if (!requiredChecksByProject || typeof requiredChecksByProject!=='object' || Array.isArray(requiredChecksByProject) ||
      Object.keys(requiredChecksByProject).length>16) throw Error('无效的平台验收范围');
  const byProject=Object.entries(requiredChecksByProject).sort(([a],[b])=>a.localeCompare(b));
  for (const [key,checks] of byProject) {
    if (!projects?.includes(key) || !Array.isArray(checks) || !checks.length) throw Error('无效的平台验收范围');
    workflow(purpose,checks);
  }
  // Omit default options from the idempotency key.
  return {...(purpose==='debug' && {purpose}),...(requiredChecks.length && {requiredChecks}),
    ...(byProject.length && {requiredChecksByProject:Object.fromEntries(byProject)})};
}

export function runTitle({purpose,grep,planTitle,projects}) {
  const name=planTitle||grep||projects.join(' · ');
  return purpose==='debug'?'调试 · '+name:planTitle||grep||name+' 回归';
}

// Keep declaration order even if a prerequisite runs before its dependent.
// Missing terminal events remain unexecuted. Replays cannot turn a failure green.
export function groupResults(observations) {
  const results=new Map();
  for(const fact of observations) {
    if(fact.kind!=='groupCheck')continue;
    const {label,group,value,blockedBy,reason}=fact;
    const key=JSON.stringify([group,label]),prev=results.get(key);
    if(prev&&(value==='planned'||!['not_run','passed','not_applicable'].includes(prev.value)))continue;
    results.set(key,{label,group,value:value==='planned'?'not_run':value,
      ...(blockedBy&&{blockedBy}),...(reason&&{reason})});
  }
  return [...results.values()];
}

// Key by invocation, never by display label. Replaying a late intermediate
// observation cannot undo a verified read or supersede an explicit block.
export function blockedPrerequisite(observations) {
  const last=new Map();
  for(const item of observations) {
    if(item.kind==='precondition'&&item.met===false)return item;
    if(item.kind==='apiMutation'&&item.value!=='applied')return item;
    if(item.kind==='incident'&&['identity','account-navigation'].includes(item.phase))return item;
    if(item.kind!=='prerequisite')continue;
    if(item.value==='blocked'||!item.id||!Number.isSafeInteger(item.seq))return item;
    const previous=last.get(item.id);
    if(!previous||item.seq>previous.seq)last.set(item.id,item);
  }
  return [...last.values()].find(item=>item.value!=='ready');
}

function recovery(attempt) {
  // Step evidence can arrive before onTestEnd. A killed worker may
  // never send that last event, so retain the outstanding obligation.
  const state=new Map();
  const observed=attempt.observations.filter(item=>item.kind==='restore');
  const records=attempt.restoration??observed;
  for (const item of records) {
    if (item.value==='pending') state.set(item.label,(state.get(item.label)??0)+1);
    if (item.value==='verified') state.set(item.label,Math.max(0,(state.get(item.label)??0)-1));
    if (item.value==='unverified') state.set(item.label,Math.max(1,state.get(item.label)??0));
  }
  return [...state].filter(([,count])=>count>0).map(([label])=>label);
}

// A version label or a requested branch cannot identify a build. The kit
// records digests measured by the project, separately from install receipts.
export function baselines(cases,projects=[],targets){
  const byProject=new Map(projects.map(p=>[p,[]]));
  for(const c of cases.values())byProject.get(c.project)?.push(...c.attempts.map(a=>a.baseline));
  return Object.fromEntries([...byProject].map(([p,values])=>{
    const target=targets?.[p];
    const value=values.find(Boolean);
    const conflict=value&&(value.conflict||values.some(v=>v&&!isDeepStrictEqual(value,v))||
      target?.sha256&&target.sha256!==value.build);
    const known=value&&values.every(Boolean)&&(!['ios','android'].includes(p)||
      target?.device&&target.appId&&target.state==='installed'&&
      (!target.requestedRevision||target.revisionVerified&&target.sha256));
    return [p,conflict?{state:'conflict'}:known?{state:'recorded',...value}:{state:'unknown'}];
  }));
}

// Never merge assertions from earlier attempts into a passing retry.
// A later green test also cannot certify cleanup of a failed attempt.
export function assessRun(cases,row,planned,errors,params,plannedByProject={}) {
  const unresolved=[], groups=new Map();
  const group=project=>{
    if (!groups.has(project)) groups.set(project,{valid:new Set(),invalid:new Set(),passed:0,asserted:0,count:0});
    return groups.get(project);
  };
  for(const project of [...(params.projects??[]),...Object.keys(plannedByProject)]) group(project);
  const verification=[...cases.values()].map(item=>{
    const last=item.attempts.at(-1);
    const platform=group(item.project??'default');
    platform.count++;
    for (const [attempt,entry] of item.attempts.entries()) {
      for (const label of recovery(entry)) unresolved.push({caseId:item.caseId,attempt,label});
    }
    const checkResults=groupResults(last?.observations??[]);
    const successful=last?.status==='passed' && item.result==='passed' && !blockedPrerequisite(last.observations)
      &&checkResults.every(item=>['passed','not_applicable'].includes(item.value));
    const asserted=!!last&&(last.checks.length>0||last.steps.some(step=>
      !step.skipped&&!step.error&&step.durationMs!=null&&(step.category==='expect'||step.semantic==='assertion'||
        step.evidence?.some(record=>record.kind==='check'))));
    if (successful) {
      platform.passed++;
      if(asserted) platform.asserted++;
      for (const check of last.checks) {
        // lab.check attaches its evidence before asserting. A caught assertion
        // or incomplete record cannot establish that a required check passed.
        if (Object.hasOwn(check,'expected') && Object.hasOwn(check,'actual') &&
            isDeepStrictEqual(check.actual,check.expected)) platform.valid.add(check.label);
        else platform.invalid.add(check.label);
      }
    }
    const status=!last||['skipped','interrupted'].includes(last.status)?'not_run':
      !successful?'unsuccessful':asserted?'assertion_recorded':'unverified';
    return {caseId:item.caseId,status,attempts:item.attempts.length,checks:last?.checks.length??0,
      ...(checkResults.length&&{checkResults})};
  });
  const asserted=verification.filter(v=>v.status==='assertion_recorded').length;
  const byProject=Object.fromEntries([...groups].map(([project,g])=>{
    const required=new Set([...(params.requiredChecks??[]),...(params.requiredChecksByProject?.[project]??[])]);
    const missingChecks=[...required].filter(label=>!g.valid.has(label)||g.invalid.has(label));
    const plannedHere=Object.hasOwn(plannedByProject,project)?plannedByProject[project]:0;
    return [project,{cases:g.count,missing:Math.max(0,plannedHere-g.count),passed:g.passed,asserted:g.asserted,required:required.size,missingChecks,invalidChecks:[...g.invalid]}];
  }));
  const results=Object.values(byProject);
  const missing=Math.max(0,planned-verification.length,results.reduce((n,p)=>n+p.missing,0));
  const missingChecks=[...new Set(results.flatMap(p=>p.missingChecks))];
  const missingProjects=(params.projects??[]).filter(project=>!byProject[project]?.cases);
  const retried=verification.filter(v=>v.attempts>1).length;
  const changedCode=[...cases.values()].filter(item=>item.attempts.some(a=>a.code?.state==='changed')).map(item=>item.caseId);
  const allVerified=!changedCode.length&&row.state==='passed' && !errors.length && asserted>0 && asserted===verification.length &&
    !missing && !missingChecks.length && !missingProjects.length && !unresolved.length &&
    results.every(p=>!p.invalidChecks.length);
  return {verification,acceptance:{
    asserted,missing,missingChecks,missingProjects,byProject,unresolved,retried,
    notRun:missing+verification.filter(v=>v.status==='not_run').length,
    unverified:verification.filter(v=>v.status==='unverified').length,
    allVerified,...(changedCode.length&&{changedCode}),
    // A rerun of failed cases or an undeclared selection is not full coverage.
    fullRegression:allVerified && params.purpose!=='debug' && !params.previous && !params.partialSelection &&
      !retried && results.every(p=>p.required>0),
  }};
}

function firstIncident(attempts) {
  for(const [attempt,entry] of attempts.entries()) {
    const observations=entry.observations??[];
    // Without a network, login, empty-list and loading results describe the
    // environment. Report that before any precondition derived from them.
    const offline=observations.find(o=>o?.kind==='deviceNetwork'&&o.value==='offline');
    if(offline)return {attempt,label:offline.label,phase:'environment',reason:'offline'};
    const fact=observations.find(o=>o.kind==='incident'||o.kind==='prerequisite'&&o.value==='blocked'
      ||o.kind==='precondition'&&o.met===false)??blockedPrerequisite(observations);
    if(fact)return {attempt,label:fact.label,phase:fact.phase??'precondition',
      reason:fact.kind==='precondition'?'missing':fact.reason??fact.value};
  }
}

// Compare declared labels to the last attempt only. A recorded label is
// neither a passing assertion nor evidence of successful restoration.
export function checkAlignment(params,cases) {
  const rows=[];
  for(const project of params.projects??[]){
    const required=[...new Set([...(params.requiredChecks??[]),...(params.requiredChecksByProject?.[project]??[])])];
    if(!required.length)continue;
    const observed=new Set();
    for(const entry of cases)if(entry.project===project){
      for(const check of entry.attempts.at(-1)?.checks??[])if(typeof check.label==='string')observed.add(check.label);
    }
    const notRecorded=required.filter(name=>!observed.has(name));
    const additional=observed.size-(required.length-notRecorded.length);
    if(notRecorded.length&&additional)rows.push({project,notRecorded,additional});
  }
  if(rows.length)return {rows,next:'先对照原目标、清单和实际断言。额外记录不能抵扣未覆盖项。确认分支与前提后再复验，不能仅改名或放宽预期。'};
}

function failedLeaf(steps=[]){
  const parents=new Set(steps.filter(step=>step.error&&step.parentId!=null).map(step=>step.parentId));
  return steps.find(step=>step.error&&!parents.has(step.stepId));
}

// A recurring symptom is a reason to change the investigation, never proof
// of a common root cause or permission to repeat a mutation.
function symptom(c) {
  if(c.result!=='failed')return;
  const attempt=c.attempts.at(-1);
  const leaf=failedLeaf(attempt?.steps);
  const error=String(leaf?.error||attempt?.error||'').replace(/^Error:\s*/, '');
  let kind;
  if(error.startsWith('WAIT_TIMEOUT · ')){
    kind=/已完成 0 次观察/.test(error)&&error.includes('读取设备页面超时')?'no-frame':
      /命中 [1-9]\d* 次/.test(error)?'unstable':
      /已完成 [1-9]\d* 次观察，命中 0 次/.test(error)?'unmet':'wait';
  }else if(error.startsWith('Android snapshot helper failed: adb timed out'))kind='adb';
  else if(error.startsWith('Android snapshot helper failed: accessibility timed out'))kind='accessibility';
  else kind=/^(LOCATOR_(?:COVERED|UNKNOWN|MISSING|AMBIGUOUS|DISABLED)|READ_CANCELLED|ACTION_BLOCKED|ACTION_UNCERTAIN|ACCOUNT_NAVIGATION|DIALOG_BLOCKED) · /.exec(error)?.[1];
  // During cleanup the failing leaf can be an identity check. Keep the
  // original work incident, without borrowing the later step's title.
  const incident=attempt?.observations?.find(o=>o.kind==='incident'&&o.phase==='work');
  const codes=['READ_CANCELLED','ACTION_BLOCKED','ACTION_UNCERTAIN','DIALOG_BLOCKED'];
  const original=codes.find(code=>code.toLowerCase().replaceAll('_','-')===incident?.value);
  if(original&&original!==kind)return {kind:original};
  if(kind)return {kind,title:leaf?.title};
}

// A stall that resolved is not a failure. Use only terminal samples from the
// final attempt, without attaching them to a possibly unrelated cleanup step.
const waitRoutes=new Map([
  ['native','比对同一步截图、实际页面和可操作节点，核实遮挡、分支与条件'],
  ['viewport','先核实是否整页过滤了可滚动列表，单独验证屏内目标'],
  ['partial','先核对快照不完整的原因，缺失节点不能证明空态'],
  ['webview','核实目标是否在网页内，再按同页证据检查网页通道或截图'],
  ['dialog','先核实弹窗归属、用途和已有授权，不盲点']
]);
function timedOutPages(attempt){
  const routes=new Map();
  for(const row of attempt?.observations??[]){
    if(row?.kind!=='pageWait'||row.phase!=='timeout'||!waitRoutes.has(row.route)||
       !Number.isSafeInteger(row.frames)||row.frames<4||row.frames>1000000)continue;
    const entry=routes.get(row.route)??{route:row.route,waits:0,maxFrames:0,next:waitRoutes.get(row.route)};
    entry.waits++;
    entry.maxFrames=Math.max(row.frames,entry.maxFrames);
    routes.set(row.route,entry);
  }
  return [...routes.values()];
}

export function failureReview(cases,previous=[]) {
  const prior=new Map(previous.map(c=>[c.caseId,c]));
  const items=[];
  for(const c of cases){
    const pages=c.result==='failed'?timedOutPages(c.attempts.at(-1)):[];
    const now=symptom(c)??(pages.length?{kind:'unmet'}:undefined);
    if(!now)continue;
    const old=prior.get(c.caseId);
    const then=old&&old.project===c.project&&symptom(old);
    const repeated=!!(now.title&&then&&then.kind===now.kind&&then.title===now.title);
    items.push({caseId:c.caseId,project:c.project,kind:now.kind,...(repeated&&{repeated}),...(pages.length&&{pages})});
    if(items.length===8)break;
  }
  if(items.length)return {items,next:'写入结果不明先只读回查。no-frame 查驱动与前台，adb 查连接，accessibility 查系统无障碍读取，unmet 查实际分支、遮挡与条件，unstable 查稳定期。定位、弹窗与返回导航对照同一步证据。用 compareRunId 对照上轮，repeated 仅表示同一步同类症状。没有新证据或变化不原样重跑，先局部验证，再按原范围验收。'};
}

// Keep the full evidence available by runId without returning every step to the model.
export function briefReport({run,team,summary,screenshots,acceptance,verification,errors,cases}) {
  const missing=new Map(verification.filter(v=>v.status!=='assertion_recorded').map(v=>[v.caseId,v]));
  const exceptions=cases.filter(c=>missing.has(c.caseId));
  return {run,team,summary,screenshots,acceptance,errors:errors.slice(0,3),exceptions:exceptions.slice(0,12)
    .map(({caseId,project,title,attempts})=>({caseId,project,title,status:missing.get(caseId).status,
      ...(missing.get(caseId).checkResults&&{checkResults:missing.get(caseId).checkResults.slice(0,64)}),
      firstFailure:failedLeaf(attempts.at(-1)?.steps)?.title,firstIncident:firstIncident(attempts)})),
    truncated:exceptions.length>12||errors.length>3||verification.some(v=>v.checkResults?.length>64)};
}


// Any attempt counts. A network that came back later does not make earlier
// identity, list or loading observations trustworthy.
export function networkReview(cases){
  const items=[];
  for(const c of cases){
    const phases=[...new Set(c.attempts.flatMap(a=>(a.observations??[])
      .filter(o=>o?.kind==='deviceNetwork'&&o.value==='offline').map(o=>o.phase)))];
    if(phases.length)items.push({caseId:c.caseId,project:c.project,phases});
    if(items.length>=8)break;
  }
  if(items.length)return {items,next:'设备在运行期间没有网络连接。未登录、列表为空、加载超时和白屏都先按环境受阻处理，不判定账号退出或产品缺陷，也不要求重新登录。恢复设备网络并重新核实后再按原范围运行。'};
}

// Count successful restarts on the last attempt only. A normal foreground
// launch, a step title, and an earlier attempt are not restart evidence.
export function restartReview(cases){
  const items=[];
  for(const c of cases){
    const count=c.attempts.at(-1)?.observations?.filter(o=>o?.kind==='appRestart').length;
    if(count)items.push({caseId:c.caseId,project:c.project,count});
    if(items.length>=8)break;
  }
  if(items.length)return {items,next:'核实重启目的。检查正常返回、列表同步时，单独保留重启前的实际表现。重启后读到目标不能证明原路径通过。明确的冷启动要求单独验收。'};
}
