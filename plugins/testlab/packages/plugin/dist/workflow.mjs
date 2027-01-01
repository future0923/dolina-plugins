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

const entryGuide="先核实工程 kit 能力。新版在启动或返回时可用 ensurePage(check,{entry})，或支持 EntryWait 时用 waitPage(check,{intent:'entry',entry,assist})。同步 entry 只返回 'pending'、'unknown'、'back'、{tap:定位} 或已核实的 iOS {backButton:{title}}。只在已声明安全可逆的旁页导航一次，不用于业务同步。";
const reuseGuide='写前按目标传 lessons.query 查 preflight.reuse.matches，先看用途、参数、依赖、平台和关联经验的反例。lessonIndexes 是本次 preflight.lessons 中已核验经验的下标，从 0 开始。output 只标记返回表达式或生成器，async 只标记声明，实际类型和副作用看源码。reviewKinds 只列方法内的静态提示。修改公共方法前用 reuse.helper 查完整 impact 并翻完分页，写后用 quality.helper 复查。命中或丢弃结果不能证明断言受益。helper_recheck 表示其他入口失败时也进入过该方法，先复核原因。';
const actionGuide='新移动任务先看 preflight.kitReview。已授权维护且为 upgrade 时用 project_init 传 upgradeKit:true 和 digest，刷新原 catalogKey。review 时保留定制，核对实际加载的能力，按需增量合并。复查后才可用 reviewedKit 传本次摘要。接手已有用例做自主验收也先对目标用 quality.flowId 聚焦预检。page-label-veto 用返回标题或容器同名的反例复核整页排除条件。清单截断时按 pageLabelHelpers 逐个用 quality.helper 聚焦。修复共用判断后在原正式入口用 run_report 的 compareRunId 和 compareHelper 检查实际命中。entry-data 核对空列表也能识别到页，retry-wait 核对同一画面不重复续满等待或重发动作。long-wait 对照慢加载和目标在屏外。在项目公共方法用 waitPage 的 diagnose 区分占位、加载、登录提示与数据就绪。用 stopWhen 识别明确错误，新 kit 的 waitPage 可声明 viewport.direction 和 viewport.when，仅在已确认同页目标所在方向时滚动一次，Android 纵向滑动可用 viewport.region 从当帧圈定正文，业务同步保留原等待。repeat-read 核对等待后能否直接解析 waitPage 返回的稳定帧。repeat-detail 核对集合往返能否用 locateOpened 省去重复进详情，仍要核身、核对归属和当帧目标。blind-back 提示换入口验证返回目标。blind-retry 提示用动作已生效但回执丢失的反例核对只发出一次。新版 tapVerified 的 navigation:true 只用于可逆原生导航，before 同步确认来源和对象，after 同步判断目标。业务写入不得标为导航。';

// A review suggests a local test, never imports or runs the project's kit.
// Independent of the project's kit version. Even old suites can compare
// project-specific normalizers before deciding whether to share a rule.
export function stateReview(quality){
  if(!quality||quality.coverage==='unavailable'||quality.scope==='suite')return;
  const peers=quality.peerReview?.candidates??[];
  const probes=[...new Set(quality.items?.map(i=>i.probe).filter(Boolean))];
  return {
    ...(peers.length&&{compare:peers.map(({flowId,platform})=>({flowId,platform}))}),
    probeFile:fileURLToPath(new URL('./state-probe.mjs',import.meta.url)),
    ...(probes.length&&{probes}),
    next:(peers.length?'按 peerReview 复核另一端候选的目标、操作对象、必验结果和恢复要求。只比较代码，不扩大运行范围。':'按业务目标检索公共方法和其他入口。')+
      '同一业务默认一份流程，含前提、分支、动作顺序、断言和恢复。各端只提供事实及操作。先验起点，按目标选路径，考虑身份、空/已有/边界、未加载、识别不全和写入待回读。可复制 probeFile 到 support/，用 probeSharedFlow 验证实际公共流程，用 probeSharedPolicy 对照两端读法和判断。'
  };
}

export function probePlan(files,quality) {
  if(!files?.kit?.['index.ts']||files.kit['index.ts']==='missing')return;
  if(Object.values(files.kit).some(state=>state!=='current'))return {
    kit:'review',next:'先核实本工程 kit 和依赖的实际导出。无法确认 probeHelper 或签名不适用时，用工程本地样本验证实际方法，保留原 kit。'
  };
  const kinds=['candidate','membership','edit','recovery'];
  const suggested=[...new Set(quality?.items?.map(item=>item.probe).filter(kind=>kinds.includes(kind)))];
  return {
    kit:'current',kinds,...(suggested.length&&{suggested}),
    routing:'lab.route 按本地状态选择一条路径。read 返回 {state:"ready",key}、{state:"pending"}、{state:"unknown"} 或 {state:"unconfirmed"}。paths 只列允许的路径，未知页重读后可按需 assist。每条路径仍须核对原目标。'+entryGuide,
    command:'node support/probe.mjs',
    next:'编写或修改用例时，在获准执行的可信测试工程根目录，先用 support/probe.mjs 导入用例实际用的纯函数和 ../kit/index.ts 的 probeHelper。选适合的 kind，首次运行前执行并核对输出，失败先修再测。只读检查不执行。候选、成员、单条字段、撤销判断分别适用，其他业务用本地反例。不要只测无关示例。',
    membershipExample:"import {probeHelper,compareMembership} from '../kit/index.ts'\nconsole.log(await probeHelper({kind:'membership',run:compareMembership}))"
  };
}

export const authoringPolicy='新建或修改自动化用例先做只读预检。'+reuseGuide+actionGuide+'先按原目标确定什么不能变、什么能随现场变化。常规功能回归从当前状态开始。编写时按目标设计多条本地路径，双端共用业务规则，用平台方法读状态和执行。新 kit 可用 lab.route，旧 kit 先查实际导出。'+entryGuide+'已知状态本地选路，未知页重读后才考虑原会话协助。写入结果不明只回读，不重发。不要为普通功能测试要求清空、换号或多轮专项。明确的空态、上限和恢复目标仍要实测。写完按目标向 project_inspect 传 quality.flowId 或 quality.helper，查 preflight.quality 和缺口。将适用的选择、比对或恢复判断写成用例实际复用的纯函数。在获准执行的可信工程中，首次运行前按 preflight.probes 用 probeHelper 实测适用分支，保留 support/ 下的验证脚本并核对结果。签名不符用本地反例，不为凑调用另写算法。用户明确允许保留变更时，普通任务按数据指引用 keep-current 核实当前结果，保留与恢复分开记录。要求还原的临时写入须验证业务断言失败后的恢复路径。仅当需还原、已确认本次变更且仍获授权、无冲突、可精确撤销时，在 finally 撤销本次增量并回读，保留原失败。别用业务断言通过或整份数据完全符合预期作为清理条件。结果不明先核实，冲突时不覆盖。新 kit 可用 planRecovery。viewport-filter 提示复核可滚动列表是否被整页排除，按编写指引用仅屏外标记的快照验证当前可见候选。复查 preflight.authoring.executionInputs，离线脚本放 support/。新写用例或调整导入后，在获准加载工程时用 case_discover 按目标平台核实模块能加载、标签能选中。核实成功再开始正式运行。调试只验证具体疑点，正式验收覆盖原范围。先区分业务约束与现场样本。非指定对象按条件动态选择，绑定身份再操作，按原基线核对增量，按用户决定保留或恢复。写完再用 draft:true 和原查询复查 preflight.reuse.review，检查 branch-check、顺序依赖、吞错、固定等待和自证断言。明确要求集合增删并恢复原数据时优先复用 lab.roundTrip，检查 duplicate-check 和 count-only，按随包指引核对每组固定三项及空态前提。分别核实到页、加载结果和可选性。明确空态不能报导航失败，缺少候选也不能证明空态。新 kit 可用 classifyCandidatePage 区分状态，用 selectCandidate 选目标、compareMembership 核对增量与恢复。app-restart 提示核实是否用重启代替正常返回或刷新。核对清单与各分支断言，复核空列表前提、固定候选和节点缺失断言。账号读取与返回导航分开，新 kit 用 accountNavigation。视觉检查核对同一步截图，能定位不证明可见或可点。提示不等于缺陷，无提示也要推演换数据的情况，保留真正的必验条件。viaHelper 是同方法已核验的经验，先对照适用范围和反例。遇到 recheck 先核实，stepEvidence 只作局部线索。中断后用 run_list 传 resume:true 只读续查，复验用 run_report 传 compareRunId 查缺端、缺项和未命中调用者。共享前核实依赖，修改后复测受影响用例。只读公共定位查询失效时按编写指南用 case_repair 在副本复验，保留对象和业务断言。沿用已有授权，不重复问。保存固定用例时用 planSteps 或 testlab.steps 声明顶层业务步骤，动态流程只声明稳定阶段。编写期用 debug，单步疑点用 debugStep 和 select.step，独立场景用 select.caseTag。失败后按 localPlan 并行核实恢复、检查 executionReview 和公共方法，修复并离线验证。原因明确且复验条件满足时直接按原目标正式复验。修复后按完整范围复验，明确正式运行才用 regression。最新正式报告已满足原目标时无需补调试记录或重复正式回归。';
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

function recovery(attempt,kept) {
  // Step evidence can arrive before onTestEnd. A killed worker may
  // never send that last event, so retain the outstanding obligation.
  const state=new Map();
  const observed=attempt.observations.filter(item=>item.kind==='restore');
  const records=attempt.restoration??observed;
  for (const item of records) {
    if (item.value==='pending') state.set(item.label,(state.get(item.label)??0)+1);
    if (item.value==='verified') state.set(item.label,Math.max(0,(state.get(item.label)??0)-1));
    if (item.value==='kept'&&kept&&state.get(item.label)===1) {
      state.delete(item.label);
      kept.push(item.label);
    }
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

// Only new catalog launches preserve the original project set. Older
// partialSelection flags can also mean a case filter. Never reconstruct
// their scope from today's manifest or use it for a strict round trip.
function unselectedCatalogProjects(p) {
  const {catalogProjects:all,projects}=p;
  if(p.partialSelection!==true||!p.catalogId||!p.catalogKey||(p.purpose??'regression')!=='regression'||
     p.caseTag||p.debugStep||p.previous||p.failedTests||p.repair||p.writeOriginal||p.unattended||p.stability||p.catalogSpecial||
     !Array.isArray(all)||all.length>16||new Set(all).size!==all.length||
     !all.every(name=>typeof name==='string'&&/^[\w.-]{1,64}$/.test(name))||
     !Array.isArray(projects)||!projects.length||projects.length>=all.length||new Set(projects).size!==projects.length||
     !projects.every(name=>all.includes(name)))return;
  return all.filter(name=>!projects.includes(name));
}

// Never merge assertions from earlier attempts into a passing retry.
// A later green test also cannot certify cleanup of a failed attempt.
export function assessRun(cases,row,planned,errors,params,plannedByProject={},retained=[]) {
  const unresolved=[], groups=new Map();
  // The runner's durable decision and the kit's matching pending/kept pair
  // are both required. Neither can turn a failed attempt into a pass.
  const keep=params.disposition==='keep-current';
  const decisions=new Map();
  if(keep)for(const project of retained)if(params.projects.includes(project))decisions.set(project,[]);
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
      for (const label of recovery(entry,decisions.get(item.project))) unresolved.push({caseId:item.caseId,attempt,label});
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
  const confirmedProjects=[...decisions].filter(([,pairs])=>pairs.length===1).map(([project])=>project);
  const retention=keep?{confirmed:confirmedProjects.length===params.projects.length&&retained.length===params.projects.length,
    projects:confirmedProjects,restored:false}:undefined;
  const allVerified=(!keep||retention.confirmed)&&!changedCode.length&&row.state==='passed' && !errors.length && asserted>0 && asserted===verification.length &&
    !missing && !missingChecks.length && !missingProjects.length && !unresolved.length &&
    results.every(p=>!p.invalidChecks.length);
  const formal=allVerified&&params.purpose!=='debug'&&!params.previous&&!retried&&results.every(p=>p.required>0);
  const unselectedProjects=unselectedCatalogProjects(params);
  return {verification,acceptance:{
    asserted,missing,missingChecks,missingProjects,byProject,unresolved,retried,...(retention&&{retention}),
    notRun:missing+verification.filter(v=>v.status==='not_run').length,
    unverified:verification.filter(v=>v.status==='unverified').length,
    allVerified,...(changedCode.length&&{changedCode}),
    // Unexpected dependency projects must not expand a scoped receipt.
    ...(unselectedProjects&&{unselectedProjects,selectedRegression:formal&&groups.size===params.projects.length}),
    fullRegression:formal&&!params.partialSelection&&(!params.catalogProjects||
      params.catalogProjects.length===params.projects.length&&params.catalogProjects.every(p=>params.projects.includes(p))),
  }};
}

function firstIncident(attempts) {
  for(const [attempt,entry] of attempts.entries()) {
    const observations=entry.observations??[];
    // A close probe is context only: it happened after the work.
    const offline=observations.find(o=>o?.kind==='deviceNetwork'&&o.value==='offline'&&o.phase!=='close');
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
  // step.begin order places an enclosing step before its children. A caught
  // probe within a completed successful parent should not hide a later failure.
  const parents=new Set(),resolved=new Set();
  for(const step of steps){
    if(step.stepId==null)continue;
    if(resolved.has(step.parentId)||(!step.error&&millis(step.durationMs)))resolved.add(step.stepId);
    if(step.error&&step.parentId!=null)parents.add(step.parentId);
  }
  return steps.find(step=>step.error&&!parents.has(step.stepId)&&!resolved.has(step.stepId));
}

// Do not carry raw errors, page content or user-defined titles into the review.
// These are symptoms and discriminating checks, never automatic replay permission.
const nextByKind=new Map([
  ['no-frame','首次观察未完成，先核对驱动连接和应用前台。'],
  ['adb','先核对 ADB 连接与设备授权。'],
  ['accessibility','检查设备无障碍树采集。'],
  ['unmet','已完成观察但条件未命中，核对实际页面、对象和等待条件。'],
  ['unstable','曾命中目标，核对页面变化和所需稳定时长。'],
  ['wait','检查超时发生在读屏、条件判断还是目标等待。'],
  ['LOCATOR_AMBIGUOUS','多个候选，限定当前窗口和目标对象后重新定位，不能任取一个。'],
  ['LOCATOR_COVERED','核实当前窗口、视口和遮挡，移动后重新定位。'],
  ['LOCATOR_MISSING','核实所在页面、目标归属及实际标识。'],
  ['LOCATOR_UNKNOWN','先核对快照完整性、控件可见范围和应用归属。'],
  ['LOCATOR_DISABLED','核实控件启用条件和当前状态。'],
  ['ACTION_UNCERTAIN','回执不明，先只读核实原对象和操作结果，不重放。'],
  ['ACTION_BLOCKED','核对驱动是否确认未发送，并重新核实前提。'],
  ['READ_FAILED','核实读屏阶段、驱动和前台。缺帧不能证明动作未发出。'],
  ['READ_CANCELLED','核查本次读屏取消原因和设备连接。'],
  ['DIALOG_BLOCKED','核对当前弹窗归属、业务目标和已有授权。'],
  ['ACCOUNT_NAVIGATION','身份读取后未确认返回目标，先查实际所在页面。'],
  ['PAGE_ROUTE_UNKNOWN','入口未识别，核实当前页面和可安全返回的路径，不盲目返回。'],
  ['PAGE_ROUTE_UNCHANGED','已尝试一次导航，先只读核对目标，不重发动作。'],
  ['TARGET_CHANGED','核对目标页面或控件是否已经变化，在新快照上重新定位。'],
  ['NAVIGATION_UNCHANGED','点击后未确认页面切换，先只读核对目标，不重复点击。'],
  ['BACK_UNCONFIRMED','返回手势未确认页面切换。先回读前台和原目标，再检查当前窗口内是否有唯一可操作的返回控件。'],
  ['unknown','已记录原始异常，但当前证据不足。先核对原业务步骤和首个异常。'],
  ['cleanup','核对原操作、数据归属和恢复回读，结果未知时不重放。'],
  ['assertion','核实原断言与业务结果，保留失败证据。'],
]);

// Historical runners serialize only a message. Accept the kit's bounded fields
// from this very error, not numbers in other steps or sample-only attachments.
function errorSymptom(raw){
  if(typeof raw!=='string')return;
  const error=raw.replace(/^Error:\s*/,'');
  let kind;
  const facts={};
  if(error.startsWith('WAIT_TIMEOUT · ')){
    kind='wait';
    const counts=/已完成 (\d{1,7}) 次观察，命中 (\d{1,7}) 次/.exec(error);
    if(counts&&+counts[2]<=+counts[1]){
      facts.completed=+counts[1];
      facts.matched=+counts[2];
      if(facts.completed)kind=facts.matched?'unstable':'unmet';
      else if(error.includes('读取设备页面超时'))kind='no-frame';
      const tail=/末段连续 (\d{1,7}) 帧原生画面一致，核对 (\w+)/.exec(error);
      if(tail&&waitRoutes.has(tail[2])&&+tail[1]>=4&&+tail[1]<=facts.completed-facts.matched){
        facts.sameFrames=+tail[1];
        facts.route=tail[2];
      }
    }
  }else if(error.trim()==='The back swipe changed nothing.')kind='BACK_UNCONFIRMED';
  else if(error.startsWith('Android snapshot helper failed: adb timed out'))kind='adb';
  else if(error.startsWith('Android snapshot helper failed: accessibility timed out'))kind='accessibility';
  else if(error.startsWith('Android automation helper output could not be parsed')){
    kind='ACTION_UNCERTAIN';
    facts.reason='helper-parse';
  }else{
    const code=/^([A-Z_]+) · /.exec(error)?.[1];
    if(!nextByKind.has(code))return;
    kind=code;
    if(kind==='ACTION_UNCERTAIN'&&error.includes(' [helper-parse]'))facts.reason='helper-parse';
    if(kind==='PAGE_ROUTE_UNKNOWN'||kind==='PAGE_ROUTE_UNCHANGED'){
      const same=/ · 连续 (\d{1,7}) 帧原生画面一致/.exec(error);
      if(same&&+same[1]>=4)Object.assign(facts,{sameFrames:+same[1],route:'native'});
    }
  }
  const timing=/ · agent-device (\d{1,7}) 次 (\d{1,9}) ms，最长 (\d{1,9}) ms，收到 (\d{1,7}) 帧/.exec(error);
  if(timing&&+timing[4]<=+timing[1]){
    facts.requests=+timing[1];
    facts.requestMs=+timing[2];
    facts.frames=+timing[4];
    const interval=/，轮询间隔 (\d{1,9}) ms/.exec(error);
    if(interval)facts.intervalMs=+interval[1];
  }
  return {kind,facts};
}

// Cards also read historical runs and project-local kit copies. Summarize
// only known polling evidence. The detailed report retains the raw errors.
export function waitSummary(raw){
  if(typeof raw!=='string'||!/^(?:Error:\s*)?WAIT_TIMEOUT · (?:读取设备页面超时|目标状态未稳定|等待条件未满足) · /.test(raw))return raw;
  const {kind,facts}=errorSymptom(raw);
  if(kind==='no-frame'&&raw.includes('尚无完整观察'))return '首次读屏未完成。请检查设备连接和应用是否在前台。';
  if(kind!=='unstable'&&kind!=='unmet')return raw;
  const {completed,matched,sameFrames,route}=facts;
  // Keep specific diagnoses such as a covered control or an incomplete
  // snapshot. A timeout alone does not prove that a target is offscreen.
  if(!/次，上次(?:条件未满足|命中后尚未满足稳定时长)(?: · |$)/.test(raw))return raw;
  let message=matched?'等待超时。观察 '+completed+' 次，曾有 '+matched+' 次满足条件，未能持续到要求的时长。':
    '等待超时。已读取页面 '+completed+' 次，均未满足条件。';
  if(sameFrames)message+='最后 '+sameFrames+' 次读到的原生页面结构相同。';
  if(/第 \d+ 次观察耗时 \d+ ms 未完成/.test(raw))message+='最后一次读屏未完成。';
  if(route==='viewport')message+='请核对目标是否在可见区域内。';
  if(route==='webview'||raw.includes('原生快照含 WebView'))message+='网页内容需单独核实。';
  return message;
}

const incidentKinds=new Map([...nextByKind.keys()].filter(k=>/^[A-Z_]+$/.test(k))
  .map(k=>[k.toLowerCase().replaceAll('_','-'),k]));
incidentKinds.set('timeout','wait');
incidentKinds.set('assertion','assertion');
const cleanupPhases=new Set(['ownership','restore','verify-restore','readback','finish']);

// Canonical incidents preserve the original issue even if cleanup or account
// verification replaced it at the failing leaf. Never reuse that leaf's title
// or timings for a different failure. One attempt contributes one primary item.
function symptom(attempt,attemptIndex){
  const leaf=failedLeaf(attempt?.steps);
  const nested=errorSymptom(leaf?.error);
  const direct=nested??errorSymptom(attempt?.error);
  let primary;
  const cleanup=[];
  for(const [observationIndex,row] of (attempt?.observations??[]).entries()){
    if(row?.kind!=='incident')continue;
    const kind=incidentKinds.get(row.value);
    if(cleanupPhases.has(row.phase)){
      if(cleanup.length<5)cleanup.push({observationIndex,phase:row.phase,kind:kind??'unknown'});
    }else if(!primary&&['capture','work','identity','account-navigation'].includes(row.phase)){
      primary={observationIndex,phase:row.phase,kind};
    }
  }
  const pages=timedOutPages(attempt);
  // 'timeout' is intentionally lossy in the kit's incident stream. Prefer
  // same-attempt progress if available, without promoting a cleanup timeout.
  let kind=primary?.kind;
  if(primary?.phase==='account-navigation'&&direct?.kind==='ACCOUNT_NAVIGATION')kind=direct.kind;
  if(kind==='wait'&&['no-frame','unstable','unmet','adb','accessibility'].includes(direct?.kind)&&!cleanup.length)
    kind=direct.kind;
  if(!kind&&primary&&cleanup.length)kind='unknown';
  kind??=direct?.kind??(pages.length?'unmet':cleanup.length?'cleanup':primary?'unknown':undefined);
  if(!kind)return;
  const evidence={attemptIndex};
  if(primary)Object.assign(evidence,{observationIndex:primary.observationIndex,phase:primary.phase});
  // The cleanup phase can emit the same code as the initial failure. In this
  // case no phase-to-step link is available, so keep only the original record.
  const useDirect=direct?.kind===kind&&!(primary&&cleanup.some(row=>row.kind===kind));
  if(useDirect)Object.assign(evidence,direct.facts);
  let title;
  if(useDirect&&nested){
    title=leaf.title;
    evidence.stepIndex=attempt.steps.indexOf(leaf);
    if(millis(leaf.durationMs))evidence.durationMs=leaf.durationMs;
  }
  return {kind,title,evidence,...(cleanup.length&&{cleanup}),...(pages.length&&{pages})};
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
const pageAdvice=new Map([
  ['placeholder','页面仍是占位内容。先核实数据请求和填充条件，不能据此判定退出登录。'],
  ['loading','页面仍在加载。核对目标请求、响应和加载完成标志。'],
  ['empty','出现空态。核实范围、筛选和请求结果，保留原空态断言。'],
  ['error','页面提示异常。核对目标请求和实际错误来源。'],
  ['auth-required','页面提示需要认证。先核实会话、账号和测试目标，再按原授权处理。'],
  ['ready','项目报告数据已就绪。核实当前对象、可见区域和实际等待条件。']
]);

export function pageSignalAdvice(data,phase){
  if(data?.kind!=='pageSignal'||data.phase!==phase||!waitRoutes.has(data.route)||
     !Number.isSafeInteger(data.frames)||data.frames<4||data.frames>1000000)return;
  return pageAdvice.get(data.value);
}

// Only correlate() can put the same request object in both lists. Do not
// accept lookalike HTTP attachments, or guess the cause from background traffic.
function requestClues(network,c,attempt,step){
  if(!step?.stepId||network?.platform!==c.project||!network.requests?.length)return;
  const linked=new Set(step.evidence?.filter(r=>r?.kind==='http').map(r=>r.data));
  const counts={};
  for(const row of network.requests){
    if(!linked.has(row)||row.source!=='device'||row.association!=='time'||row.caseId!==c.caseId||
       row.attempt!==attempt||row.stepId!==step.stepId||!Number.isInteger(row.status))continue;
    const code=row.status;
    const key=code===0?'noResponse':code===401?'unauthorized':code===403?'forbidden':
      code>=500&&code<600?'serverError':undefined;
    if(key)counts[key]=(counts[key]??0)+1;
  }
  if(Object.keys(counts).length)return counts;
}

// A gesture and its subsequent read-only wait may be separate operations
// within one step. The reply alone cannot establish whether content moved.
function scrollClue(facts,evidence,helperError){
  const scrolls=facts.filter(r=>r?.kind==='pageScroll');
  const ends=facts.filter(r=>r?.kind==='pageWait'&&r.phase==='timeout');
  if(scrolls.length!==1)return;
  const row=scrolls[0];
  if(row.outcome!=='unconfirmed'||!['received','unknown','not-sent'].includes(row.receipt)||
     !['up','down'].includes(row.direction)||!Number.isSafeInteger(row.frames)||row.frames<5||row.frames>1000000)return;
  const scroll={receipt:row.receipt,direction:row.direction,outcome:'unconfirmed'};
  if(helperError){
    const {dispatch,reply}=row.helper??{};
    if(!['no','unknown','unspecified'].includes(dispatch)||
       !['unavailable','empty','crash','aborted','failed','truncated','protocol','result','other'].includes(reply)||
       row.receipt!==(dispatch==='no'?'not-sent':'unknown')||row.receipt!==helperError)return;
    return {...scroll,helper:{dispatch,reply}};
  }
  if(evidence.route!=='viewport'||evidence.matched!==0||ends.length!==1||ends[0].route!==evidence.route||
     ends[0].frames!==evidence.sameFrames)return;
  return scroll;
}

// The helper can wrap a missing ADB target during either snapshot or
// installation. Match only its first line and never copy the device ID.
function missingAdbTarget(raw){
  if(typeof raw!=='string')return false;
  const line=raw.split(/\r?\n/,1)[0].replace(/^Error: /,'');
  return /^Android snapshot helper failed: (?:Android snapshot helper failed before returning parseable output: |Failed to install Android snapshot helper: device '[^'\r\n]{1,256}' not found: )?adb: device '[^'\r\n]{1,256}' not found$/.test(line);
}

function mobileDiagnostic(report,c,attemptIndex,issue,hold,assertion){
  if(!['android','ios'].includes(c.project))return;
  const {kind,evidence={}}=issue??{};
  const stepIndex=evidence.stepIndex;
  const step=c.attempts[attemptIndex].steps?.[stepIndex];
  const facts=(step?.evidence??[]).filter(r=>r?.kind==='observe').map(r=>r.data);
  const waiting=['wait','unmet','unstable'].includes(kind);
  const offline=facts.some(r=>r?.kind==='deviceNetwork'&&r.value==='offline'&&r.phase==='check');
  // Multiple waits can share a step. Discard ambiguous or stale samples.
  const terminal=facts.filter(r=>r?.kind==='pageSignal'&&r.phase==='timeout');
  const last=terminal.length===1&&terminal[0];
  const hint=waiting&&pageSignalAdvice(last,'timeout')&&last.frames===evidence.sameFrames&&
    last.route===evidence.route&&facts.filter(r=>r?.kind==='pageWait'&&r.phase==='timeout').length<=1
    ?last.value:undefined;
  const requests=requestClues(report.network,c,attemptIndex,step);
  const error=c.project==='android'&&typeof step?.error==='string'?step.error.replace(/^Error:\s*/,''):'';
  const helperError=error.startsWith('ACTION_UNCERTAIN · 滚动结果未确认，请先回读，勿重复操作 [helper-parse]')?'unknown':
    error.startsWith('ACTION_BLOCKED · 驱动未发送滚动操作 [helper-parse]')?'not-sent':undefined;
  const scroll=(waiting||helperError)&&scrollClue(facts,evidence,helperError);
  const result={...(step&&{stepIndex}),...(offline&&{deviceOffline:true}),...(hint&&{page:hint}),
    ...(requests&&{requests}),...(scroll&&{scroll})};
  const finish=(focus,next)=>({...result,focus,next});
  // A failed account read or cleanup can mask the leaf. Keep its bounded
  // evidence separate: a rejected gesture never settles an earlier write.
  const attempt=c.attempts[attemptIndex];
  const leaf=failedLeaf(attempt.steps);
  const cause=errorSymptom(leaf?.error);
  if(c.project==='android'&&missingAdbTarget(leaf?.error)){
    result.stepSignal={stepIndex:attempt.steps.indexOf(leaf),kind:'adb',reason:'device-not-found',
      next:'读屏时 ADB 找不到目标设备。核对原设备连接与授权，重新识别后只读核实原状态，不重放操作。'};
  }else if(hold&&cause?.kind==='unmet'&&cause.facts.sameFrames>=4){
    const {completed,matched,sameFrames,route}=cause.facts;
    result.stepSignal={stepIndex:attempt.steps.indexOf(leaf),kind:'unmet',completed,matched,sameFrames,route,
      next:'多次读到相同画面但条件未命中。核对该步骤的页面、数据和判断条件，不能据此重发动作。'};
  }else if(cause&&['ACTION_BLOCKED','ACTION_UNCERTAIN','READ_FAILED'].includes(cause.kind)){
    const rejected=cause.kind==='ACTION_BLOCKED'&&/^(?:Error: )?ACTION_BLOCKED · 目标(?:当前不可点击|被遮挡)(?:$|，| · )/.test(leaf.error);
    result.stepSignal={stepIndex:attempt.steps.indexOf(leaf),kind:cause.kind,
      next:rejected?'查同一步遮挡和命中状态。只有驱动确认未派发的可逆导航才可在用例内复核同页同目标后再试一次。':nextByKind.get(cause.kind)};
  }
  if(hold&&typeof attempt.error==='string'&&/^(?:Error: )?WRITE_RECOVERY_BASELINE · 原运行保存了恢复基线，但本次没有提供解码方法(?:\r?\n|$)/.test(attempt.error))
    return finish('readback','恢复入口缺少原基线解码方法。核实原运行的编码方案和本次 baseline.decode，保留原号，不以当前数据替换基线。');
  if(hold)return finish('readback',kind==='ACTION_UNCERTAIN'?nextByKind.get(kind):
    '先只读核对原号数据与恢复凭据，不重放。同步核查失败步骤和独立原因。');
  if(kind==='assertion'||assertion&&!kind)return finish('assertion',nextByKind.get('assertion'));
  if(result.stepSignal?.kind==='adb')return finish('driver',result.stepSignal.next);
  if(['adb','accessibility','no-frame'].includes(kind))return finish('driver',nextByKind.get(kind));
  if(kind==='READ_FAILED')return finish('driver',nextByKind.get(kind));
  if(offline)return finish('device-network','同一步检测到设备无默认网络。恢复后重新核实当前状态，保留原断言。');
  if(scroll){
    const receipt={unknown:'滚动回执不明',received:'收到滚动回执','not-sent':'驱动未发送滚动'}[scroll.receipt];
    return finish('scroll',receipt+'，同一步未确认目标。比对前后画面、滚动区域和实际位移，核实工程 kit 的滚动回读能力。不盲目重发手势或续等。');
  }
  if(requests)return finish('request','核实同时段异常请求是否属于目标服务和本次操作。无响应也可能是代理转发失败，401 与 403 分别核实认证和权限。');
  if(hint)return finish(hint==='auth-required'?'auth':hint==='ready'?'condition':'data',pageAdvice.get(hint));
  if(kind==='ACTION_BLOCKED')return finish('target',result.stepSignal?.next??nextByKind.get(kind));
  if(kind?.startsWith('LOCATOR_'))return finish('locator',nextByKind.get(kind));
  // This is authoring advice for a verified prerequisite, never permission
  // to replay the triggering gesture or to replace a first-load assertion.
  if(!assertion&&kind==='unmet'&&evidence.phase==='identity'&&evidence.route==='native'&&
     evidence.sameFrames>=4&&evidence.matched===0&&!terminal.length&&
     !c.attempts[attemptIndex].restoration?.length)
    return finish('insufficient','核身连续读到相同页面，先核实数据加载、页面和原账号线索。仅在确认无待处理写入且可安全返回时，用 lab.ensure 在原期限内只读重进一次，重新完整核身。保留首次异常，不重放原操作。');
  if(waiting&&evidence.completed>=4&&evidence.matched===0)
    return finish('insufficient','连续读屏未命中。先核对页面数据是否到齐、目标请求与服务状态，不能推断掉线或定位错误。');
  if(waiting)return finish('condition',nextByKind.get(kind));
  return finish('insufficient',nextByKind.get('unknown'));
}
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

function inProgress(report,c,attempt){
  return report.run?.state==='running'&&!report.projectStates?.[c.project]&&!c.result&&
    !!attempt&&!attempt.status&&attempt===c.attempts.at(-1);
}

// Per attempt, not per case. A later success, a blocked check and an
// assertion mismatch can coexist. Never infer a product fault from a timeout.
export function executionReview(report,params,receipts=[]){
  const items=[],states=new Map();
  let total=0;
  for(const [caseIndex,c] of report.cases.entries()){
    for(const [attemptIndex,a] of c.attempts.entries()){
      const facts=a.observations??[];
      const groups=groupResults(facts);
      const mismatches=(a.checks??[]).filter(v=>v&&Object.hasOwn(v,'expected')&&
        Object.hasOwn(v,'actual')&&!isDeepStrictEqual(v.expected,v.actual)).length;
      const failed=groups.filter(g=>g.value==='failed').length;
      const blocked=groups.filter(g=>g.value==='blocked'||g.value==='error').length;
      const pending=groups.filter(g=>g.value==='not_run').length;
      const recoveryOpen=report.acceptance?.unresolved?.some(r=>r.caseId===c.caseId&&r.attempt===attemptIndex);
      const uncertain=facts.some(f=>f.kind==='incident'&&f.value==='action-uncertain');
      const issue=symptom(a,attemptIndex);
      // The kit registers restoration before work begins. Keep the write
      // guard intact, but don't diagnose that registration as a lost reply.
      const pendingOnly=recoveryOpen&&inProgress(report,c,a)&&!issue&&!a.error&&!failedLeaf(a.steps)&&
        a.restoration?.some(r=>r.value==='pending')&&!a.restoration.some(r=>r.value==='unverified');
      const hold=(recoveryOpen&&!pendingOnly)||uncertain||issue?.kind==='ACTION_UNCERTAIN'||!!issue?.cleanup;
      const assertion=mismatches||failed||issue?.kind==='assertion'||
        facts.some(f=>f.kind==='incident'&&f.phase==='work'&&f.value==='assertion');
      const prerequisite=blockedPrerequisite(facts);
      const timeout=timedOutPages(a).length>0;
      const undeclared=timeout&&facts.some(f=>f.kind==='pageDecision'&&f.reason==='undeclared');
      if(!hold&&!assertion&&!blocked&&!prerequisite&&!['failed','timedOut','interrupted'].includes(a.status))continue;
      total++;
      if(items.length>=8)continue;
      const diagnostic=mobileDiagnostic(report,c,attemptIndex,issue,hold,assertion);
      const offline=diagnostic?.deviceOffline;
      const obstacle=offline?'network':prerequisite?'prerequisite':blocked?'dependency':
        diagnostic?.stepSignal?.kind==='adb'||['adb','accessibility','no-frame'].includes(issue?.kind)?'driver':
        issue?.kind?.startsWith('LOCATOR_')?'locator':timeout||['unmet','unstable','wait'].includes(issue?.kind)?'wait':'unknown';
      items.push({caseIndex,attemptIndex,project:c.project,mismatches,failed,blocked,pending,
        business:assertion?'preserve-evidence':'undetermined',obstacle,
        action:hold?'readback-first':undeclared?'review-wait':obstacle==='locator'?'check-target':'inspect',
        ...(undeclared&&{undeclaredWait:true}),...(diagnostic&&{diagnostic})});
    }
  }
  for(const {body,at} of receipts){
    const {key,state,scope,frameOffered}=JSON.parse(body);
    if(!scope||!key)continue;
    const current=states.get(key)??{project:scope.project,attempt:scope.attempt,start:Date.parse(at)};
    current.state=state;
    if(frameOffered)current.frameOffered=true;
    if(state==='delivered')current.delivered=true;
    current.last=Date.parse(at);
    states.set(key,current);
  }
  if(!params.assistance&&!states.size&&!total)return;
  const requests=[...states.values()];
  const ended=['passed','failed','error','cancelled','interrupted'].includes(report.run.state);
  const assistance={enabled:params.assistance===true,requests:requests.length,
    framesOffered:requests.filter(r=>r.frameOffered).length,delivered:requests.filter(r=>r.delivered).length,
    verified:requests.filter(r=>r.state==='verified').length,
    outcomes:requests.slice(0,8).map(({project,attempt,state,start,last})=>({project,attempt,
      state:ended&&state==='pending'?'closed':ended&&['sending','delivered','armed','verifying'].includes(state)?'unconfirmed':state,
      ...(last>=start&&{observedMs:last-start})}))};
  return {assistance,items,total,truncated:total>items.length||requests.length>8,
    next:['附图只证明工具构造了图片回复，送达只表示建议已交给执行器，verified 只证明前提。业务结果单独核实。',
      items.some(i=>i.diagnostic?.focus==='scroll')&&'先核对同一步滚动区域和前后可见内容。不要用回执推断实际位移。',
      items.some(i=>['request','data','insufficient','device-network'].includes(i.diagnostic?.focus))&&'diagnostic 是核查方向。请求只按发起时间关联，先用 network_list 核对目标和来源。按需用同环境已配置的 http_request health=true 检查宿主，不能代替设备证据。证据不足不改定位、不重登、不重启。',
      total&&'保留各次断言差异，核实同一对象和原预期后再判产品问题。独立检查继续。写入或恢复不明先只读回查，不重放。可独立修复公共方法并离线验证反例。',
      items.some(i=>i.undeclaredWait)&&'同次尝试有未声明等待和超时，对照步骤确认是否相关。分开检查已到页、加载和候选可用性。仅可逆入口声明 entry 与 assist，不给业务断言加导航。'
    ].filter(Boolean).join('')};
}

export function failureReview(cases,previous=[]) {
  const prior=new Map(previous.map(c=>[c.caseId,c]));
  const items=[];
  let total=0;
  for(const c of cases){
    if(c.result!=='failed')continue;
    const index=c.attempts.length-1;
    const first=index>0&&symptom(c.attempts[0],0);
    const now=symptom(c.attempts[index],index)??(first&&{kind:'unknown',evidence:{attemptIndex:index}});
    if(!now)continue;
    total++;
    if(items.length>=8)continue;
    const old=prior.get(c.caseId);
    const then=old?.result==='failed'&&old.project===c.project&&symptom(old.attempts.at(-1),old.attempts.length-1);
    const {title,...details}=now;
    const repeated=!!(title&&then&&then.kind===now.kind&&then.title===title&&then.evidence.route===now.evidence.route);
    const next=now.kind==='unmet'&&now.evidence.route?waitRoutes.get(now.evidence.route):nextByKind.get(now.kind);
    items.push({caseId:c.caseId,project:c.project,...details,next,...(repeated&&{repeated}),
      ...(first&&{first:{kind:first.kind,evidence:first.evidence,...(first.cleanup&&{cleanup:first.cleanup})}})});
  }
  if(items.length)return {items,total,truncated:total>items.length,next:'写入结果不明先只读回查。evidence 按尝试、步骤或观察的零起始下标查原报告。首轮症状见 first，回读与恢复异常见 cleanup。用 compareRunId 对照上轮，repeated 仅表示同一步同类症状。没有新证据或变化不原样重跑。核实数据时同步排查独立原因。修复已验证且允许再次运行时按原范围复验，无需例行局部试跑。'};
}

// The report keeps the append-only history. Only a revision of the same
// finding can replace its evidence for triage and lesson verification.
export function currentDiagnoses(history){
  const latest=new Map();
  for(const d of history)latest.set(JSON.stringify([d.caseId,d.category,d.issueKey]),d);
  return [...latest.values()];
}

// A recorded cause is evidence for investigation, never replay permission,
// proof that the repair happened, or a change to the original verdict.
export function diagnosisReview(history){
  if(!history?.length)return;
  const items=currentDiagnoses(history).map(({id,caseId,category,issueKey,verified,missing})=>{
    const action=category==='product'?'preserve_product':
      !verified.length||missing.length?'investigate':
      category==='test'?'repair_offline':
      ['data','environment'].includes(category)?'check_conditions':'investigate';
    return {id,caseId,category,issueKey,verified:verified.length,missing:missing.length,action};
  });
  const next=[
    '按原因分别处理，保留原失败、产品异常、断言和未执行项。写入结果不明先回读，不重放。',
    items.some(i=>i.action==='repair_offline')
      ?'即使现场受阻，在已有修改授权内也要独立修复用例或公共方法，用离线反例验证并核对调用者。可用 task_checkpoint 时将这项工作随 plan 一起登记到 followups，附验证证据或具体阻塞原因。'
      :'核对是否还有能独立修复的用例问题，有证据时另用 diagnosis_save 记录。缺证据先查证。',
    '离线验证与正式复验分开，诊断不授予重跑权限。可与原号核验并行查修，明确修复并排除阻塞后可直接按原授权正式复验。'
  ].join('');
  return {items,next};
}

// Keep the full evidence available by runId without returning every step to the model.
export function briefReport({run,team,summary,checkProgress,screenshots,acceptance,verification,errors,cases,projectStates}) {
  const missing=new Map(verification.filter(v=>v.status!=='assertion_recorded').map(v=>[v.caseId,v]));
  const exceptions=cases.filter(c=>{
    if(!missing.has(c.caseId))return false;
    const a=c.attempts.at(-1);
    if(!inProgress({run,projectStates},c,a))return true;
    return c.attempts.length>1||a.error||failedLeaf(a.steps)||firstIncident(c.attempts)||
      a.restoration?.some(r=>r.value==='unverified')||
      a.checks?.some(v=>v&&Object.hasOwn(v,'expected')&&Object.hasOwn(v,'actual')&&!isDeepStrictEqual(v.expected,v.actual));
  });
  return {run,team,summary,...(checkProgress&&{checkProgress}),screenshots,acceptance,errors:errors.slice(0,3),exceptions:exceptions.slice(0,12)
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
    const attempts=c.attempts.flatMap((a,attemptIndex)=>{
      const phases=[...new Set((a.observations??[]).filter(o=>o?.kind==='deviceNetwork'&&
        o.value==='offline'&&['open','check','close'].includes(o.phase)).map(o=>o.phase))];
      return phases.length?[{attemptIndex,phases}]:[];
    });
    if(attempts.length)items.push({caseId:c.caseId,project:c.project,attempts,phases:[...new Set(attempts.flatMap(a=>a.phases))]});
    if(items.length>=8)break;
  }
  if(items.length)return {items,next:'设备曾无默认网络。按 attempts 分开核对，open 和 close 仅说明开关会话时的状态。同一步 check 检出断网时优先核实环境受阻。保留原断言，不跨步骤或尝试推断退出登录、服务故障或产品缺陷。'};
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

// Use only readReport's step intervals and canonical observations. A step's
// attachments repeat evidence and can contain arbitrary application data.
const millis=n=>Number.isSafeInteger(n)&&n>=0;
function hostTime(value){
  return typeof value==='string'?Date.parse(value):value;
}

// Emit the parts of a step that are not covered by any of its direct children.
// Sweeping these pieces across attempts and projects counts parallel siblings
// once and never mistakes nested work for concurrent work.
function ownIntervals(node,edges,segments){
  let cursor=node.start,own=0;
  const add=end=>{
    if(end>cursor){
      edges.push([cursor,1],[end,-1]);
      segments?.push([cursor,end]);
      own+=end-cursor;
    }
  };
  for(const child of node.children.sort((a,b)=>a.start-b.start)){
    add(Math.min(child.start,node.end));
    cursor=Math.max(cursor,child.end);
  }
  add(node.end);
  return own;
}

// Titles stay local to a single attempt. Equal titles are a lead for a
// human or agent, not proof that two operations have the same effect.
function unionMs(intervals){
  let end=0,total=0;
  for(const [a,b] of intervals.sort((x,y)=>x[0]-y[0])){
    total+=Math.max(0,b-Math.max(end,a));
    end=Math.max(end,b);
  }
  return total;
}

function stepTimeline(steps,location,edges,ranking,gaps,repeated){
  const nodes=[],byId=new Map();
  const groups=new Map();
  let complete=true,consistent=true;
  for(const [stepIndex,step] of steps.entries()){
    const {stepId,parentId,atMs:start,durationMs}=step;
    const valid=millis(start)&&millis(durationMs)&&millis(start+durationMs);
    const parent=parentId==null?undefined:byId.get(parentId);
    // The reporter assigns an id at step.begin, before nested steps begin.
    // Reject missing/duplicate ids, forward references and self cycles.
    if(typeof stepId!=='string'||!stepId||byId.has(stepId)||(parentId!=null&&!parent)){
      complete=false;
      gaps.add('hierarchy');
    }
    const node={stepIndex,start,end:valid?start+durationMs:undefined,children:[]};
    byId.set(stepId,node);
    nodes.push(node);
    if(!valid){
      consistent=false;
      gaps.add('step-time');
      if(parent)parent.incomplete=true;
      continue;
    }
    if(parent&&parent.end!==undefined){
      parent.children.push(node);
      if(start<parent.start||node.end>parent.end){
        consistent=false;
        gaps.add('clock-skew');
      }
    }
  }
  for(const node of nodes){
    if(node.end===node.start&&node.end!==undefined)edges.push([node.start,0]);
    const step=steps[node.stepIndex];
    let group;
    if(complete&&consistent&&!step.skipped&&step.durationMs>0&&step.category==='test.step'&&
       typeof step.title==='string'&&step.title.length<=512&&step.title.trim()){
      group=groups.get(step.title)??{stepIndex:node.stepIndex,whole:[],own:[]};
      group.whole.push([node.start,node.end]);
      groups.set(step.title,group);
    }
    const selfMs=node.end!==undefined?ownIntervals(node,edges,group?.own):undefined;
    if(step.skipped||!millis(step.durationMs)||!step.durationMs||
        (node.end===undefined&&node.start!=null)||
        !(step.semantic==='business'||step.semantic==='http'||step.category==='test.step'))continue;
    // Keep raw duration when attribution is incomplete, never invent self time.
    const item={kind:'step',...location,stepIndex:node.stepIndex,durationMs:step.durationMs};
    if(complete&&!node.incomplete&&selfMs!==undefined)item.selfMs=selfMs;
    if(item.selfMs===0)continue;
    ranking.push(item);
    ranking.sort((a,b)=>(b.selfMs??b.durationMs)-(a.selfMs??a.durationMs));
    if(ranking.length>4)ranking.pop();
  }
  for(const {stepIndex,whole,own} of groups.values()){
    if(whole.length<2)continue;
    repeated.push({...location,stepIndex,count:whole.length,wallMs:unionMs(whole),selfMs:unionMs(own)});
    repeated.sort((a,b)=>b.wallMs-a.wallMs||b.selfMs-a.selfMs);
    if(repeated.length>4)repeated.pop();
  }
}

const budgetedFacts=new Set(['device','pageWait','pageDecision','pageEntry','pageScroll','deviceNetwork','appRestart','webViewTarget','webViewSample']);
const waitReasons=new Set(['observing','undeclared','local','no-candidates','unavailable','budget','assist','dispatched','unbound']);
function analyzeEfficiency({run,cases}){
  const start=hostTime(run.startedAt),end=hostTime(run.endedAt);
  const gaps=new Set(),summary={},edges=[],ranking=[],repeated=[],waits=new Map(),decisions=[];
  if(millis(start)&&millis(end)&&end>=start)summary.runMs=end-start;
  else gaps.add('run-time');
  // A damaged or oversized trace must not hold up normal report delivery.
  let budget=30000;
  outer:for(const [caseIndex,c] of cases.entries()){
    if(--budget<0)break;
    for(const [attemptIndex,attempt] of c.attempts.entries()){
      const {steps=[],observations=[]}=attempt;
      budget-=1+steps.length+observations.length;
      if(budget<0)break outer;
      const location={caseIndex,attemptIndex};
      if(['ios','android','api'].includes(c.project))location.project=c.project;
      stepTimeline(steps,location,edges,ranking,gaps,repeated);
      if(!steps.length)gaps.add('no-steps');
      let consumed=0;
      for(const row of observations){
        if(budgetedFacts.has(row?.kind)&&++consumed===150)gaps.add('observation-limit');
        if(row?.kind==='pageDecision'){
          const {intent,route,reason,frames,remainingMs,candidates}=row;
          if(!waitReasons.has(reason)||!waitRoutes.has(route)||!['entry','wait'].includes(intent)||
            !Number.isSafeInteger(frames)||frames<1||frames>1000000||!Number.isSafeInteger(remainingMs)||remainingMs<0||
            !Number.isSafeInteger(candidates)||candidates<0||candidates>8)gaps.add('wait-record');
          else if(decisions.length<8)decisions.push({...location,intent,route,reason,frames,remainingMs,candidates});
          else gaps.add('decision-limit');
          continue;
        }
        if(row?.kind!=='pageWait')continue;
        if(!waitRoutes.has(row.route)||!['sampling','timeout'].includes(row.phase)||
            !millis(row.frames)||row.frames<4||row.frames>1000000){
          gaps.add('wait-record');
          continue;
        }
        const item=waits.get(row.route)??{kind:'pageWait',route:row.route,next:waitRoutes.get(row.route)};
        // A sampling record and a timeout can refer to the same wait. Store
        // the counters separately and locate a representative observation.
        item[row.phase]=(item[row.phase]??0)+1;
        if(!item.example||row.phase==='timeout'&&item.example.phase!=='timeout'||
            row.phase===item.example.phase&&row.frames>item.example.frames)
          item.example={...location,phase:row.phase,frames:row.frames};
        waits.set(row.route,item);
      }
    }
  }
  if(budget<0)gaps.add('limit');
  if(run.archived)gaps.add('archived');
  if(!edges.length)gaps.add('no-intervals');
  else{
    edges.sort((a,b)=>a[0]-b[0]);
    let active=0,last=edges[0][0],wall=0,overlap=0;
    for(const [at,delta] of edges){
      if(active>0)wall+=at-last;
      if(active>1)overlap+=at-last;
      active+=delta;
      last=at;
    }
    if(summary.runMs!==undefined&&(edges[0][0]<start||last>end))gaps.add('clock-skew');
    summary.stepWallMs=wall;
    if(!gaps.has('hierarchy')&&!gaps.has('clock-skew')&&!gaps.has('step-time'))summary.parallelMs=overlap;
  }
  const routes=[...waits.values()].sort((a,b)=>(b.timeout??0)-(a.timeout??0)||(b.sampling??0)-(a.sampling??0));
  const items=[...routes.slice(0,ranking.length?2:3),...ranking].slice(0,3);
  if(repeated.length)summary.repeatedSteps=repeated;
  return {...summary,gaps:[...gaps],items,...(decisions.length&&{pageDecisions:decisions}),...(routes.length+ranking.length>3&&{truncated:true}),
    next:'索引对应完整报告，从 0 开始。仅统计已记录区间，父子耗时不可相加。'+
      (repeated.length?'repeatedSteps 列同次尝试内同名步骤累计占时前四组，stepIndex 指首例，wallMs 含子步骤，selfMs 扣除子步骤，各自按并集计时，组间不可相加。核查公共方法能否合并同页读取、避免重复进出。':'')+
      '保留必要验证和恢复。采样与超时分开计数，缺失不表示零次。'};
}

export function efficiencyReview(report){
  try{return analyzeEfficiency(report);}
  catch{return {gaps:['unavailable'],items:[]};}
}
