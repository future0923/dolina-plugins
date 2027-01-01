// A case is a named, reproducible selection. Run history, including debug
// attempts, never creates entries. Reading the dashboard never loads test code.
import {createRequire} from 'node:module';
import {relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readSuite,suiteDigest} from './team-files.mjs';
import {flowStates} from './team.mjs';

export const catalogKeyFor=(scope,digest,id)=>
  createHash('sha256').update(JSON.stringify([scope,digest,id])).digest('hex');

export function selections(service,captured) {
  const suite=captured?.suite??readSuite(service.tests);
  const digest=captured?.ref.digest??suiteDigest(suite);
  const scope=service.team?.scope??service.tests;
  const published=!!service.team?.current?.version && digest===service.team.current.digest;
  const entries=suite.flows.length||suite.files.some(f=>f.path==='testlab.flows.json')
    ? suite.flows : templateSelections(suite.files);
  return entries.map(flow=>({
    flow,published,catalogKey:catalogKeyFor(scope,digest,flow.id)
  }));
}

// Only request the existing single-run consent. A declaration never grants it.
export function usesTestData(service,key,captured) {
  const suite=captured?.suite??readSuite(service.tests);
  const entry=selections(service,captured??{suite,ref:{digest:suiteDigest(suite)}})
    .find(item=>item.catalogKey===key)?.flow;
  if(!entry)throw Error('用例已变化，请刷新用例后重新选择');
  if(!entry.projects.some(p=>p==='android'||p==='ios')||entry.retries||entry.repeat>1)return false;
  const tag=/^(@[\w.-]+)\$$/.exec(entry.grep)?.[1];
  const references=content=>[...content.matchAll(/@[\w.-]+(?=['"`])/g)].filter(m=>m[0]===tag);
  const matches=suite.files.filter(({path,content})=>entry.file ? path===entry.file :
    tag && /\.(?:test|spec)\.[cm]?[tj]sx?$/.test(path) && references(content).length);
  if(matches.length!==1||matches[0].content.length>256*1024)return false;
  // A tagged, parameterized test may call a shared writer in another module.
  // Never load that module or infer a sibling's intent from the import.
  if(entry.restoreWrites===true&&tag)return references(matches[0].content).length===1;
  if(!/(?:withTestData|roundTrip)/.test(matches[0].content))return false;
  try {return requireIndex('./code-index.mjs').usesTestDataInSpec(matches[0],tag);}
  catch {return false;}
}

// In a team project each case says whether it is the published version, your edit or your new draft.
function teamStates(service,suite) {
  const base=service.team?.cachedBase();
  if (!base) return null;
  if (suite.flows.length) return flowStates(base,suite);
  const before=new Map(base.files.map(f=>[f.path,f.content]));
  return new Map(templateSelections(suite.files).map(flow=>{
    const content=suite.files.find(f=>f.path===flow.file)?.content;
    return [flow.id,!before.has(flow.file)?'draft':before.get(flow.file)===content?'published':'edited'];
  }));
}

// Repeated dashboard polls must not reparse unchanged tests.
const requireIndex=createRequire(import.meta.url);
const plans=new WeakMap();
function savedPlan(service,file,tag) {
  if(!file||file.content.length>256*1024)return;
  let cache=plans.get(service);
  if(!cache)plans.set(service,cache=new Map());
  const key=JSON.stringify([file.path,tag]);
  const digest=createHash('sha256').update(file.content).digest('hex');
  if(cache.get(key)?.digest===digest)return cache.get(key).steps;
  let steps;
  try { steps=requireIndex('./code-index.mjs').savedStepTitles(file,tag); }
  catch { /* Incomplete source does not invalidate a saved catalog entry. */ }
  if(cache.size>=128)cache.clear();
  cache.set(key,{digest,steps});
  return steps;
}

// Only link to unambiguous, project-local source. Never evaluate a flow's
// grep as a regexp or import its tests to populate the case browser.
function definitionsFor(service,files) {
  const base=service.project && relative(service.project,service.tests).replaceAll('\\','/');
  const local=base!=null && !isAbsolute(base) && !base.split('/').includes('..');
  const sources=new Map();
  for(const {path,content} of files) {
    if(!/\.(?:test|spec)\.[cm]?[tj]sx?$/.test(path)) continue;
    const lines=content.split('\n');
    for(const [i,line] of lines.entries()) {
      for(const [tag] of line.matchAll(/@[\w.-]+(?=['"`])/g))
        sources.set(tag,sources.has(tag)?null:{path,line:i+1});
    }
  }
  return flow=>{
    const tag=/^(@[\w.-]+)\$$/.exec(flow.grep)?.[1];
    const source=flow.file ? {path:flow.file,line:1} : sources.get(tag);
    const steps=source&&!flow.requiredChecks&&!flow.requiredChecksByProject
      && savedPlan(service,files.find(f=>f.path===source.path),tag);
    return {
      ...(steps && {steps}),
      ...(flow.requiredChecks && {checks:flow.requiredChecks}),
      ...(flow.requiredChecksByProject && {byProject:flow.requiredChecksByProject}),
      ...(local && source && {source:[base,source.path].filter(Boolean).join('/'),line:source.line})
    };
  };
}
export function catalog(service,{definitions=false,special=false}={}) {
  try {
    const suite=readSuite(service.tests);
    const definition=definitions && definitionsFor(service,suite.files);
    const states=service.team ? teamStates(service,suite) : null;
    // Only an explicit declaration moves an entry out of the everyday list.
    // Keep the same selection and history machinery for dedicated checks.
    return {catalog:selections(service,{suite,ref:{digest:suiteDigest(suite)}})
      .filter(({flow})=>(flow.special===true)===special).map(({flow,published,catalogKey})=>({
      title:flow.title,projects:flow.projects,published,catalogKey,id:flow.id,
      ...(definition && {definition:definition(flow)}),
      ...(flow.file && {file:flow.file}),...(states?.get(flow.id) && {state:states.get(flow.id)})
    }))};
  } catch (error) {
    // Until the first case, project_init and an empty draft are both valid.
    // A checked-out version, however, must contain a runnable suite.
    if (!service.team?.current?.version && ['ENOENT','NO_TEST_CASES'].includes(error.code)) return {catalog:[]};
    return {catalog:[],catalogIssue:'请检查测试工程和 testlab.flows.json'};
  }
}

export function savedCaseSteps(service,suite,flow) {
  if(flow.requiredChecks||flow.requiredChecksByProject||flow.repeat>1)return;
  return definitionsFor(service,suite.files)(flow).steps;
}

export function selectCase(service,captured,key,projects,withSteps=false) {
  const suite=captured?.suite??readSuite(service.tests);
  const match=selections(service,captured??{suite,ref:{digest:suiteDigest(suite)}}).find(x=>x.catalogKey===key);
  if(!match || projects.some(p=>!match.flow.projects.includes(p)) || new Set(projects).size!==projects.length)
    throw Error('用例或平台已变化，请刷新用例后重新选择');
  return withSteps ? {...match.flow,steps:savedCaseSteps(service,suite,match.flow)} : match.flow;
}

// Older template projects do not declare named flows. Only infer a file
// selection from an explicit project-name/testDir pair. Never use a guess
// about a phone, the source repo, or something that appeared in a debug log.
function templateSelections(files) {
  const config=files.find(f=>/^playwright\.config\.[cm]?[jt]s$/.test(f.path))?.content??'';
  const dirs=new Map();
  for(const match of config.matchAll(/\{\s*name\s*:\s*['"]([\w.-]+)['"]\s*,\s*testDir\s*:\s*['"](?:\.\/)?(tests\/[\w./-]+)['"]/g)) {
    const dir=match[2].replace(/\/+$/,'')+'/';
    if(!dirs.has(dir)) dirs.set(dir,new Set());
    dirs.get(dir).add(match[1]);
  }
  const fallback=[];
  for(const {path,content} of files) {
    const stem=path.replace(/\.(?:test|spec)\.[cm]?[tj]sx?$/,'');
    if(stem===path) continue;
    const roots=[...dirs.keys()].filter(dir=>path.startsWith(dir));
    if(roots.length!==1)continue;
    const projects=[...dirs.get(roots[0])];
    const title=stem.slice(roots[0].length);
    if(!projects.length||projects.length>16||!title||title.length>128||!content.trim())continue;
    const id='file-'+createHash('sha256').update(path).digest('hex').slice(0,16);
    fallback.push({id,title,projects,file:path});
  }
  return fallback.slice(0,128);
}

// A receipt is derived from the persisted run and current suite. The caller
// supplies neither the result nor the labels shown in the conversation.
function matchesSelection(params,flow) {
  const {projects}=params;
  if(!Array.isArray(projects)||!projects.length||new Set(projects).size!==projects.length||
     !projects.every(p=>flow.projects.includes(p)))return false;
  if(!params.partialSelection)return projects.length===flow.projects.length;
  if(flow.special||params.catalogId!==flow.id||!isDeepStrictEqual(params.catalogProjects,flow.projects)||
     projects.length>=flow.projects.length||params.file!==flow.file||params.grep!==(flow.grep??null))return false;
  const checks=Object.fromEntries(Object.entries(flow.requiredChecksByProject??{}).filter(([p])=>projects.includes(p)));
  return isDeepStrictEqual(params.requiredChecks??[],flow.requiredChecks??[])&&
    isDeepStrictEqual(params.requiredChecksByProject??{},checks);
}

export function delivery(service,{catalogKey,runId}) {
  if (typeof runId!=='string'||!runId||typeof catalogKey!=='string'||!catalogKey)
    throw Error('请同时提供首页用例和正式运行');
  const match=selections(service).find(entry=>entry.catalogKey===catalogKey);
  const params=JSON.parse(service.row(runId).params);
  if (!match || params.catalogKey!==catalogKey || (params.purpose??'regression')!=='regression' ||
      params.team?.scope!==service.team?.scope || params.previous || !matchesSelection(params,match.flow))
    throw Error('CATALOG_DELIVERY_MISMATCH · 当前用例与正式运行范围不一致。工程内其他文件变动也会更新目录标识。只读核对 run_report 和最新 overview，分开报告原轮结果与当前版本。不要为领取交付回执自动重跑或再次写入。');
  const {run,acceptance}=service.report(runId);
  const selected=params.partialSelection===true;
  if (!(selected?acceptance.selectedRegression:acceptance.fullRegression)) throw Error('验收不完整，请查看报告的逐端核对项');
  const projects=selected?params.projects:match.flow.projects;
  return {catalogKey,runId,projects,title:match.flow.title,published:match.published,
    ...(selected&&{scope:'selected',unselectedProjects:acceptance.unselectedProjects}),
    environment:params.environment,checks:projects.reduce((n,p)=>n+acceptance.byProject[p].required,0),
    unverified:projects.filter(p=>['ios','android'].includes(p)&&!run.targets?.[p]?.revisionVerified)};
}
