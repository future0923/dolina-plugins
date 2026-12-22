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
  for (const name of ['index.ts','device.mjs','device.d.mts']) {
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
  // Expose only the shipped template directory, never run or rewrite a project.
  if(Object.values(result.kit).some(value=>value!=='current'))
    result.kitTemplate=fileURLToPath(new URL('../templates/project/kit/',import.meta.url));
  return result;
}

export const authoringPolicy='新建或修改自动化用例先做只读预检。传 lessons.query 查 preflight.reuse，按用途和适用条件复用。共享前核实依赖，修改后复测受影响用例。沿用已有授权，不重复问。编写期一律 debug，先用 debugStep 和 select.step 单独验证不稳定步骤，独立场景用 select.caseTag，复用已有页面和公共方法。修复后按完整范围复验，明确正式运行才用 regression。';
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
    const successful=last?.status==='passed' && item.result==='passed';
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
    return {caseId:item.caseId,status,attempts:item.attempts.length,checks:last?.checks.length??0};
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
  const allVerified=row.state==='passed' && !errors.length && asserted>0 && asserted===verification.length &&
    !missing && !missingChecks.length && !missingProjects.length && !unresolved.length &&
    results.every(p=>!p.invalidChecks.length);
  return {verification,acceptance:{
    asserted,missing,missingChecks,missingProjects,byProject,unresolved,retried,
    notRun:missing+verification.filter(v=>v.status==='not_run').length,
    unverified:verification.filter(v=>v.status==='unverified').length,
    allVerified,
    // A rerun of failed cases or an undeclared selection is not full coverage.
    fullRegression:allVerified && params.purpose!=='debug' && !params.previous && !params.partialSelection &&
      !retried && results.every(p=>p.required>0),
  }};
}

// Keep the full evidence available by runId without returning every step to the model.
export function briefReport({run,team,summary,screenshots,acceptance,verification,errors,cases}) {
  const missing=new Map(verification.filter(v=>v.status!=='assertion_recorded').map(v=>[v.caseId,v.status]));
  const exceptions=cases.filter(c=>missing.has(c.caseId));
  return {run,team,summary,screenshots,acceptance,errors:errors.slice(0,3),exceptions:exceptions.slice(0,12)
    .map(({caseId,project,title,attempts})=>({caseId,project,title,status:missing.get(caseId),
      firstFailure:attempts.at(-1)?.steps.find(step=>step.error)?.title})),
    truncated:exceptions.length>12||errors.length>3};
}
