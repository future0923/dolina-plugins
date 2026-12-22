import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { endpoint } from '../packages/plugin/dist/location.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

async function connect(project, data, plugin = join(root, 'packages/plugin')) {
  const child = spawn(process.execPath, [join(plugin, 'dist/testlabd.mjs')], {
    cwd: project, env: {...process.env, TESTLAB_DATA_DIR: data}, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  let serial = 0;
  const end = new Promise(resolve => child.once('exit', code => {
    for (const {reject} of pending.values()) reject(Error('MCP exit ' + code));
    resolve(code);
  }));
  createInterface({input: child.stdout}).on('line', line => {
    const {id, result, error} = JSON.parse(line);
    const waiter = pending.get(id);
    if (error) waiter.reject(Error(error.message)); else waiter.resolve(result);
    pending.delete(id);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, {resolve, reject});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n');
  });
  // Codex probes discovery before falling back to the standard handshake.
  await assert.rejects(rpc('server/discover', {}), /Method not found/);
  await assert.rejects(rpc('tools/list', {}), /Server not initialized/);
  await rpc('initialize', {protocolVersion:'2025-03-26'});
  return {
    rpc, close: () => { child.stdin.end(); return end; },
    async call(name, args = {}) {
      const result = await rpc('tools/call', {name, arguments:args});
      if (result.isError) throw Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
  };
}

test('workspace SDK resolves to the project template', () => {
  assert.equal(import.meta.resolve('@dolina/testlab'),
    new URL('../packages/plugin/templates/project/kit/index.ts',import.meta.url).href);
});

test('MCP starts real Playwright code, records checks, deduplicates and isolates histories', {timeout:60000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'testlab-suite-'));
  const data = await mkdtemp(join(tmpdir(), 'testlab-store-'));
  const other = await mkdtemp(join(tmpdir(), 'testlab-other-'));
  t.after(() => Promise.all([dir,data,other].map(path => rm(path, {recursive:true, force:true}))));
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'), "export default { projects: [{name:'api'}], timeout:30000 }");
  await writeFile(join(dir,'checkout.spec.ts'), `
import { test } from '@dolina/testlab';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
test('new user discount', async ({lab}) => {
  await lab.check({label:'首单减免', rule:'COUPON-001', expected:1000, actual:900, unit:'分'},
    async step => { await step.attach('failed.png', { body:png, contentType:'image/png' }); });
});
test('valid boundary', async ({lab}) => {
  await lab.step('协议',async()=>{
    for (const scheme of ['http','https']) {
      await lab.http({method:'GET',startedAt:performance.now(),response:{
        url:()=>scheme+'://hidden.example/api/ping?private=query', headers:()=>({}), status:()=>200
      }});
    }
  });
  await lab.check({label:'应付', expected:4000, actual:4000}, async step => {
    await new Promise(resolve => setTimeout(resolve, 10));
    await step.attach('passed.png', { body:png, contentType:'image/png' });
  });
  await lab.check({label:'核对订单', expected:4000, actual:4000});
});
test('wait for cancellation', async () => { await new Promise(resolve => setTimeout(resolve,20000)); });
`);
  const s = await connect(dir,data), isolated = await connect(other,data);
  t.after(() => Promise.all([s.close(),isolated.close()]));
  const descriptors = (await s.rpc('tools/list', {})).tools;
  assert.equal(descriptors.find(x => x.name === 'run_start').annotations.readOnlyHint, false);
  const control = descriptors.find(tool => tool.name === 'explore_control');
  assert.equal(control.inputSchema.properties.findings.items.type, 'string');
  await assert.rejects(
    s.call('explore_control', {sessionId:'expired-session', action:'end', findings:['页面未显示预期金额']}),
    /探索租约已结束/,
  );
  const inspected = await s.call('project_inspect');
  assert.equal(inspected.state, 'ready');
  assert.equal(inspected.preflight.readiness.regression.verify, 'run_report');
  const input = {requestId:'first', projects:['api'], environment:'fixture', select:{grep:'discount|boundary'}};
  const {runId, nextForResult} = await s.call('run_start',input);
  assert.deepEqual(nextForResult, {name:'run_status', arguments:{runId,waitFor:'completion'}});
  assert.equal((await s.call('run_start',input)).runId, runId);
  await assert.rejects(s.call('run_start',{...input, retries:1}), /REQUEST_CONFLICT/);
  const wait = async (id, until) => {
    let seq = 0;
    for (;;) {
      const page = await s.call('run_status',{runId:id, afterSeq:seq, waitMs:2000});
      assert.ok(page.events.every(e => e.seq > seq));
      seq = page.nextSeq;
      if (until(page)) return page;
    }
  };
  assert.deepEqual(await s.call(nextForResult.name, nextForResult.arguments), {runId,state:'failed'});
  assert.deepEqual((await s.call('run_start',input)).nextForResult, {name:'run_report', arguments:{runId}});
  const report = await s.call('run_report',{runId});
  assert.deepEqual(report.summary, {total:2,failed:1,passed:1,flaky:0,skipped:0,notRun:0});
  assert.equal(report.verification.length,2);
  assert.ok(report.verification.some(c=>c.status==='unsuccessful'));
  assert.equal(report.cases.find(c => c.result === 'failed').attempts[0].checks[0].actual,900);
  for (const item of report.cases) {
    const steps = item.attempts[0].steps;
    const check = steps.find(step => step.title === (item.result === 'failed' ? '首单减免' : '应付'));
    assert.equal(check.evidence[0].kind, 'check');
    assert.deepEqual(check.artifacts.map(a => [a.name,a.contentType]), [[item.result + '.png','image/png']]);
    assert.equal(steps.flatMap(step => step.artifacts ?? []).length, 1);
  }
  const protocol = report.cases.find(c=>c.result==='passed').attempts[0].steps
    .flatMap(step=>step.evidence??[]).filter(e=>e.kind==='http').map(e=>e.data);
  assert.deepEqual(protocol.map(e=>[e.scheme,e.path]),[['http','/api/ping'],['https','/api/ping']]);
  assert.doesNotMatch(JSON.stringify(protocol),/hidden.example|private=query/);
  const diagnosis = {runId,caseId:report.cases[0].caseId,category:'product',verified:['实付少了一元'],inferred:['可能使用了旧价格']};
  const saved = await s.call('diagnosis_save', diagnosis);
  const diagnosed = await s.call('run_report',{runId});
  assert.equal(diagnosed.diagnoses[0].id, saved.id);
  assert.deepEqual(diagnosed.diagnoses[0].verified, diagnosis.verified);
  assert.deepEqual(diagnosed.summary, report.summary);
  await assert.rejects(isolated.call('diagnosis_save',diagnosis),/RUN_NOT_FOUND/);
  await assert.rejects(s.call('diagnosis_save',{...diagnosis,caseId:'missing'}),/用例不属于/);
  assert.deepEqual(await isolated.call('run_list'),[]);
  await assert.rejects(isolated.call('run_report',{runId}),/RUN_NOT_FOUND/);
  const repeat = await s.call('run_retry',{requestId:'retry-one',runId});
  assert.notEqual(repeat.runId,runId);
  assert.deepEqual(repeat.nextForResult, {name:'run_status',arguments:{runId:repeat.runId,waitFor:'completion'}});
  assert.equal((await s.call('run_retry',{requestId:'retry-one',runId})).runId,repeat.runId);
  await wait(repeat.runId,p=>p.state==='failed');
  const rerun = await s.call('run_report',{runId:repeat.runId});
  assert.equal(rerun.summary.total,1);
  assert.deepEqual(rerun.cases.map(c=>c.caseId),report.cases.filter(c=>c.result==='failed').map(c=>c.caseId));
  const active = await s.call('run_start',{...input, requestId:'cancel', select:{grep:'cancellation'}});
  await wait(active.runId, p => p.events.some(e => e.kind === 'case.begin'));
  await s.call('run_cancel',{runId:active.runId});
  await wait(active.runId, p => p.state === 'cancelled');
  const reopened = await connect(dir,data);
  try { assert.deepEqual(await reopened.call('run_report',{runId}), diagnosed); }
  finally { await reopened.close(); }
});

test('a scheduled API run survives the Node-to-Rust writer handoff without duplicating history', {
  timeout: 60000,
  skip: !process.env.TESTLAB_HANDOFF_BIN && 'set TESTLAB_HANDOFF_BIN and TESTLAB_STAGED_PLUGIN for native integration',
}, async t => {
  const plugin = process.env.TESTLAB_STAGED_PLUGIN;
  assert.ok(plugin, 'missing TESTLAB_STAGED_PLUGIN');
  const project = await realpath(await mkdtemp(join(tmpdir(), 'testlab-handoff-')));
  const data = join(project, 'store');
  const store = join(data, createHash('sha256').update(project).digest('hex'));
  const execute = promisify(execFile);
  const handoff = async operation => {
    // Closing a relay is asynchronous with respect to the daemon's idle exit.
    // Retry lock contention only. A failed mutation is never replayed here.
    const deadline = Date.now() + 8000;
    for (;;) {
      try {
        const {stdout} = await execute(process.env.TESTLAB_HANDOFF_BIN, [operation, project, store]);
        return JSON.parse(stdout);
      } catch (error) {
        if (error.code !== 75 || Date.now() >= deadline) throw error;
        await delay(75);
      }
    }
  };
  t.after(() => rm(project, {recursive:true, force:true}));
  await symlink(join(root, 'node_modules'), join(project, 'node_modules'));
  await writeFile(join(project, 'playwright.config.ts'),
    "export default {projects:[{name:'api'},{name:'ios'},{name:'android'}],timeout:10000}");
  await writeFile(join(project, 'handoff.spec.ts'), `
import { test } from '@dolina/testlab';
test('saved result', async ({lab}, info) => {
  await lab.check({label:'platform', expected:'api', actual:info.project.name});
  await info.attach('receipt', {body:Buffer.from('offline'), contentType:'text/plain'});
});`);

  let legacyReport;
  const legacy = await connect(project, data);
  try {
    const {runId} = await legacy.call('run_start', {
      requestId:'before', projects:['api'], environment:'local',
    });
    assert.equal((await legacy.call('run_status', {runId, waitFor:'completion'})).state, 'passed');
    // Age only the isolated fixture while the legacy connection still owns it.
    // It survives default retention and becomes due after the explicit save.
    const {DatabaseSync} = await import('node:sqlite');
    const clock = new DatabaseSync(join(store,'runs.sqlite'));
    try {
      clock.prepare('UPDATE runs SET started=?,ended=? WHERE id=?').run(
        new Date(Date.now()-172801000).toISOString(),new Date(Date.now()-172800000).toISOString(),runId);
    } finally {clock.close();}
    legacyReport = await legacy.call('run_report', {runId});
    assert.equal(legacyReport.summary.passed, 1);
    assert.equal((await handoff('drain')).phase, 'draining');
  } finally {
    await legacy.close();
  }
  const verified = await handoff('verify');
  assert.equal(verified.phase, 'verified');
  const native = await handoff('activate');
  assert.equal(native.phase, 'native');
  assert.equal(native.generation, verified.generation + 1);
  assert.equal(native.digest, verified.digest);

  // Kill only this fixture's own writer. An executor with a dead parent
  // must drop connected readers, even if nobody submits another mutation.
  const {socketPath} = endpoint(project, data);
  const parent = spawn(join(plugin, 'bin/testlab-writer'),
    [store, process.execPath, join(plugin, 'dist/server.mjs')],
    {cwd:project, env:{...process.env, TESTLAB_DATA_DIR:data}, stdio:['ignore','ignore','inherit']});
  const exited = once(parent,'exit');
  let socket;
  try {
    const deadline = Date.now()+5000;
    for (;;) {
      socket = createConnection(socketPath);
      try { await once(socket,'connect'); break; }
      catch (error) {
        socket.destroy();
        if (!['ENOENT','ECONNREFUSED'].includes(error.code) || Date.now()>deadline) throw error;
        await delay(40);
      }
    }
    const closed = once(socket,'close', {signal:AbortSignal.timeout(3000)});
    socket.resume();
    assert.ok(parent.kill('SIGKILL'));
    await exited;
    await closed;
  } finally {
    socket?.destroy();
    if (!parent.killed) parent.kill();
  }

  const service = await connect(project, data, plugin);
  try {
    assert.deepEqual(await service.call('run_report', {runId:legacyReport.run.runId}), legacyReport);
    const job = {job:'run', project:{root:project, name:'handoff', dirs:[project]}};
    const {scope,presets} = await service.rpc('jobs.describe', job);
    assert.ok(presets.some(p => p.input.projects.join() === 'ios,android'));
    const input = presets.find(p => p.input.projects.join() === 'api').input;
    const plan = {...job, scope, input, plan:41, planTitle:'接口回归', requestId:'periodic-1'};
    assert.deepEqual(await service.rpc('jobs.lookup', plan), {state:'missing'});
    const {handle} = await service.rpc('jobs.start', plan);
    assert.notEqual(handle, legacyReport.run.runId);
    assert.equal((await service.rpc('jobs.lookup', plan)).handle, handle);
    assert.equal((await service.rpc('jobs.start', plan)).handle, handle);
    assert.equal((await service.call('run_status', {runId:handle, waitFor:'completion'})).state, 'passed');
    assert.deepEqual(await service.rpc('jobs.lookup', plan), {handle, state:'passed'});
    await assert.rejects(service.rpc('jobs.lookup', {...plan, plan:42}), /不属于此计划/);
    const result = await service.rpc('jobs.result', {...plan, handle});
    assert.equal(result.report, handle);
    assert.deepEqual(result.counts, [{passed:1, failed:0, skipped:0}]);
    const report = await service.call('run_report', {runId:handle});
    assert.equal(report.run.planTitle, plan.planTitle);
    assert.equal(report.run.title, plan.planTitle);
    assert.equal(report.sourcePlan, String(plan.plan));
    assert.equal(report.summary.passed, 1);
    assert.equal(report.cases[0].attempts[0].checks[0].actual, 'api');
    const runs = await service.call('run_list');
    assert.deepEqual(runs.map(r => r.runId), [handle, legacyReport.run.runId]);
    assert.equal(runs[0].planTitle, plan.planTitle);
    const initial = await service.call('storage_status');
    assert.equal(initial.items[0].id, handle);
    const manage = async args => {
      const reply = await service.rpc('tools/call', {name:'storage_manage',
        arguments:args,_meta:{'dolina/userGesture':true}});
      assert.ok(!reply.isError,reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    };
    for (const keep of [true,false]) {
      const saved = await manage({action:'pin',runId:handle,keep});
      assert.equal(saved.items[0].keep, keep);
      assert.equal(!!(await service.call('run_report',{runId:handle})).run.kept,keep);
    }
    const due = await manage({action:'save',days:{regression:1,debug:1,files:14}});
    assert.deepEqual(due.items.filter(r=>r.expired).map(r=>r.id),[legacyReport.run.runId]);
    const remaining = await manage({action:'clean',token:due.token});
    assert.deepEqual(remaining.items.map(r=>r.id),[handle]);
    const archived = await service.call('run_report',{runId:legacyReport.run.runId,brief:true});
    assert.equal(archived.run.archived,true);
    assert.deepEqual(archived.summary,legacyReport.summary);
    assert.equal((await service.rpc('jobs.result', {...plan,handle})).report,handle);
  } finally {
    await service.close();
  }
  await assert.rejects(handoff('rollback'), /previous snapshot was not restored/);
  assert.equal((await handoff('status')).phase, 'read_only');
  const {inventory} = await handoff('audit');
  assert.equal(inventory.rows.runs, 2);
  assert.equal(inventory.rows.plan_origins, 1);
  assert.equal(inventory.rows.artifacts, 1);
});

test('a verified project lesson follows a new MCP conversation but never another project', {timeout:60000}, async t => {
  const folder=await mkdtemp(join(tmpdir(),'testlab-lesson-'));
  const data=await mkdtemp(join(tmpdir(),'testlab-history-'));
  const other=await mkdtemp(join(tmpdir(),'testlab-independent-'));
  t.after(()=>Promise.all([folder,data,other].map(path=>rm(path,{recursive:true,force:true}))));
  await symlink(join(root,'node_modules'),join(folder,'node_modules'));
  await writeFile(join(folder,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  await writeFile(join(folder,'orders.ts'),'export const seedOrders = () => 2;');
  const write=(name,value)=>writeFile(join(folder,'order.spec.ts'),
    "import {test,expect} from '@playwright/test';import {seedOrders} from './orders';test('"+name+"',async()=>expect("+
    (value===2?'seedOrders()':value)+").toBe(2));");
  const plugin=process.env.TESTLAB_STAGED_PLUGIN ? resolve(process.env.TESTLAB_STAGED_PLUGIN) : undefined;
  const client=await connect(folder,data,plugin),peer=await connect(other,data,plugin);
  t.after(()=>Promise.all([client.close(),peer.close()]));
  const run=async(requestId,environment='local')=>{
    const {runId}=await client.call('run_start',{projects:['api'],environment,requestId});
    return client.call('run_status',{runId,waitFor:'completion'});
  };
  const draft = await client.call('project_inspect',{draft:true});
  assert.equal(draft.preflight.scope,'draft');
  assert.equal(draft.preflight.gettingStarted.draft,true);
  assert.match(draft.preflight.authoringPolicy,/沿用已有授权，不重复问/);
  assert.ok(draft.preflight.authoring);
  for(const key of ['readiness','environments','accountFile','agentDevice','simulators','knownIssues'])
    assert.equal(Object.hasOwn(draft.preflight,key),false,key);
  await write('order',1);
  const failed=await run('initial');
  assert.equal(failed.state,'failed');
  assert.deepEqual((await client.call('project_inspect')).preflight.recent,[]);
  const lookup={lessons:{query:'订单'}};
  assert.deepEqual((await client.call('project_inspect',lookup)).preflight.recent,[]);
  const failedCase=(await client.call('run_report',{runId:failed.runId})).cases[0].caseId;
  assert.equal((await client.call('project_inspect',{lessons:{caseId:failedCase}})).preflight.recent[0].failures,1);
  const base={failedRunId:failed.runId,category:'data',helper:'orders.ts#seedOrders',problem:'缺少合成订单',solution:'先准备两条合成记录'};
  const save=runId=>client.call('project_lesson_save',{...base,runId});
  await assert.rejects(save(failed.runId),/先失败/);
  await write('different case',2);
  await assert.rejects(save((await run('different')).runId),/原先失败/);
  await write('order',2);
  await assert.rejects(save((await run('other','staging')).runId),/同一环境/);
  const fixed=await run('fixed');
  assert.equal(fixed.state,'passed');
  const input={...base,runId:fixed.runId};
  await assert.rejects(client.call('project_lesson_save',{...input,solution:'token=redacted'}),/凭据/);
  assert.ok((await save(fixed.runId)).saved);
  await assert.rejects(peer.call('project_lesson_save',input),/RUN_NOT_FOUND/);
  assert.deepEqual((await peer.call('project_inspect')).preflight.lessons,[]);
  const reopened=await connect(folder,data,plugin);
  try {
    const initial=(await reopened.call('project_inspect')).preflight;
    assert.deepEqual(initial.lessons,[]);
    assert.deepEqual(initial.recent,[]);
    const {lessons}=(await reopened.call('project_inspect',lookup)).preflight;
    assert.equal(lessons.length,1);
    assert.equal(lessons[0].solution,base.solution);
    assert.equal(lessons[0].category,'data');
    const filter=async lessons=>(await reopened.call('project_inspect',{lessons})).preflight.lessons;
    assert.deepEqual(await filter({}),[]);
    assert.deepEqual(await filter({platform:'api'}),[]);
    assert.deepEqual(await filter({query:'无关功能'}),[]);
    assert.equal((await reopened.call('project_inspect',{draft:true,...lookup})).preflight.lessons[0].helper,base.helper);
    const panel=async (managed,args={})=>{
      const res=await reopened.rpc('tools/call',{name:'workspace_snapshot',arguments:args,
        _meta:{'dolina/managedRead':managed}});
      assert.ok(!res.isError,res.content[0].text);
      return JSON.parse(res.content[0].text).experience;
    };
    const page=await panel(true);
    assert.equal(page.rows[0].solution,base.solution);
    assert.equal(await panel(false),undefined);
    await assert.rejects(reopened.call('experience_clear',{token:page.token,id:page.rows[0].id}),/确认/);
    const sections=(await reopened.rpc('tools/list',{})).tools.find(tool=>tool.name==='workspace_snapshot').inputSchema.properties.section;
    if(sections){
      assert.equal((await panel(true,{section:'experience'})).rows[0].id,page.rows[0].id);
      assert.equal(await panel(false,{section:'open'}),undefined);
    }
    assert.equal((await filter({caseId:lessons[0].caseIds[0]})).length,1);
    const [order]=await filter({query:'订单',caseId:lessons[0].caseIds[0]});
    assert.equal(order.helper,base.helper);
    assert.deepEqual(await filter({caseId:'other'}),[]);
    await reopened.call('project_lesson_save',{...input,problem:'订单记录不足'});
    if(sections)assert.equal(await panel(true,{section:'open'}),undefined);
    assert.deepEqual((await filter({query:'订单'})).map(l=>l.problem),['订单记录不足']);
    assert.deepEqual(await filter({platform:'ios'}),[]);
    assert.deepEqual(await filter({category:'dialog'}),[]);
    assert.deepEqual(await filter({environment:'staging'}),[]);
    assert.equal((await filter({query:'订单',platform:'api',category:'data',revision:'changed'}))[0].reason,'revision_changed');
    await assert.rejects(client.call('project_lesson_save',{...input,category:'invalid'}),/分类/);
    assert.equal(lessons[0].recheck,false);
    await write('order',1);
    await run('regression');
    await write('unrelated',2);
    await run('unrelated');
    const stale=(await filter({query:'订单'}))[0];
    assert.equal(stale.recheck,true);
    assert.equal(stale.solution,undefined);
    assert.equal(stale.helper,undefined);
    await write('order',2);
    await run('restored');
    assert.equal((await filter({query:'订单'}))[0].recheck,false);
    await writeFile(join(folder,'orders.ts'),'export const seedOrders = () => 3;');
    assert.equal((await filter({query:'订单'}))[0].reason,'helper_changed');
  } finally {await reopened.close();}
});

async function manualRun(t, spec, options={}) {
  const dir=await mkdtemp(join(tmpdir(),'testlab-manual-'));
  const data=await mkdtemp(join(tmpdir(),'testlab-manual-data-'));
  t.after(()=>Promise.all([dir,data].map(path=>rm(path,{recursive:true,force:true}))));
  await symlink(join(root,'node_modules'), join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'), "export default { projects: [{name:'api'}], timeout:15000 }");
  const plugin=process.env.TESTLAB_STAGED_PLUGIN ? resolve(process.env.TESTLAB_STAGED_PLUGIN) : join(root,'packages/plugin');
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await writeFile(join(dir,'manual.spec.ts'), spec);
  const s=await connect(dir,data,plugin);
  t.after(()=>s.close());
  const meta={'dolina/sourceConversation':'47b02473-a417-43bb-9bd8-e50e505f8587'};
  const call=async(name,args,context)=>{
    const result=await s.rpc('tools/call',{name,arguments:args,_meta:{...meta,'dolina/userInput':context}});
    assert.ok(!result.isError,JSON.stringify(result));
    return result;
  };
  const start=await call('run_start',{requestId:'manual',projects:['api'],environment:'fixture',...options});
  const {runId}=JSON.parse(start.content[0].text);
  const args={runId,waitFor:'completion',waitMs:4000};
  const request=async()=> (await call('run_status',args,{probe:false}))._meta?.['dolina/userInput'];
  const signal=async(id,action)=>JSON.parse((await call('run_status',args,{probe:true,signal:{id,action}})).content[0].text);
  return {s,runId,dir,request,signal};
}

test('Playwright manual step pauses, resumes, verifies on demand and wakes completion on step end', {timeout:30000}, async t=>{
  const {s,runId,dir,request,signal}=await manualRun(t, `
import {test} from './kit/index';
import {existsSync,appendFileSync} from 'node:fs';
test('manual', async ({lab}) => {
  await lab.waitForUser('请在手机上完成登录',async ()=>{
    appendFileSync('checks','x');
    return existsSync('signed-in');
  },{timeoutMs:12000,intervalMs:10000});
  await lab.step('检查地址', async ()=>{await new Promise(resolve=>setTimeout(resolve,600));});
});
`);
  const first=await request();
  if (!first) throw Error(JSON.stringify((await s.call('run_status',{runId})).events.slice(-5)));
  assert.equal(first.question,'请在手机上完成登录');
  assert.equal(first.paused,false);
  assert.equal((await signal(first.id,'pause')).userWait,'paused');
  const paused=await request();
  assert.equal(paused.paused,true);
  assert.equal(paused.deadlineAt,first.deadlineAt);
  assert.equal((await signal(first.id,'recheck')).userWait,'expired');
  assert.equal(await readFile(join(dir,'checks'),'utf8'),'x');
  assert.equal((await signal(paused.id,'resume')).userWait,'pending');
  assert.equal(await readFile(join(dir,'checks'),'utf8'),'xx');
  const again=await request();
  assert.equal(again.paused,false);
  assert.equal((await signal(again.id,'recheck')).userWait,'pending');
  const last=await request();
  await writeFile(join(dir,'signed-in'),'ok');
  const after=await signal(last.id,'recheck');
  assert.equal(after.userWait,'ended');
  assert.equal(after.state,'running');
  assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,'passed');
  assert.equal(await request(),undefined);
});

test('Playwright manual step skips satisfied checks and withdraws when the device is ready', {timeout:20000}, async t=>{
  const {s,runId,dir,request,signal}=await manualRun(t, `
import {test} from './kit/index';
import {existsSync} from 'node:fs';
test('auto', async ({lab}) => {
  await lab.waitForUser('已满足的条件',async ()=>true);
  await lab.waitForUser('请确认设备',async ()=>existsSync('ready'),{timeoutMs:6000,intervalMs:150});
});
`);
  const first=await request();
  assert.equal(first.question,'请确认设备');
  await writeFile(join(dir,'ready'),'ok');
  assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,'passed');
  assert.equal(await request(),undefined);
  assert.equal((await signal(first.id,'recheck')).userWait,'expired');
});

test('Playwright manual step expires while paused without another check', {timeout:20000}, async t=>{
  const {s,runId,dir,request,signal}=await manualRun(t, `
import {test} from './kit/index';
import {appendFileSync} from 'node:fs';
test('expire', async ({lab}) => {
  await lab.waitForUser('请确认设备',async ()=>{
    appendFileSync('checks','x');
    return false;
  },{timeoutMs:2000,intervalMs:1000});
});
`);
  const first=await request();
  assert.equal((await signal(first.id,'pause')).userWait,'paused');
  const paused=await request();
  assert.equal(paused.deadlineAt,first.deadlineAt);
  assert.equal((await s.call('run_status',{runId,waitFor:'completion',waitMs:6000})).state,'failed');
  assert.equal(await readFile(join(dir,'checks'),'utf8'),'x');
  assert.equal((await signal(paused.id,'resume')).userWait,'expired');
  assert.equal(await request(),undefined);
});

test('manual login timeout is reported as an environment block', {timeout:20000}, async t=>{
  const {s,runId,request}=await manualRun(t, `
import {test} from './kit/index';
test('登录前置',async ({lab})=>{
  await lab.waitForUser('请在手机上完成登录',async ()=>false,{timeoutMs:1200,intervalMs:200});
  await lab.check({label:'不应执行',actual:true,expected:true});
});
`);
  assert.match((await request()).question,/完成登录/);
  const done=await s.call('run_status',{runId,waitFor:'completion',waitMs:4000});
  assert.equal(done.state,'failed');
  const report=await s.call('run_report',{runId});
  assert.equal(report.run.outcome,'blocked');
  assert.equal(report.cases[0].attempts[0].checks.length,0);
  assert.match(report.cases[0].attempts[0].error,/人工操作超时|Step timeout/);
});

test('Playwright manual login succeeds before a separate data shortage stops the case', {timeout:20000}, async t=>{
  const {s,runId,dir,request,signal}=await manualRun(t, `
import {test} from './kit/index';
import {existsSync,writeFileSync} from 'node:fs';
test('预置记录',async ({lab})=>{
  await lab.waitForUser('请在手机上登录',async ()=>existsSync('signed-in'),{intervalMs:10000,timeoutMs:12000});
  const records=['fixture'];
  await lab.precondition({label:'预置记录数量',expected:2,actual:records.length});
  writeFileSync('mutation','forbidden');
});
`);
  const login=await request();
  await writeFile(join(dir,'signed-in'),'ok');
  assert.equal((await signal(login.id,'recheck')).userWait,'ended');
  assert.equal((await s.call('run_status',{runId,waitFor:'completion',waitMs:4000})).state,'failed');
  assert.equal(await request(),undefined);
  const attempt=(await s.call('run_report',{runId})).cases[0].attempts[0];
  assert.match(attempt.error,/前置条件未满足 · 预置记录数量，需要 2，实际 1/);
  assert.doesNotMatch(attempt.error,/超时/);
  assert.deepEqual(attempt.observations,[{kind:'precondition',label:'预置记录数量',value:1,expected:2,met:false}]);
  assert.equal(attempt.checks.length,0);
  await assert.rejects(readFile(join(dir,'mutation')), {code:'ENOENT'});
});

test('Playwright manual prerequisite evidence does not verify the product', {timeout:20000}, async t=>{
  const {s,runId,request}=await manualRun(t, `
import {test} from './kit/index';
test('setup only',async ({lab})=>{
  await lab.waitForUser('请登录',async ()=>true);
  await lab.precondition({label:'测试账号可用',actual:true,expected:true});
});
`);
  assert.equal(await request(),undefined);
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed');
  assert.equal(attempt.observations[0].met,true);
  assert.equal(attempt.checks.length,0);
  if (report.verification) assert.equal(report.verification[0].status,'unverified');
});

test('workflow runs label debug separately and verify restoration from a fresh read', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('one flow',async ({lab})=>{
  let n=1;
  await lab.withRestore({label:'cart',capture:async()=>n,restore:async before=>{n=before},verify:async before=>before===n},async()=>{
    n++;
    await lab.check({label:'added',actual:n,expected:2});
  });
  await lab.check({label:'restored',actual:n,expected:1});
});
`,{purpose:'debug',requiredChecks:['added','restored']});
  const finish=async runId=>{
    await s.call('run_status',{runId,waitFor:'completion'});
    return s.call('run_report',{runId});
  };
  const debug=await finish(runId);
  assert.equal(debug.run.purpose,'debug');
  assert.equal(debug.acceptance.fullRegression,false);
  assert.deepEqual(debug.cases[0].attempts[0].observations.map(o=>o.value),['pending','verified']);
  assert.equal(debug.acceptance.allVerified,true);
  const next={projects:['api'],environment:'fixture',purpose:'regression',requiredChecks:['added','restored']};
  await assert.rejects(s.call('run_start',{...next,requestId:'manual'}),/CONFLICT/);
  const formal=await s.call('run_start',{...next,requestId:'formal'});
  const report=await finish(formal.runId);
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual((await s.call('run_list',{purpose:'debug'})).map(r=>r.runId),[runId]);
  assert.deepEqual((await s.call('run_list',{purpose:'regression'})).map(r=>r.runId),[formal.runId]);
});
test('workflow restores after a failed operation, fails closed when readback differs', {timeout:20000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
for (const restore of [true,false]) test('cleanup '+restore,async ({lab})=>{
  let n=2;
  await lab.withRestore({label:'order',capture:async()=>n,verify:async before=>n===before,
    restore:async before=>{if(restore)n=before}},async()=>{
    n=0;
    if(restore) throw Error('business failure');
  });
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  assert.equal(report.summary.failed,2);
  assert.match(report.cases[0].attempts[0].error,/business failure/);
  assert.equal(report.cases[0].attempts[0].observations.at(-1).value,'verified');
  assert.equal(report.cases[1].attempts[0].observations.at(-1).value,'unverified');
  assert.equal(report.acceptance.unresolved.length,1);
  assert.equal(report.acceptance.fullRegression,false);
});

const screenFixture=`
import {test} from './kit/index';
import {openDevice} from './kit/device.mjs';
import {writeFile} from 'node:fs/promises';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
let shots=0;
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}},interactions:{fill:async()=>{}},
  capture:{snapshot:async()=>({nodes:[{ref:'one',label:'登录',identifier:'account',type:'Button',enabled:true}]}),
    screenshot:async({path})=>{shots++;await writeFile(path,png);}}
})};
`;

test('private nested step hides parent tail but not subsequent siblings', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,screenFixture+`
test('scope',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fake';
  for (const screenshots of [true,'all','failures']) {
    const device=await openDevice({sdk,platform:'android',app:'fixture',serial:'fake',screenshots});
    try {
      await lab.step('parent',async()=>{
        await lab.step('identity',()=>lab.sensitive(()=>lab.step('private',()=>device.launch())));
        await lab.step('public '+screenshots,()=>device.launch());
        if(screenshots==='failures')await lab.step('public failure',async()=>{throw Error('expected')});
      });
    } finally {await device.close();}
  }
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const steps=report.cases[0].attempts[0].steps;
  assert.deepEqual(steps.filter(x=>x.artifacts?.length).map(x=>x.title),['public true','public all','public failure']);
});

test('full capture keeps input, authorization, manual steps, individual checks and failure in the local report',{timeout:30000},async t=>{
  const {s,runId,dir,request,signal}=await manualRun(t,screenFixture+`
import {existsSync} from 'node:fs';
test('screens',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fake';
  const device=await openDevice({sdk,platform:'android',app:'fixture',serial:'fake',screenshots:'all'});
  try {
    await lab.step('登录',()=>device.fill('account','sample-only'));
    await lab.step('授权弹窗',()=>device.launch());
    await lab.waitForUser('确认测试操作',async()=>existsSync('manual-done'),{timeoutMs:10000});
    await lab.step('继续操作',()=>lab.check({label:'可见',actual:true,expected:true}));
    await lab.sensitive(()=>lab.step('按要求排除',()=>device.launch()));
    if(shots!==6)throw Error('unexpected count '+shots);
    await lab.step('检查结果',()=>lab.check({label:'数量',actual:1,expected:2}));
  } finally {await device.close();}
});
`);
  const prompt=await request();
  if(prompt) {
    await writeFile(join(dir,'manual-done'),'ok');
    await signal(prompt.id,'recheck');
  }
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.match(attempt.error,/数量/);
  const owners=attempt.steps.flatMap(step=>(step.artifacts??[]).map(img=>[step.title,img.name]));
  assert.deepEqual(owners,[['登录','步骤结束.png'],['授权弹窗','步骤结束.png'],
    ['人工操作 · 确认测试操作','人工操作前.png'],['人工操作 · 确认测试操作','人工操作后.png'],
    ['继续操作','步骤结束.png'],['可见','断言现场.png'],['数量','失败现场.png']]);
  assert.deepEqual(report.screenshots,{total:7,steps:7,cases:0,available:7,purged:0,reasons:{sensitive:1}});
  assert.deepEqual((await s.call('run_report',{runId,brief:true})).screenshots,report.screenshots);
  assert.doesNotMatch(JSON.stringify(report),/sample-only/);
});

test('capture precedes automatic prompt dismissal and refreshes the target before acting',{timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,screenFixture+`
test('dialog',async({lab})=>{
  process.env.TESTLAB_IOS_UDID='fake';
  const rule={app:'fixture',title:'“Fixture”想要粘贴',kind:'paste',button:'不允许粘贴'};
  const original=sdk.createAgentDeviceClient;
  let done=false;
  sdk.createAgentDeviceClient=()=>{
    const dev=original();
    dev.capture.snapshot=async()=>({nodes:done?[{ref:'ready',type:'Button'}]:[
      {type:'Alert',index:0,label:rule.title},
      {type:'Button',index:1,parentIndex:0,label:rule.button,ref:shots?'new':'old'}
    ]});
    dev.interactions.press=async({ref})=>{
      if(ref!=='@new'||shots!==1)throw Error('stale target');
      done=true;
    };
    return dev;
  };
  const device=await openDevice({sdk,platform:'ios',app:'fixture',serial:'fake',screenshots:'all',dialogs:[rule]});
  try {await lab.step('遇到弹窗',()=>device.page());} finally {await device.close();}
  if(!done)throw Error('did not dismiss');
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const a=report.cases[0].attempts[0];
  assert.equal(a.error,undefined);
  assert.deepEqual(a.steps.find(i=>i.title==='遇到弹窗').artifacts.map(x=>x.name),['弹窗处理前.png','步骤结束.png']);
});

test('full capture is the default and still records a late failure',{timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,screenFixture+`
test('budget',async({lab})=>{
  process.env.TESTLAB_IOS_UDID='fake';
  const options={sdk,platform:'ios',app:'fixture',serial:'fake'};
  const first=await openDevice({...options,screenshots:'all'});
  try {await lab.step('登录',()=>first.launch());}finally{await first.close();}
  const next=await openDevice(options);
  try {await lab.step('标题',()=>next.launch());}finally{await next.close();}
  const original=sdk.createAgentDeviceClient;
  sdk.createAgentDeviceClient=()=>{
    const dev=original();
    dev.capture.snapshot=async()=>({nodes:[{label:'fixture'}]});
    return dev;
  };
  const device=await openDevice(options);
  try {
    for(let i=0;i<20;i++)await lab.step('操作'+i,()=>device.launch());
    await lab.step('终点',()=>lab.check({label:'最终数量',actual:0,expected:1}));
  }finally {await device.close();}
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const a=report.cases[0].attempts[0];
  assert.match(a.error,/最终数量/);
  assert.equal(a.steps.find(i=>i.title==='最终数量').artifacts[0].name,'失败现场.png');
  assert.deepEqual(report.screenshots,{total:23,steps:23,cases:0,available:23,purged:0,reasons:{}});
});

test('device screenshots cover every step except an explicit lab.sensitive block', {timeout:30000}, async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
import {openDevice} from './kit/device.mjs';
import {writeFile} from 'node:fs/promises';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
let shots=0;
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}},
  capture:{snapshot:async()=>({nodes:[{label:'fixture'}]}),screenshot:async({path})=>{shots++;await writeFile(path,png);}}
})};
test('evidence',async({lab})=>{
  process.env.TESTLAB_IOS_UDID='fake';
  const options={sdk,platform:'ios',app:'demo',serial:'fake'};
  const device=await openDevice(options);
  try{
    await lab.step('查看商品',async()=>{
      await device.launch();
      await lab.check({label:'数量',expected:1,actual:1});
      await lab.check({label:'详情',expected:true,actual:true});
    });
    await lab.step('用户操作',()=>lab.sensitive(()=>device.launch()));
    await lab.step('待确认',()=>lab.waitForUser('完成操作',async()=>true));
    await lab.step('验证码',()=>device.launch());
  }finally{await device.close();}
  const before=shots;
  const disabled=await openDevice({...options,screenshots:false});
  try {await lab.step('禁用',()=>disabled.launch());}finally{await disabled.close();}
  if(shots!==before)throw Error('disabled camera');
  const other=await openDevice({...options,screenshots:'failures'});
  try {
    await lab.step('只在失败时留图',async()=>{});
    if(shots!==before)throw Error('unexpected success capture');
    await lab.step('保存商品',()=>lab.check({label:'提交结果',actual:false,expected:true}));}
  finally {await other.close();}
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const r=await s.call('run_report',{runId});
  const a=r.cases[0].attempts[0];
  assert.match(a.error,/提交结果/);
  assert.equal(a.artifacts?.length??0,0);
  assert.deepEqual(a.steps.flatMap(x=>(x.artifacts??[]).map(im=>[x.title,im.name])),[['查看商品','步骤结束.png'],['数量','断言现场.png'],['详情','断言现场.png'],['待确认','步骤结束.png'],['验证码','步骤结束.png'],['提交结果','失败现场.png']]);
  const ops=a.steps.flatMap(x=>(x.evidence??[]).filter(e=>e.data.kind==='device').map(e=>[x.title,e.data.label]));
  assert.deepEqual(ops,[['查看商品','打开应用'],['验证码','打开应用'],['禁用','打开应用']]);
  assert.equal(a.steps.find(x=>x.title==='数量').error,undefined);
  assert.equal(r.network,undefined);
});

test('a platform branch is scoped to the project and available in a fresh MCP session',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'testlab-branch-'));
  const data=await mkdtemp(join(tmpdir(),'testlab-target-data-'));
  t.after(()=>Promise.all([dir,data].map(path=>rm(path,{recursive:true,force:true}))));
  const git=(...args)=>promisify(execFile)('git',['-C',dir,...args]);
  await git('init','-qb','main');
  await writeFile(join(dir,'settings.gradle'),'');
  await mkdir(join(dir,'app')); await writeFile(join(dir,'app','build.gradle'),"plugins { id 'com.android.application' }");
  await git('add','.');
  await git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture');
  await git('branch','release');
  const first=await connect(dir,data,process.env.TESTLAB_STAGED_PLUGIN);
  try {
    const target=await first.call('source_target',{platform:'android',branch:'release'});
    assert.equal(target.targets.android.ref,'refs/heads/release');
  } finally {await first.close();}
  const second=await connect(dir,data,process.env.TESTLAB_STAGED_PLUGIN);
  try {
    const inspected=await second.call('project_inspect',{draft:true});
    assert.equal(inspected.targets.android.branch,'release');
    assert.equal(inspected.sourceRepository.branch,'main');
    assert.ok(inspected.card.rows.some(row=>row.text.startsWith('测试 release')));
    assert.deepEqual((await second.call('source_target',{platform:'android',branch:'HEAD'})).targets,{});
  } finally {await second.close();}
});

test('catalog launch: dynamic cases, per-platform proof, authoring isolation, and direct reruns', {timeout:45000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-library-'));
  const data=await mkdtemp(join(tmpdir(),'tl-reports-'));
  t.after(()=>Promise.all([dir,data].map(path=>rm(path,{recursive:true,force:true}))));
  await symlink(join(root,'node_modules'),join(dir,'node_modules'));
  const projects=['web','api'], environment='local';
  await writeFile(join(dir,'playwright.config.ts'),"export default {projects:[{name:'web'},{name:'api'}]}");
  await writeFile(join(dir,'sample.spec.ts'),`
    import {test} from '@dolina/testlab';
    for (const title of ['first','second']) test(title,async({lab},info)=>{
      await lab.check({label:'visible',actual:true,expected:true});
      if(info.project.name==='api') await lab.check({label:'count',actual:1,expected:1});
    });`);
  const client=await connect(dir,data,process.env.TESTLAB_STAGED_PLUGIN?resolve(process.env.TESTLAB_STAGED_PLUGIN):undefined);
  t.after(()=>client.close());
  const page=()=>client.call('workspace_snapshot',{section:'overview'});
  const names=await client.call('case_discover',{projects});
  assert.equal(names.cases.length,2);
  const entry={...names.cases[0].flow,requiredChecks:['visible'],requiredChecksByProject:{api:['count']}};
  assert.equal(entry.title,'first');
  const file=join(dir,'testlab.flows.json');
  await writeFile(file,JSON.stringify([entry]));
  const {catalog}=await page();
  assert.equal(catalog.length,1);
  const {catalogKey,published}=catalog[0];
  assert.equal(published,false);
  const shared={projects,environment,catalogKey};
  const viaAgent=await client.rpc('tools/call',{name:'run_start',arguments:{...shared,requestId:'draft'},
    _meta:{'dolina/sourceConversation':'85bd78b1-f3f6-48a0-9e12-987481489d93'}});
  const draft=JSON.parse(viaAgent.content[0].text);
  assert.equal(draft.purpose,'debug');
  const finish=async({runId})=>{
    assert.equal((await client.call('run_status',{runId,waitFor:'completion'})).state,'passed');
    return client.call('run_report',{runId,brief:true});
  };
  assert.equal((await finish(draft)).acceptance.fullRegression,false);
  assert.equal((await page()).runs.length,0);
  assert.equal((await client.call('run_list',{purpose:'debug'})).length,1);
  const full={...shared,requestId:'both',purpose:'regression'};
  const handle=await client.call('run_start',full);
  const receipt=await finish(handle);
  assert.equal(receipt.run.title,'first');
  assert.equal(receipt.acceptance.byProject.api.required,2);
  assert.equal(receipt.acceptance.byProject.web.required,1);
  assert.equal(receipt.acceptance.fullRegression,true);
  assert.equal(receipt.cases,undefined);
  assert.equal((await client.call('run_report',{runId:handle.runId})).cases.length,2);
  assert.deepEqual((await page()).runs.map(r=>r.runId),[handle.runId]);
  const single=await finish(await client.call('run_start',{...full,requestId:'one',projects:['web']}));
  assert.deepEqual(Object.keys(single.acceptance.byProject),['web']);
  assert.equal(single.acceptance.allVerified,true);
  assert.equal(single.acceptance.fullRegression,false);
  const incomplete=await client.call('run_start',{requestId:'gap',projects,environment,purpose:'regression',
    requiredChecks:['visible','count']});
  const state=await client.call('run_status',{runId:incomplete.runId,waitFor:'completion'});
  assert.equal(state.state,'failed');
  const incompleteReport=await client.call('run_report',{runId:incomplete.runId,brief:true});
  assert.deepEqual(incompleteReport.acceptance.byProject.web.missingChecks,['count']);
  assert.match(incompleteReport.errors.join(' '),/web.*count/);
  await assert.rejects(client.call('run_start',{...full,requestId:'invalid',projects:['other']}),/平台/);
  await writeFile(file,JSON.stringify([{...entry,title:'changed'}]));
  await assert.rejects(client.call('run_start',{...full,requestId:'stale'}),/刷新/);
  assert.equal((await client.call('run_start',full)).runId,handle.runId);
});

test('legacy template file launch runs only the selected file without evaluating code when browsing',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-old-'));
  const data=await mkdtemp(join(tmpdir(),'tl-data-'));
  t.after(()=>Promise.all([dir,data].map(path=>rm(path,{recursive:true,force:true}))));
  await symlink(join(root,'node_modules'),join(dir,'node_modules'));
  await mkdir(join(dir,'tests/api'),{recursive:true});
  await writeFile(join(dir,'playwright.config.ts'),"export default {projects:[{name:'api',testDir:'./tests/api'}]}");
  for (const name of ['one','two']) await writeFile(join(dir,'tests/api',name+'.spec.ts'),
    "import {test,expect} from '@playwright/test';test('same',()=>expect('"+name+"').toBe('one'));");
  const client=await connect(dir,data,process.env.TESTLAB_STAGED_PLUGIN?resolve(process.env.TESTLAB_STAGED_PLUGIN):undefined);
  t.after(()=>client.close());
  const page=await client.call('workspace_snapshot',{section:'overview'});
  assert.equal(page.catalog.length,2);
  const {catalogKey}=page.catalog.find(x=>x.title==='one');
  const {runId}=await client.call('run_start',{requestId:'legacy',projects:['api'],catalogKey,environment:'local'});
  assert.equal((await client.call('run_status',{runId,waitFor:'completion'})).state,'passed');
  assert.equal((await client.call('run_report',{runId})).cases.length,1);
});

test('MCP selects a debug entry or an independent case without contaminating normal discovery', {timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'testlab-focus-'));
  const data=await mkdtemp(join(tmpdir(),'testlab-focus-data-'));
  await symlink(join(root,'node_modules'),join(dir,'node_modules'),'junction');
  await writeFile(join(dir,'playwright.config.ts'),"export default {projects:[{name:'api'}],workers:1}");
  await cp(join(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin','templates/project/kit'),join(dir,'kit'),{recursive:true});
  await writeFile(join(dir,'example.spec.ts'),`
    import {test,debugStep} from './kit/index';
    const shared=async lab=>lab.check({label:'shared',actual:2,expected:2});
    debugStep('review','test one part',async({lab})=>{await shared(lab);});
    debugStep('other','unrelated',async()=>{throw Error('other step');});
    test('one @small',async({lab})=>shared(lab));
    test('two @small-more',async({lab})=>shared(lab));
  `);
  const s=await connect(dir,data,process.env.TESTLAB_STAGED_PLUGIN);
  t.after(async()=>{await s.close();await Promise.all([dir,data].map(path=>rm(path,{force:true,recursive:true})));});
  const _meta={'dolina/sourceConversation':'scope-a','dolina/completionWaitMs':1};
  const run=(name,args,meta=_meta)=>s.rpc('tools/call',{name,arguments:args,_meta:meta});
  const input={projects:['api'],environment:'fixture',purpose:'debug',requestId:'local',select:{step:'review'}};
  for(const change of [{purpose:'regression'},{select:{step:'.*'}},{select:{step:'review',grep:'.'}},{retries:1}])
    assert.equal((await run('run_start',{...input,...change})).isError,true);
  const start=async options=>JSON.parse((await run('run_start',options)).content[0].text);
  const {runId,nextForResult}=await start(input);
  assert.equal((await start(input)).runId,runId);
  const idle=await run('run_status',nextForResult.arguments);
  assert.equal(idle._meta?.['dolina/pending'],true,JSON.stringify(idle));
  assert.equal((await run('run_status',{...nextForResult.arguments,waitMs:0}))._meta,undefined);
  const finish=async id=>{
    const r=await run('run_status',{runId:id,waitFor:'completion'},{..._meta,'dolina/completionWaitMs':15000});
    assert.equal(r._meta,undefined);
    const report=await s.call('run_report',{runId:id});
    assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
    return report;
  };
  const local=await finish(runId);
  assert.equal(local.cases.length,1);
  assert.match(local.cases[0].title,/test one part/);
  assert.equal(local.acceptance.fullRegression,false);
  const single=await finish((await start({...input,requestId:'single',purpose:'regression',requiredChecks:['shared'],select:{caseTag:'small'}})).runId);
  assert.equal(single.acceptance.fullRegression,false);
  assert.equal(single.cases.length,1);
  assert.equal(single.cases[0].title,'one @small');
  const all=await finish((await start({...input,requestId:'all',select:{},purpose:'regression'})).runId);
  assert.equal(all.cases.length,2);
  assert.ok(all.cases.every(c=>!c.title.includes('tl-step')));
});

test('MCP reuses local helpers across conversations, invalidates edits and runs both original cases after extraction', {timeout:60000}, async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-reuse-')));
  const project=join(dir,'suite'), data=join(dir,'store');
  let s;
  t.after(async()=>{await s?.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(join(project,'pages'),{recursive:true});
  await cp(join(plugin,'templates/project/kit'),join(project,'kit'),{recursive:true});
  await symlink(join(root,'node_modules'),join(project,'node_modules'),'junction');
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const common=join(project,'pages/common.ts');
  await writeFile(common,"export const ignored=()=>1;export function units(n:number){return n}");
  const source=(title)=>`import {test} from './kit/index';
import {units as count,ignored} from './pages/common'
function total(q:number){return q*2}
const bill=(n:number)=>total(count(n))
test('${title}',async({lab})=>{
  if(false)ignored();
  await lab.check({label:'合计',expected:6,actual:bill(3)})
})`;
  for(const title of ['cart','order'])await writeFile(join(project,title+'.spec.ts'),source(title));
  s=await connect(project,data,plugin);
  const inspect=async(reuse)=> (await s.call('project_inspect',{draft:true,...(reuse?{reuse}:{lessons:{query:'total'}})})).preflight.reuse;
  const first=await inspect();
  assert.equal(first.total,2);
  const {helper,extract:{key}}=first.matches[0];
  const apply=async()=>s.rpc('tools/call',{name:'helper_extract',arguments:{helper,key},_meta:{'dolina/sourceConversation':'case-reuse'}});
  await assert.rejects(s.call('helper_extract',{helper,key}),/会话/);
  await writeFile(join(project,'order.spec.ts'),source('order')+'\n');
  assert.match((await apply()).content[0].text,/REUSE_CHANGED/);
  await writeFile(join(project,'order.spec.ts'),source('order'));
  const result=await apply();
  assert.ok(!result.isError,result.content[0].text);
  const change=JSON.parse(result.content[0].text);
  assert.deepEqual(change.changed,['cart.spec.ts','order.spec.ts']);
  const detail=async(id=change.helper,extra={})=>(await inspect({helper:id,...extra})).matches[0];
  assert.equal((await detail()).affectedCount,2);
  const run=async purpose=>{
    const {runId}=await s.call('run_start',{requestId:purpose,projects:['api'],purpose,environment:'fixture',requiredChecks:['合计']});
    const done=await s.call('run_status',{runId,waitFor:'completion',waitMs:20000});
    assert.equal(done.state,'passed',JSON.stringify(done.errors));
    assert.equal((await s.call('run_report',{runId})).summary.passed,2);
  };
  await run('debug');
  assert.equal((await detail()).evidence[0]?.state,'debug_passed');
  await run('regression');
  await s.close();
  s=await connect(project,data,plugin);
  assert.equal((await detail()).evidence[0]?.state,'passed');
  assert.equal((await detail(undefined,{platform:'ios'})).unverified,true);
  assert.equal((await detail(undefined,{environment:'elsewhere'})).unverified,true);
  assert.equal((await detail('pages/common.ts#ignored')).unverified,true);
  assert.equal((await detail('pages/common.ts#units')).affectedCount,2);
  assert.equal((await detail('cart.spec.ts#bill')).evidence[0]?.state,'passed');
  await writeFile(common,(await readFile(common,'utf8'))+'\n');
  assert.equal((await detail('cart.spec.ts#bill')).evidence[0]?.state,'changed');
  assert.equal((await detail()).evidence[0]?.state,'passed');
});

test('index isolates projects and teams, preserves closures and follows page objects without executing project code',async t=>{
  const pkg=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const {lookup,extract}=await import((await import('node:url')).pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-static-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const [a,b]=['a','b'].map(id=>({tests:join(dir,id),team:{scope:'team-1'}}));
  for(const {tests} of [a,b]){
    await mkdir(join(tests,'pages'),{recursive:true});
    await writeFile(join(tests,'pages/reader.ts'),`
      throw Error("must not run");
      export class Reader {
        async load(){await this.fetchRows()}
        async fetchRows(){await step('读取库存',async()=>{})}
      }
      /** @purpose 查询库存
       * @platform api web */
      export const findStock=()=>1;
      export const secretToken=()=>"hidden-value";
    `);
    await writeFile(join(tests,'pages/secret.ts'),'export function hidden(){}');
    for(const file of ['one','two'])await writeFile(join(tests,file+'.spec.ts'),`
      import {Reader as Panel} from './pages/reader';
      const factor=3;
      function local(q:number){return q*factor}
      const units=(q:number)=>q+1
      test('仓库',async()=>{const view=new Panel();await view.load();local(units(1))})
    `);
  }
  const result=lookup(a,{query:'读取库存'});
  assert.equal(result.matches[0].helper,'pages/reader.ts#Reader.fetchRows');
  assert.equal(result.matches[0].affectedCount,2);
  assert.doesNotMatch(JSON.stringify(lookup(a)),/secretToken|hidden|must not run/);
  for(const row of lookup(a,{query:'local'}).matches){
    assert.equal(row.extract,undefined);
    assert.deepEqual(row.captures,['factor']);
  }
  const [tagged]=lookup(a,{query:'查询库存'}).matches;
  assert.equal(tagged.helper,'pages/reader.ts#findStock');
  assert.deepEqual(tagged.platformHints,['api','web']);
  const row=lookup(a,{query:'units'}).matches[0];
  const plan={helper:row.helper,key:row.extract.key};
  assert.throws(()=>extract(b,plan),/REUSE_CHANGED/);
  assert.throws(()=>extract({...a,team:{scope:'team-2'}},plan),/REUSE_CHANGED/);
  assert.throws(()=>extract({...a,active:new Set(['busy'])},plan),/运行中/);
  await mkdir(join(a.tests,'tests'));
  await symlink(b.tests,join(a.tests,'tests/shared'),'junction');
  assert.throws(()=>extract(a,plan),/REUSE_CHANGED/);
  await assert.rejects(readFile(join(b.tests,'units.ts')),/ENOENT/);
  const second=lookup(b,{query:'units'}).matches[0];
  const moved=extract(b,{helper:second.helper,key:second.extract.key});
  assert.match(await readFile(join(b.tests,'tests/shared/units.ts'),'utf8'),/export const units/);
  assert.equal(lookup(b,{helper:moved.helper}).matches[0].affectedCount,2);
  await writeFile(join(b.tests,'pages/bad.ts'),'function broken(');
  assert.equal(lookup(b).incomplete,true);
  assert.equal(lookup(b,{query:'units'}).matches[0].extract,undefined);
});

test('index isolates local validation evidence by team, build and experience reset and rejects stale success',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  const pkg=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const {lookup,indexSuite}=await import((await import('node:url')).pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=await realpath(await mkdtemp(join(tmpdir(),'testlab-history-')));
  t.after(()=>{db.close();return rm(tests,{recursive:true,force:true});});
  await writeFile(join(tests,'inventory.spec.ts'),"export const inventory=(rows:unknown[])=>rows.length");
  const [row]=indexSuite(tests).rows;
  const service={tests,db,team:{scope:'a'}};
  db.exec('CREATE TABLE runs(id,state,params,ended); CREATE TABLE events(run,seq,body)');
  const add=(id,state,team,age=0)=>{
    const params={team:{scope:team},appIds:{ios:'example.app'},environment:'local',source:{commit:'abc'}};
    db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(id,state,JSON.stringify(params),new Date(Date.now()-age).toISOString());
    const event={kind:'case.end',caseId:'inventory',helpers:[[row.key,row.signature]],project:'ios',proven:true,result:'passed'};
    db.prepare('INSERT INTO events VALUES (?,1,?)').run(id,JSON.stringify(event));
  };
  const result=options=>lookup(service,options).matches[0];
  add('r0','passed','a',31*86400000);
  assert.equal(result().unverified,true);
  add('r1','passed','a');
  add('r2','failed','b');
  assert.equal(result({caseId:'inventory',revision:'abc',app:'example.app'}).evidence[0].runId,'r1');
  assert.equal(result({caseId:'other'}),undefined);
  for(const options of [{app:'elsewhere'},{revision:'def'},{platform:'android'},{after:2}])assert.equal(result(options).unverified,true);
  service.team={scope:'b'};
  assert.equal(result().evidence[0].state,'recheck');
  service.team=undefined;
  assert.equal(result().unverified,true);
  service.team={scope:'a'};
  add('r3','failed','a');
  assert.equal(result().evidence[0].state,'recheck');
});
