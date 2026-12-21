import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import manifest from '../packages/plugin/dolina-plugin.json' with {type: 'json'};
import {dispatchJob} from '../packages/plugin/dist/jobs.mjs';
import {location} from '../packages/plugin/dist/location.mjs';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {bindTeam} from './team-helper.mjs';
import {suiteDigest} from '../packages/plugin/dist/team-files.mjs';

const flow = {id:'checkout',title:'结算回归',projects:['api'],grep:'included',repeat:2,retries:1};
const flows = [flow, {id:'mobile',title:'双端',projects:['ios','android']},
  {id:'unknown',title:'未配置平台',projects:['missing']}];
const suite = {flows,files:[
  {path:'testlab.flows.json',content:JSON.stringify(flows)},
  {path:'playwright.config.ts',content:"export default {projects:[{name:'api'},{name:'ios'},{name:'android'}]}"},
  {path:'tests/one.spec.ts',content:`
    import {test} from '@playwright/test';
    test('included',()=>{});
    test('excluded',()=>{throw Error('filter not applied')});
  `},
]};

// Exercise the real job provider, SQLite and Playwright. No team server,
// devices or model are needed for a scheduled run from an offline checkout.
async function fixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'testlab-team-job-')));
  const project=join(root,'project'),data=join(root,'private');
  await mkdir(project);
  bindTeam(location(project,data),{project:'sample',actor:'offline'});
  let runs=new Runs(project,data);
  const close=()=>{runs.team.close();runs.db.close();};
  t.after(async()=>{close();await rm(root,{force:true,recursive:true});});
  const digest=suiteDigest(suite);
  const {directory}=runs.team.use(suite,3,digest);
  await symlink(fileURLToPath(new URL('../node_modules',import.meta.url)),join(directory,'node_modules'),'dir');
  const job={job:'run',project:{root:project,dirs:[project],name:'fixture'}};
  const rpc=(method,params={})=>dispatchJob(runs,method,{...job,...params});
  return {runs,rpc,directory,digest,reopen(){close();return runs=new Runs(project,data);}};
}

test('scheduled team flow applies the approved definition and recovers its receipt after an edit', {timeout:45000},async t=>{
  const {runs,rpc,directory,digest,reopen}=await fixture(t);
  const {scope,presets}=await rpc('describe');
  const schema=manifest.contributes.jobs.find(j=>j.id==='run').input;
  assert.equal(schema.properties.flow.type,'string');
  assert.ok(!schema.required.includes('flow'));
  assert.ok(presets.some(p=>!p.input.flow && p.input.projects.join()==='api'));
  assert.deepEqual(presets.filter(p=>p.input.flow).map(p=>p.input.flow),['checkout','mobile']);
  const {title,input}=presets.find(p=>p.input.flow==='checkout');
  assert.match(title,/结算回归.*checkout.*api.*local.*重复 2 次.*重试 1 次/);
  assert.deepEqual(input,{projects:['api'],environment:'local',flow:'checkout'});
  const plan={plan:12,requestId:'p12.1',planTitle:'每晚结算'};
  const start={...plan,scope,input};
  assert.deepEqual(await rpc('lookup',plan),{state:'missing'});
  const {handle}=await rpc('start',start);
  assert.equal((await rpc('start',start)).handle,handle);
  assert.equal((await runs.status({runId:handle,waitFor:'completion'})).state,'passed');
  const report=runs.report(handle);
  assert.deepEqual(report.team,{version:3,digest,flow:'checkout'});
  assert.equal(report.sourcePlan,'12');
  assert.equal(report.run.planTitle,'每晚结算');
  assert.deepEqual(report.cases.map(c=>c.title),['included','included']);
  assert.equal(JSON.parse(runs.row(handle).params).retries,1);

  // Recovery only knows the request and plan. It must still see the accepted
  // run even after a restart with a new definition, but never launch a new one.
  await writeFile(join(directory,'testlab.flows.json'),'[]');
  const recovered=reopen();
  assert.deepEqual(await rpc('lookup',plan),{handle,state:'passed'});
  await assert.rejects(rpc('lookup',{...plan,plan:14}),/不属于此计划/);
  assert.equal((await rpc('status',{...plan,handle})).state,'passed');
  assert.deepEqual((await rpc('result',{...plan,handle})).counts,[{passed:2,failed:0,skipped:0}]);
  await assert.rejects(rpc('start',{...start,requestId:'p12.2'}),/重新确认计划/);
  assert.equal(recovered.list().length,1);
});

test('team schedules reject unlisted overrides, modified flows, test code and edits between approval and capture',async t=>{
  const {runs,rpc,directory}=await fixture(t);
  const {scope,presets}=await rpc('describe');
  const {input}=presets.find(p=>p.input.flow==='checkout');
  const plan={plan:12,requestId:'p12.1',scope,input};
  for (const override of [{flow:'missing'},{flow:'mobile'},{projects:['ios']},{environment:'other'},
    {repeat:4},{retries:0},{select:{grep:'excluded'}},{source:{app:'unknown',revision:'HEAD'}}]) {
    await assert.rejects(rpc('start',{...plan,input:{...input,...override}}),/不支持所选参数/);
  }
  const defs=join(directory,'testlab.flows.json');
  await writeFile(defs,JSON.stringify([{...flow,grep:'excluded'},...flows.slice(1)]));
  assert.notEqual((await rpc('describe')).scope,scope);
  await assert.rejects(rpc('start',plan),/重新确认计划/);
  await writeFile(defs,JSON.stringify(flows));
  assert.equal((await rpc('describe')).scope,scope);
  const original=runs.team.capture.bind(runs.team);
  runs.team.capture=id=>{
    writeFileSync(join(directory,'tests/one.spec.ts'),'throw Error("changed")');
    return original(id);
  };
  await assert.rejects(rpc('start',plan),/团队套件已变化/);
  await assert.rejects(rpc('start',plan),/重新确认计划/);
  assert.equal(runs.list().length,0);
});

test('a regular project keeps its original job inputs without opting into team flows', {timeout:45000},async t=>{
  const project=await realpath(await mkdtemp(join(tmpdir(),'testlab-plain-job-')));
  const runs=new Runs(project,join(project,'.private'));
  t.after(async()=>{runs.db.close();await rm(project,{recursive:true,force:true});});
  await symlink(fileURLToPath(new URL('../node_modules',import.meta.url)),join(project,'node_modules'),'dir');
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  await writeFile(join(project,'plain.spec.ts'),"import {test} from '@playwright/test'; test('plain',()=>{});");
  await writeFile(join(project,'testlab.flows.json'),JSON.stringify([flow]));
  const job={job:'run',project:{root:project,dirs:[project]}};
  const {scope,presets}=await dispatchJob(runs,'describe',job);
  const input={environment:'local',projects:['api']};
  assert.deepEqual(presets,[{title:'api · local',input}]);
  const plan={...job,scope,input,plan:3,requestId:'p3.1'};
  await assert.rejects(dispatchJob(runs,'start',{...plan,input:{...input,flow:flow.id}}),/不支持所选参数/);
  const {handle}=await dispatchJob(runs,'start',plan);
  assert.equal((await runs.status({runId:handle,waitFor:'completion'})).state,'passed');
  assert.equal(runs.report(handle).team,undefined);
});
