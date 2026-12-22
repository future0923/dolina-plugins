import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {join,basename} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {resolveSource} from './source-config.mjs';

function flowPreset(flow,environment) {
  const {id,projects,repeat=1,retries=0}=flow;
  const details=[id,projects.join(' + '),environment];
  if (repeat>1) details.push('重复 '+repeat+' 次');
  if (retries) details.push('重试 '+retries+' 次');
  const suffix=' · '+details.join(' · ');
  // The host accepts up to 256 UTF-8 bytes. Only abbreviate the human title.
  const label=Array.from(flow.title.trim());
  while (label.length && Buffer.byteLength('编排 '+label.join('')+suffix)>256) label.pop();
  const title='编排'+(label.length ? ' '+label.join('') : '')+suffix;
  if (Buffer.byteLength(title)>256 || /\p{Cc}/u.test(title)) return null;
  return {title,input:{projects,environment,flow:id}};
}

function describe(service, project) {
  const info=service.inspect(true,project);
  if (info.state!=='ready') return {scope:'请先完成测试工程配置',presets:[]};
  const read=name=>existsSync(join(info.tests,name)) ? readFileSync(join(info.tests,name),'utf8') : '';
  const config=read(info.config);
  const environments=Object.keys(JSON.parse(read('testlab.environments.json')||'{"local":{}}'));
  const platforms=[...new Set([...config.matchAll(/\bname['"]?\s*:\s*['"]([\w.-]+)['"]/g)].map(match=>match[1]))];
  if(!environments.length){
    environments.push('device');
    const api=platforms.indexOf('api');
    if(api!==-1)platforms.splice(api,1);
  }
  const sets=platforms.map(name=>[name]);
  if (platforms.length>1) sets.unshift(platforms);
  if (platforms.length>2 && platforms.includes('ios') && platforms.includes('android'))
    sets.splice(1,0,['ios','android']);
  // Use the validated snapshot read by inspect, never a flow supplied by a caller.
  const team=info.team;
  if (team && (!team.localDigest || team.directory!==info.tests)) throw Error('团队套件不可用，请检查工作副本');
  const ref=team && {scope:service.team.scope,version:team.localDigest===team.digest ? team.version : null,digest:team.localDigest};
  const presets=[], sources=team?.flows?.length ? [] : presets;
  for (const environment of environments) for (const projects of sets) {
    const input={projects,environment};
    const title=projects.join(' + ')+' · '+environment;
    presets.push({title,input});
    if (!projects.some(name=>['ios','android'].includes(name))) continue;
    const repository=info.sourceRepository;
    for (const app of info.sourceApps.length?info.sourceApps:[basename(service.project)]) {
      const revisions=[...new Set([repository?.branch,repository?.head,...(repository?.tags??[]).slice(0,4)])].filter(Boolean);
      for (const revision of revisions) {
        const source={app,revision};
        try {
          const resolved=resolveSource(service.project,source,projects,service.sourceDirectory(),info.tests,service.locatedSources(project,projects));
          if (Object.values(resolved.platforms).some(platform=>platform.revision!==revision)) continue;
          sources.push({title:title+' · '+app+' @ '+revision,input:{...input,source}});
        } catch {}
      }
    }
  }
  // Host discovery exposes 64 entries. Keep plain runs available and put
  // named flows before the potentially numerous source revision variants.
  if (team?.flows?.length) {
    for (const environment of environments) for (const flow of team.flows) {
      if (presets.length>=64) break;
      if (!flow.projects.every(name=>platforms.includes(name))) continue;
      const preset=flowPreset(flow,environment);
      if (preset) presets.push(preset);
    }
    presets.push(...sources.slice(0,Math.max(0,64-presets.length)));
  }
  const digest=createHash('sha256').update(JSON.stringify([...(ref ? [ref] : []),config,read('testlab.sources.json'),read('testlab.environments.json'),service.sourceDirectory(),service.picks(),process.env.TESTLAB_IOS_UDID,process.env.TESTLAB_ANDROID_SERIAL])).digest('hex');
  return {scope:realpathSync(info.tests)+' · '+digest,presets,approvedTeam:ref && {...ref,directory:info.tests}};
}

export async function dispatchJob(service,operation,params) {
  const {job,requestId,handle,project,plan,host,input}=params;
  if (job!=='run'||project?.root!==service.project) throw Error('计划项目不匹配');
  if (operation==='describe') {
    const {scope,presets}=describe(service,project);
    return {scope,presets};
  }
  if (!Number.isSafeInteger(plan)||!plan||typeof requestId!=='string'||!requestId) throw Error('缺少计划来源');
  const row=service.db.prepare('SELECT runs.id, runs.state, plan_origins.plan FROM runs LEFT JOIN plan_origins ON runs.id=plan_origins.run WHERE request=?').get(requestId);
  if (row && (row.plan!==String(plan)||handle && row.id!==handle)) throw Error('运行不属于此计划');
  if (operation==='lookup') return row ? {handle:row.id,state:row.state} : {state:'missing'};
  if (operation==='start') {
    const options=describe(service,project);
    if (options.scope!==params.scope) throw Error('测试目录或环境已变化，请重新确认计划');
    if (!options.presets.some(preset=>isDeepStrictEqual(preset.input,input))) throw Error('当前项目不支持所选参数');
    const result=service.start({...input,requestId},undefined,undefined,host,project,plan,params.planTitle,options.approvedTeam);
    return {handle:result.runId,state:result.state};
  }
  if (!row||row.id!==handle) throw Error('运行已不可用');
  if (operation==='cancel') return {handle,...await service.cancel(handle)};
  if (operation==='status') {
    const status=service.progress(handle);
    const current=status.progress;
    return {handle,state:status.state,cursor:status.nextSeq??params.cursor,progress:current,
      summary:current && (current.phaseTitle || current.summary.passed+' 通过 · '+current.summary.failed+' 失败')};
  }
  if (operation==='result') {
    const report=service.report(handle);
    if(report.run.archived)return {handle,state:row.state,report:handle,counts:report.counts,
      summary:report.summary.passed+' 通过 · '+report.summary.failed+' 失败 · 详细记录已清理'};
    const results=report.run.projects.map(platform=>{
      const cases=report.cases.filter(item=>item.project===platform);
      return platform+' '+cases.filter(item=>item.result==='passed').length+'/'+cases.length;
    });
    const counts=report.run.projects.map(platform=>{
      const cases=report.cases.filter(item=>item.project===platform);
      const passed=cases.filter(c=>c.result==='passed'||c.result==='flaky').length;
      const failed=cases.filter(c=>c.result==='failed').length;
      return {passed,failed,skipped:cases.length-passed-failed};
    });
    return {handle,state:row.state,report:handle,counts,summary:results.join(' · ')+' · '+report.summary.failed+' 项失败'};
  }
  throw Error('未知任务操作');
}
