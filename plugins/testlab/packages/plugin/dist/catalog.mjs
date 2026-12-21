// A case is a named, reproducible selection. Run history, including debug
// attempts, never creates entries. Reading the dashboard never loads test code.
import {createHash} from 'node:crypto';
import {readSuite,suiteDigest} from './team-files.mjs';
import {flowStates} from './team.mjs';

export function selections(service,captured) {
  const suite=captured?.suite??readSuite(service.tests);
  const digest=captured?.ref.digest??suiteDigest(suite);
  const scope=service.team?.scope??service.tests;
  const published=!!service.team?.current?.version && digest===service.team.current.digest;
  const entries=suite.flows.length||suite.files.some(f=>f.path==='testlab.flows.json')
    ? suite.flows : templateSelections(suite.files);
  return entries.map(flow=>({
    flow,published,catalogKey:createHash('sha256').update(JSON.stringify([scope,digest,flow.id])).digest('hex')
  }));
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
export function catalog(service) {
  try {
    const suite=readSuite(service.tests);
    const states=service.team ? teamStates(service,suite) : null;
    return {catalog:selections(service,{suite,ref:{digest:suiteDigest(suite)}}).map(({flow,published,catalogKey})=>({
      title:flow.title,projects:flow.projects,published,catalogKey,id:flow.id,
      ...(flow.file && {file:flow.file}),...(states?.get(flow.id) && {state:states.get(flow.id)})
    }))};
  } catch (error) {
    // Until the first case, project_init and an empty draft are both valid.
    // A checked-out version, however, must contain a runnable suite.
    if (!service.team?.current?.version && ['ENOENT','NO_TEST_CASES'].includes(error.code)) return {catalog:[]};
    return {catalog:[],catalogIssue:'请检查测试工程和 testlab.flows.json'};
  }
}

export function selectCase(service,captured,key,projects) {
  const match=selections(service,captured).find(x=>x.catalogKey===key);
  if(!match || projects.some(p=>!match.flow.projects.includes(p)) || new Set(projects).size!==projects.length)
    throw Error('用例或平台已变化，请刷新用例后重新选择');
  return match.flow;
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
export function delivery(service,{catalogKey,runId}) {
  if (typeof runId!=='string'||!runId||typeof catalogKey!=='string'||!catalogKey)
    throw Error('请同时提供首页用例和正式运行');
  const match=selections(service).find(entry=>entry.catalogKey===catalogKey);
  const params=JSON.parse(service.row(runId).params);
  if (!match || params.catalogKey!==catalogKey || (params.purpose??'regression')!=='regression' ||
      params.team?.scope!==service.team?.scope || params.previous || params.partialSelection ||
      params.projects.length!==match.flow.projects.length || !match.flow.projects.every(p=>params.projects.includes(p)))
    throw Error('当前用例与正式运行范围不一致，请从最新用例完整运行');
  const {run,acceptance}=service.report(runId);
  if (!acceptance.fullRegression) throw Error('验收不完整，请查看报告的逐端核对项');
  const projects=match.flow.projects;
  return {catalogKey,runId,projects,title:match.flow.title,published:match.published,
    environment:params.environment,checks:projects.reduce((n,p)=>n+acceptance.byProject[p].required,0),
    unverified:projects.filter(p=>['ios','android'].includes(p)&&!run.targets?.[p]?.revisionVerified)};
}
