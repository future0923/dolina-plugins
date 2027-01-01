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

test('stdio project inspection follows the configured workspace without a restart', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'testlab-workspaces-')));
  t.after(() => rm(base, {recursive:true, force:true}));
  const project = join(base, 'project');
  const marker = join(project, 'testlab.workspace.json');
  await mkdir(join(project, 'testlab'), {recursive:true});
  const service = await connect(project, join(base, 'data'),
    process.env.TESTLAB_STAGED_PLUGIN || join(root, 'packages/plugin'));
  try {
    const inspect = () => service.call('project_inspect', {draft:true});
    for (const path of ['packages/质量 验证/v2.1', 'suites/' + Date.now() + '/qa']) {
      const suite = join(project, path);
      await mkdir(suite, {recursive:true});
      await writeFile(marker, JSON.stringify({directory:path}));
      const result = await inspect();
      assert.equal(result.project, project);
      assert.equal(result.tests, suite);
      assert.ok(result.summary.tests.includes(path));
    }
    await writeFile(marker, JSON.stringify({directory:'../data'}));
    await assert.rejects(inspect, /INVALID_TEST_WORKSPACE/);
    await rm(marker);
    assert.equal((await inspect()).tests, join(project, 'testlab'));
  } finally {
    await service.close();
  }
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
  await symlink(join(root,'node_modules'),join(folder,'node_modules'),'junction');
  await writeFile(join(folder,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const plugin=process.env.TESTLAB_STAGED_PLUGIN ? resolve(process.env.TESTLAB_STAGED_PLUGIN) : join(root,'packages/plugin');
  await cp(join(plugin,'templates/project/kit'),join(folder,'kit'),{recursive:true});
  await mkdir(join(folder,'helpers'));
  await writeFile(join(folder,'helpers','count.ts'),'export const count = 2;');
  await writeFile(join(folder,'helpers','orders.ts'),"import {count} from './count'; export const seedOrders = () => count;");
  const write=(name,value)=>writeFile(join(folder,'order.spec.ts'),
    "import {test} from './kit/index';import {seedOrders} from './helpers/orders';test('"+name+"',async({lab})=>"+
    "lab.check({label:'order count',expected:2,actual:"+(value===2?'seedOrders()':value)+"}));");
  const client=await connect(folder,data,plugin),peer=await connect(other,data,plugin);
  t.after(()=>Promise.all([client.close(),peer.close()]));
  const run=async(requestId,environment='local')=>{
    const {runId}=await client.call('run_start',{projects:['api'],environment,requestId,requiredChecks:['order count']});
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
  // These history lookups need no mobile inventory. Compare against the
  // full preflight once below, after reopening the MCP connection.
  assert.deepEqual((await client.call('project_inspect',{draft:true})).preflight.recent,[]);
  const lookup={lessons:{query:'订单'}};
  assert.deepEqual((await client.call('project_inspect',{draft:true,...lookup})).preflight.recent,[]);
  const failedCase=(await client.call('run_report',{runId:failed.runId})).cases[0].caseId;
  assert.equal((await client.call('project_inspect',{draft:true,lessons:{caseId:failedCase}})).preflight.recent[0].failures,1);
  const diagnosis=await client.call('diagnosis_save',{runId:failed.runId,caseId:failedCase,category:'data',verified:['合成订单只有一条']});
  const defect={runId:failed.runId,caseId:failedCase,category:'test',issueKey:'list-page',verified:['读取了另一页的订单数']};
  await assert.rejects(client.call('diagnosis_save',{...defect,issueKey:'invalid key'}),/issueKey/);
  const code=await client.call('diagnosis_save',defect);
  const review=code.diagnosisReview;
  assert.deepEqual(review.items.map(i=>[i.id,i.caseId,i.category,i.action]),[
    [diagnosis.id,failedCase,'data','check_conditions'],[code.id,failedCase,'test','repair_offline']]);
  assert.match(review.next,/task_checkpoint/);
  assert.match(review.next,/离线/);
  assert.match(review.next,/不重放/);
  for(const brief of [true,false]){
    const report=await client.call('run_report',{runId:failed.runId,brief});
    assert.deepEqual(report.diagnosisReview,review);
    if(brief)assert.doesNotMatch(JSON.stringify(report),/合成订单只有一条|读取了另一页/);
    else assert.equal(report.diagnoses[1].issueKey,'list-page');
  }
  const base={failedRunId:failed.runId,category:'data',helper:'helpers/orders.ts#seedOrders',problem:'缺少合成订单',solution:'先准备两条合成记录'};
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
  const saved=await save(fixed.runId);
  assert.ok(saved.saved);
  assert.equal(saved.verificationRunId,fixed.runId,JSON.stringify(saved));
  assert.deepEqual(saved.diagnosisIds,[diagnosis.id,code.id]);
  await assert.rejects(peer.call('project_lesson_save',input),/RUN_NOT_FOUND/);
  assert.deepEqual((await peer.call('project_inspect',{draft:true})).preflight.lessons,[]);
  const reopened=await connect(folder,data,plugin);
  try {
    const initial=(await reopened.call('project_inspect',{draft:true})).preflight;
    assert.deepEqual(initial.lessons,[]);
    assert.deepEqual(initial.recent,[]);
    const {lessons}=(await reopened.call('project_inspect',lookup)).preflight;
    assert.equal(lessons.length,1);
    assert.equal(lessons[0].solution,base.solution);
    assert.equal(lessons[0].category,'data');
    // Compare both entry points once. Repeating full mobile inventory for
    // every lesson filter made this API-only test depend on attached devices.
    const filter=async lessons=>(await reopened.call('project_inspect',{draft:true,lessons})).preflight.lessons;
    assert.deepEqual(await filter(lookup.lessons),lessons);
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
    assert.equal((await filter({query:'订单',platform:'api',category:'data'}))[0].recheck,false);
    await assert.rejects(client.call('project_lesson_save',{...input,category:'invalid'}),/分类/);
    assert.equal(lessons[0].recheck,false);
    // A fresh receipt must identify the method in the claimed case.
    // Importing the module or succeeding via another branch is insufficient.
    for(const request of ['repeat1','repeat2']){
      const next=await run(request);
      assert.equal(next.state,'passed');
      const [practice]=await filter({caseId:failedCase});
      assert.equal(practice.helper,base.helper);
      assert.equal(practice.verificationRunId,next.runId);
      const report=await client.call('run_report',{runId:next.runId});
      assert.equal(report.acceptance.fullRegression,true);
      assert.ok(report.cases[0].attempts[0].steps.every(s=>!s.title.startsWith('人工操作 · ')));
      const events=await client.call('run_status',{runId:next.runId,waitFor:'events'});
      assert.doesNotMatch(JSON.stringify(events),/assist\.receipt/);
    }
    await write('order','false ? seedOrders() : 2');
    assert.equal((await run('bypass')).state,'passed');
    const [bypassed]=await filter({caseId:failedCase});
    assert.equal(bypassed.reason,'helper_unverified');
    assert.equal(bypassed.helper,undefined);
    assert.equal(bypassed.solution,undefined);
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
    await writeFile(join(folder,'helpers','count.ts'),'export const count = 3;');
    assert.equal((await filter({query:'订单'}))[0].reason,'helper_changed');
    const broken=await run('wrong-total');
    assert.equal(broken.state,'failed');
    const report=await client.call('run_report',{runId:broken.runId});
    assert.equal(report.run.outcome,'assertion_failed');
    assert.equal(report.cases[0].attempts[0].checks[0].actual,3);
    assert.equal(report.cases[0].attempts[0].checks[0].expected,2);
  } finally {await reopened.close();}
});

async function manualRun(t, spec, options={}, desktop=false, versions={}) {
  const dir=await mkdtemp(join(tmpdir(),'testlab-manual-'));
  const data=await mkdtemp(join(tmpdir(),'testlab-manual-data-'));
  t.after(()=>Promise.all([dir,data].map(path=>rm(path,{recursive:true,force:true}))));
  await symlink(join(root,'node_modules'), join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'), "export default { projects: [{name:'api'}], timeout:15000 }");
  const plugin=versions.service??(process.env.TESTLAB_STAGED_PLUGIN ? resolve(process.env.TESTLAB_STAGED_PLUGIN) : join(root,'packages/plugin'));
  await cp(join(versions.kit??plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await writeFile(join(dir,'manual.spec.ts'), spec);
  if(versions.rows){
    await mkdir(join(dir,'fixtures'));
    await writeFile(join(dir,'fixtures/records.json'),JSON.stringify(versions.rows));
  }
  if(desktop)await writeFile(join(dir,'testlab.flows.json'),JSON.stringify([{
    id:'desktop',title:'Desktop',grep:'@desktop$',projects:['api'],requiredChecks:['Ready']
  }]));
  const s=await connect(dir,data,plugin);
  t.after(()=>s.close());
  const meta=desktop?{'dolina/userGesture':true}:versions.noConversation?{}:{'dolina/sourceConversation':'47b02473-a417-43bb-9bd8-e50e505f8587'};
  if(desktop){
    const {catalog}=await s.call('workspace_snapshot',{section:'overview'});
    options={...options,catalogLaunch:true,catalogKey:catalog[0].catalogKey};
  }
  const call=async(name,args,context)=>{
    const result=await s.rpc('tools/call',{name,arguments:args,_meta:{...meta,'dolina/userInput':context}});
    assert.ok(!result.isError,JSON.stringify(result));
    return result;
  };
  const start=await call('run_start',{requestId:'manual',projects:['api'],environment:'fixture',...options});
  const {runId}=JSON.parse(start.content[0].text);
  const args={runId,waitFor:'completion',waitMs:4000};
  const request=async(firstWaitMs=args.waitMs)=>{
    // The poll budget is shorter than the test deadline. A busy worker can
    // still be loading the project when the first poll expires.
    let waitMs=firstWaitMs;
    while(!t.signal.aborted){
      const result=await call('run_status',{...args,waitMs},{probe:false});
      const question=result._meta?.['dolina/userInput'];
      if(question)return question;
      const status=JSON.parse(result.content[0].text);
      if(!['queued','building','running'].includes(status.state))return;
      assert.equal(status.runId,runId);
      waitMs=args.waitMs;
    }
    t.signal.throwIfAborted();
  };
  const signal=async(id,action)=>JSON.parse((await call('run_status',args,{probe:true,signal:{id,action}})).content[0].text);
  return {s,runId,dir,request,signal,meta,reconnect:()=>connect(dir,data,plugin)};
}

const assistedSpec=`
import {test} from './kit/index';
import {appendFileSync} from 'node:fs';
test('choose a source @desktop',async({lab})=>{
  await lab.ensure({label:'verify the original record',timeoutMs:8000,
    assist:{rule:'same object',observed:'two possible sources',options:['archive','live']},
    read:async(_,choice)=>{
      appendFileSync('reads',String(choice)+'\\n');
      return choice==='live'?'ready':'unknown';
    }});
  await lab.check({label:'Ready',expected:true,actual:true});
});`;

test('assistance wakes only the original conversation, rechecks the suggestion and never bypasses the assertion', {timeout:30000},async t=>{
  const {s,runId,dir,meta}=await manualRun(t,assistedSpec,{assistance:true});
  const call=(name,args,context=meta)=>s.rpc('tools/call',{name,arguments:{runId,...args},_meta:context});
  const status=async(context,waitMs)=>JSON.parse((await call('run_status',{waitFor:'completion',waitMs},context)).content[0].text);
  const result=await call('run_status',{waitFor:'completion'},{...meta,'dolina/completionWaitMs':5000});
  assert.equal(result._meta,undefined);
  const {assistance:item}=JSON.parse(result.content[0].text);
  assert.deepEqual(item.options,['archive','live']);
  assert.equal(item.rule,'same object');
  assert.equal(item.observed,'two possible sources');
  assert.deepEqual((await status(meta,0)).assistance,item);
  const foreign={'dolina/sourceConversation':'other'};
  assert.equal((await status(foreign,0)).assistance,undefined);
  const reply={request:item.request,option:1};
  const query={assistanceRequest:item.request};
  assert.equal(JSON.parse((await call('run_status',query)).content[0].text).assistanceReceipt.state,'pending');
  for(const context of [foreign,{}, {...meta,'dolina/managedRead':true}, {...meta,'dolina/userGesture':true}]){
    assert.equal((await call('run_status',query,context)).isError,true);
    assert.equal((await call('run_assist',reply,context)).isError,true);
  }
  for(const [args,context] of [[reply,foreign],[reply,{}],[{...reply,option:2},meta],[{...reply,request:'stale'},meta]]){
    assert.equal((await call('run_assist',args,context)).isError,true);
  }
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\n');
  assert.equal(JSON.parse((await call('run_assist',reply)).content[0].text).state,'delivered');
  assert.equal((await call('run_assist',reply)).isError,true);
  assert.equal((await status(meta,5000)).state,'passed');
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\nlive\n');
  const report=await s.call('run_report',{runId});
  assert.equal(report.verification[0].checks,1);
  assert.doesNotMatch(JSON.stringify(report),/two possible sources/);
  const receipt=JSON.parse((await call('run_status',query)).content[0].text).assistanceReceipt;
  assert.equal(receipt.state,'verified');
  assert.equal(receipt.option,1);
  assert.equal(receipt.caseId,item.caseId);
  assert.equal(receipt.attempt,item.attempt);
});

test('assistance reconnect before dispatch and after a lost reply does not repeat a read or credit a failed assertion',{timeout:30000},async t=>{
  const {s,runId,dir,meta,reconnect}=await manualRun(t,assistedSpec.replace('actual:true','actual:false'),{assistance:true});
  const status=async(client,args)=>{
    const result=await client.rpc('tools/call',{name:'run_status',arguments:{runId,...args},_meta:meta});
    assert.ok(!result.isError,JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const resume=async client=>{
    const reply=await client.rpc('tools/call',{name:'run_list',arguments:{resume:true},_meta:meta});
    assert.ok(!reply.isError,JSON.stringify(reply));
    const {runs}=JSON.parse(reply.content[0].text);
    assert.equal(runs.length,1);
    assert.equal(runs[0].runId,runId);
    return runs[0];
  };
  const {assistance}=await status(s,{waitFor:'completion',waitMs:5000});
  const request=assistance.request;
  await s.close();
  const next=await reconnect();
  t.after(()=>next.close());
  assert.equal((await resume(next)).nextForResult.name,'run_status');
  assert.deepEqual((await status(next,{waitFor:'completion',waitMs:0})).assistance,assistance);
  // Simulate losing the RPC result. The second relay has only the request ID.
  await next.rpc('tools/call',{name:'run_assist',arguments:{runId,request,option:1},_meta:meta});
  await next.close();
  const last=await reconnect();
  t.after(()=>last.close());
  const query={assistanceRequest:request};
  const state=(await status(last,query)).assistanceReceipt.state;
  assert.ok(['delivered','verifying','verified'].includes(state),state);
  assert.equal((await status(last,{waitFor:'completion'})).state,'failed');
  assert.equal((await status(last,query)).assistanceReceipt.state,'verified');
  await last.close();
  const reopened=await reconnect();
  t.after(()=>reopened.close());
  const facts=await resume(reopened);
  assert.equal(facts.state,'failed');
  assert.equal(facts.fullRegression,false);
  assert.equal(facts.outcome,'assertion_failed');
  assert.deepEqual(await resume(reopened),facts);
  const report=await reopened.call('run_report',{runId});
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\nlive\n');
  const events=await reopened.call('run_status',{runId,waitFor:'events'});
  assert.ok(!JSON.stringify(events).includes(request));
  assert.doesNotMatch(JSON.stringify(events),/two possible sources/);
});

test('assistance declines, invalid evidence, local outcomes, no session and timeout never manufacture readiness', {timeout:30000},async t=>{
  for(const mode of ['wrong','decline','timeout','disabled','desktop','ready','cancel']){
    const spec=mode==='timeout'?assistedSpec.replace('8000','500'):mode==='ready'?assistedSpec.replace("choice==='live'","true"):assistedSpec;
    const {s,runId,dir,meta}=await manualRun(t,spec,{assistance:mode!=='disabled'},mode==='desktop');
    const call=async(name,args)=>s.rpc('tools/call',{name,arguments:{runId,...args},_meta:meta});
    const status=async()=>JSON.parse((await call('run_status',{waitFor:'completion',waitMs:5000})).content[0].text);
    const first=await status();
    if(['wrong','decline','timeout','cancel'].includes(mode)){
      const reply={request:first.assistance.request,option:mode==='decline'?-1:0};
      if(mode==='cancel')await s.call('run_cancel',{runId});
      if(mode==='wrong'||mode==='decline')assert.ok(!(await call('run_assist',reply)).isError);
      assert.equal((await s.call('run_status',{runId,waitFor:'completion',waitMs:5000})).state,mode==='cancel'?'cancelled':'failed',mode);
      assert.equal((await call('run_assist',reply)).isError,true);
      const receipt=JSON.parse((await call('run_status',{assistanceRequest:reply.request})).content[0].text).assistanceReceipt;
      assert.equal(receipt.state,({wrong:'blocked',decline:'declined',cancel:'closed',timeout:'expired'})[mode],mode);
    }else{
      assert.equal(first.assistance,undefined);
      assert.equal(first.state,mode==='ready'?'passed':'failed',mode);
    }
    assert.equal(await readFile(join(dir,'reads'),'utf8'),mode==='wrong'?'undefined\narchive\n':'undefined\n',mode);
    if(!['ready','cancel'].includes(mode))assert.equal((await s.call('run_report',{runId})).run.outcome,'blocked',mode);
  }
});

test('assistance falls back locally on hosts without conversation metadata', {timeout:20000},async t=>{
  const {s,runId,dir}=await manualRun(t,assistedSpec,{assistance:true},false,{noConversation:true});
  const status=await s.call('run_status',{runId,waitFor:'completion',waitMs:8000});
  assert.equal(status.state,'failed');
  assert.equal(status.assistance,undefined);
  const report=await s.call('run_report',{runId});
  assert.equal(report.run.outcome,'blocked');
  assert.equal(report.cases[0].attempts[0].observations.find(o=>o.value==='blocked').reason,'unavailable');
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\n');
});

// A release immediately before receipt support. Use real immutable copies,
// since development builds deliberately share a manifest version.
if(process.env.TESTLAB_PRE_RECEIPT_PLUGIN)
test('assistance handles both old service and old kit combinations without inferring delivery', {timeout:30000},async t=>{
  const previous=resolve(process.env.TESTLAB_PRE_RECEIPT_PLUGIN);
  for(const versions of [{kit:previous},{service:previous}]){
    const {s,runId,meta}=await manualRun(t,assistedSpec,{assistance:true},false,versions);
    const call=(name,args)=>s.rpc('tools/call',{name,arguments:{runId,...args},_meta:meta});
    const {tools}=await s.rpc('tools/list',{});
    const schema=tools.find(tool=>tool.name==='run_status').inputSchema.properties;
    assert.equal(!!schema.assistanceRequest,!versions.service);
    const wait=async()=>JSON.parse((await call('run_status',{waitFor:'completion',waitMs:5000})).content[0].text);
    const {assistance:{request}}=await wait();
    assert.equal(JSON.parse((await call('run_assist',{request,option:1})).content[0].text).state,'delivered');
    assert.equal((await wait()).state,'passed');
    if(schema.assistanceRequest){
      const result=await call('run_status',{assistanceRequest:request});
      assert.equal(JSON.parse(result.content[0].text).assistanceReceipt.state,'unconfirmed');
    }
    assert.equal((await s.call('run_report',{runId})).verification[0].checks,1);
  }
});

test('desktop catalog waits for an on-device check without an interactive conversation', {timeout:30000}, async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('Desktop @desktop',async({lab})=>{
  let checked=0;
  await lab.step('Launch',async()=>{});
  await lab.sensitive(()=>lab.waitForUser('请在设备上登录测试账号，验证后自动继续',
    async()=>++checked>2,{timeoutMs:6000,intervalMs:200}));
  await lab.check({label:'Ready',expected:true,actual:checked>2});
});
`,{},true);
  const end=await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  assert.equal(end.state,'passed',JSON.stringify(report.errors));
  const [item]=report.cases;
  assert.equal(item.stepPlan[0].state,'passed');
  const step=item.attempts[0].steps.find(s=>s.title.startsWith('人工操作 · '));
  assert.ok(step.atMs>0 && step.durationMs>=350);
  assert.equal(step.artifacts?.length??0,0);
});

test('nested waits use the same observed failure on the card and retain the original report', {timeout:30000},async t=>{
  const error='WAIT_TIMEOUT · 读取设备页面超时 · 第 9 次观察耗时 109 ms 未完成 · 已完成 8 次观察，命中 0 次，上次条件未满足 · 末段连续 8 帧原生画面一致，核对 viewport';
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('flow',async({lab})=>{
  await lab.step('outer',()=>lab.step('inner',async()=>{throw Error(${JSON.stringify(error)});}));
});
`);
  assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,'failed');
  const card=await s.rpc('tools/call',{name:'run_report',arguments:{runId,card:true},_meta:{'dolina/managedRead':true}});
  const steps=report=>report.cases[0].attempts[0].steps.filter(s=>['outer','inner'].includes(s.title));
  const [outer,inner]=steps(JSON.parse(card.content[0].text));
  assert.match(inner.error,/已读取页面 8 次，均未满足条件/);
  assert.equal(outer.error,inner.error+'本步骤耗时已包含子步骤的等待时间。');
  for(const step of steps(await s.call('run_report',{runId})))assert.ok(step.error.includes(error));
});

test('Playwright dynamic flows expose planned checks before setup and attach nested evidence to their exact step', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('flow',async({lab})=>{
  for(const label of ['One','Two'])await lab.step('Action '+label,async()=>{
    await lab.check({label,actual:label==='One',expected:true});
  });
});
`,{requiredChecks:['One','Two','Three']});
  assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,'failed');
  const {events}=await s.call('run_status',{runId,afterSeq:0});
  assert.equal(events[0].kind,'run.stepPlans');
  const brief=await s.call('run_report',{runId,brief:true});
  assert.deepEqual(brief.checkProgress.byProject.api,
    {required:3,matched:1,mismatched:1,incomplete:0,unobserved:1});
  assert.deepEqual(brief.acceptance.missingChecks,['One','Two','Three']);
  assert.equal(brief.acceptance.fullRegression,false);
  const card=await s.rpc('tools/call',{name:'run_report',arguments:{runId,card:true},_meta:{'dolina/managedRead':true}});
  for(const view of [await s.call('run_report',{runId}),JSON.parse(card.content[0].text)]){
    const [item]=view.cases;
    assert.equal(item.stepPlanKind,'checks');
    assert.deepEqual(item.stepPlan.map(c=>c.state),['passed','failed','pending']);
    assert.ok(item.attempts[0].atMs>0);
    for(const cell of item.stepPlan.slice(0,2)){
      const source=item.attempts[0].steps.find(s=>s.stepId===cell.stepId);
      assert.equal(source.title,cell.title);
      assert.ok(source.atMs>0);
    }
  }
});

test('Playwright projects saved business steps before execution and keeps dynamic flows indeterminate', {timeout:30000}, async t=>{
  const {s,runId}=await manualRun(t, `
import {test,planSteps} from './kit/index';
const steps=['Open','Login','Save'];
test('declared',planSteps(...steps),async ({lab})=>{
  await lab.step(steps[0],async()=>{
    for(let i=0;i<3;i++)await lab.check({label:'value '+i,actual:i,expected:i});
  });
  await lab.step(steps[2],async()=>lab.check({label:'Saved',actual:false,expected:true}));
});
test('fixed',async ({lab})=>{
  await lab.step('Visit',async()=>{});
  await lab.step('Verify',async()=>lab.check({label:'Ready',actual:true,expected:true}));
});
test('dynamic',async ({lab})=>{
  for(let i=0;i<3;i++)await lab.step('Entry '+i,async()=>{});
});
`);
  assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,'failed');
  const {events}=await s.call('run_status',{runId,afterSeq:0});
  const start=events.find(e=>e.kind==='case.begin'&&e.title==='declared');
  assert.deepEqual(start?.plannedStepTitles,['Open','Login','Save']);
  const {cases}=await s.call('run_report',{runId});
  const declared=cases.find(c=>c.title==='declared');
  assert.deepEqual(declared.stepPlan.map(s=>s.state),['passed','pending','failed']);
  for(const step of declared.stepPlan.filter(s=>s.stepId)){
    assert.equal(declared.attempts[0].steps.find(s=>s.stepId===step.stepId).title,step.title);
  }
  const fixed=cases.find(c=>c.title==='fixed');
  assert.deepEqual(fixed.stepPlan?.map(s=>[s.title,s.state]),[['Visit','passed'],['Verify','passed']]);
  assert.equal(cases.find(c=>c.title==='dynamic').plannedSteps,undefined);
});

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
  const first=await request(1);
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

test('known prerequisites use project intent, wait for a fresh state and never replay a lost receipt', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('two goals and an API',async ({lab})=>{
  let identity='guest',reads=0,logins=0,writes=0,records=0;
  const session=(expected:string)=>({
    label:'session',
    read:async()=>++reads===1?'pending':identity===expected?'ready':'missing',
    recover:async()=>{logins++;identity='member';},
    intervalMs:5
  });
  await lab.step('guest branch',async()=>{
    await lab.ensure(session('guest'));
    await lab.check({label:'guest',actual:logins,expected:0});
  });
  await lab.step('requires membership',async()=>{
    await lab.ensure(session('member'));
    await lab.ensure(session('member'));
    await lab.check({label:'member',actual:logins,expected:1});
  });
  await lab.withRestore({label:'dataset',capture:async()=>records,
    restore:async n=>{records=n;throw Object.assign(Error('lost'),{code:'ETIMEDOUT'});},
    verify:async n=>records===n},async()=>{
      await lab.ensure({label:'seed data',read:async()=>records===1?'ready':'missing',
        recover:async()=>{writes++;records++;return 'unconfirmed';}});
      await lab.check({label:'created',actual:[writes,records],expected:[1,1]});
  });
  await lab.check({label:'clean',actual:records,expected:0});
});
`,{purpose:'regression',requiredChecks:['guest','member','created','clean']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.equal(report.acceptance.fullRegression,true);
  assert.equal(attempt.checks.length,4);
  const facts=attempt.observations.filter(o=>o.kind==='prerequisite');
  assert.deepEqual(facts.map(o=>o.value),['pending','ready','missing','dispatch','ready','ready','missing','dispatch','unconfirmed','ready']);
  assert.equal(new Set(facts.map(o=>o.id)).size,4);
  assert.ok(attempt.steps.some(step=>step.title==='requires membership'&&step.evidence?.some(e=>e.data.value==='dispatch')));
  assert.ok(attempt.observations.some(o=>o.kind==='incident'&&o.phase==='restore'&&o.value==='timeout'));
  assert.equal(attempt.observations.at(-1).value,'verified');
});

test('API prerequisite reconciles a dropped response against a local server before cleanup', {timeout:30000},async t=>{
  const {createServer}=await import('node:http');
  const calls=[];
  let present=false;
  const http=createServer((req,res)=>{
    calls.push(req.method);
    if(req.method==='POST'){
      present=true;
      return res.destroy();
    }
    if(req.method==='DELETE')present=false;
    res.end(JSON.stringify({present}));
  });
  http.listen(0,'127.0.0.1');
  await once(http,'listening');
  t.after(()=>http.close());
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
const url='http://127.0.0.1:${http.address().port}/fixture';
async function present(signal?:AbortSignal){
  const response=await fetch(url,{signal});
  if(!response.ok)throw Error('read failed');
  return (await response.json()).present;
}
async function create(signal:AbortSignal){
  try {await fetch(url,{method:'POST',signal});}
  catch(error){
    if(error.cause?.code==='UND_ERR_SOCKET'||error.cause?.code==='ECONNRESET')return 'unconfirmed';
    throw error;
  }
}
test('setup and verify',async ({lab})=>{
  await lab.withRestore({label:'fixture',capture:()=>present(),
    verify:async before=>await present()===before,
    owns:async before=>!before&&await present(),
    restore:async()=>{await fetch(url,{method:'DELETE'});}},async()=>{
      await lab.ensure({label:'record',read:async signal=>await present(signal)?'ready':'missing',recover:create});
      await lab.check({label:'stored',actual:await present(),expected:true});
  });
});
`,{purpose:'regression',requiredChecks:['stored']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual(attempt.observations.filter(o=>o.kind==='prerequisite').map(o=>o.value),
    ['missing','dispatch','unconfirmed','ready']);
  assert.deepEqual(calls,['GET','GET','POST','GET','GET','GET','GET','DELETE','GET']);
  assert.equal(present,false);
});

test('unknown and failed prerequisites stop dependent work and cannot certify a swallowed failure', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('blocked',async ({lab})=>{
  let actions=0;
  for(const state of ['unknown','pending','missing','broken','stale']){
    try {
      await lab.ensure({label:state,timeoutMs:state==='pending'?100:2000,intervalMs:10,
        read:async()=>{
          if(state==='broken')throw Object.assign(Error('DO-NOT-LOG'),{code:'PRIVATE-CODE'});
          return state==='stale'?'missing':state;
        },
        recover:state==='missing'?undefined:async()=>{actions++;return 'unconfirmed';}});
    } catch {continue;}
    throw Error('must not reach dependent action');
  }
  await lab.check({label:'one dispatch',actual:actions,expected:1});
});
`,{purpose:'regression',requiredChecks:['one dispatch']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.deepEqual(attempt.observations.filter(o=>o.value==='blocked').map(o=>o.reason),
    ['unknown','timeout','missing','unknown','not-restored']);
  assert.doesNotMatch(JSON.stringify(report),/DO-NOT-LOG|PRIVATE-CODE/);
  assert.equal(report.acceptance.allVerified,false);
  assert.equal(report.run.state,'failed');
  assert.equal(report.run.outcome,'blocked');
  assert.equal((await s.call('run_report',{runId,brief:true})).exceptions[0].firstIncident.reason,'unknown');
});

test('a product rule is not recoverable setup, even if the same symptom can be repaired', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
for(const label of ['session expired early','dataset disappeared'])test(label,async ({lab})=>{
  let present=true;
  await lab.ensure({label:'initial state',read:async()=>present?'ready':'missing',
    recover:async()=>{throw Error('unexpected preparation');}});
  present=false;
  await lab.check({label:'must persist',actual:present,expected:true});
});
`,{purpose:'regression',requiredChecks:['must persist']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  assert.equal(report.summary.failed,2);
  assert.equal(report.run.outcome,'assertion_failed');
  for(const c of report.cases) {
    const a=c.attempts[0];
    assert.deepEqual(a.observations.map(o=>o.value),['ready']);
    assert.equal(a.checks[0].actual,false);
    assert.equal(a.checks[0].expected,true);
  }
});

test('business failure and uncertain restoration retain separate evidence', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('both fail',async ({lab})=>{
  await lab.withRestore({label:'records',capture:async()=>1,restore:async()=>{},verify:async()=>false},async()=>{
    await lab.check({label:'required record',expected:1,actual:0});
  });
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.checks[0].actual,0);
  assert.equal(attempt.checks[0].expected,1);
  assert.deepEqual(attempt.observations.filter(o=>o.kind==='incident').map(o=>o.phase),['work','verify-restore']);
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(report.acceptance.unresolved[0].label,'records');
  assert.equal(report.acceptance.allVerified,false);
});

test('check groups preserve independent evidence, suppress dependent reads and restore after a failure', {timeout:30000},async t=>{
  const {s,runId,dir}=await manualRun(t,`
import {test} from './kit/index';
import {appendFileSync} from 'node:fs';
async function inspectItem(name:string,actual:number){appendFileSync('calls',name);return actual}
test('fork and join',async({lab})=>{
  let value=0;
  await lab.withRestore({label:'object',capture:async()=>value,verify:async n=>value===n,
    restore:async n=>{value=n;appendFileSync('calls','!')}},async()=>{
    value=1;
    await lab.checkGroup([
      {label:'A',dependsOn:[],expected:1,read:()=>inspectItem('A',2)},
      {label:'C',dependsOn:['A'],expected:1,read:()=>inspectItem('C',1)},
      {label:'B',dependsOn:[],requires:async()=>value===1,expected:1,read:()=>inspectItem('B',1)},
      {label:'D',dependsOn:[],expected:1,read:()=>inspectItem('D',1)},
      {label:'E',dependsOn:['B','D'],expected:1,read:()=>inspectItem('E',1)},
      {label:'F',dependsOn:['B','C'],expected:1,read:()=>inspectItem('F',1)},
    ]);
  });
});
`,{purpose:'regression',requiredChecks:['A','B','C','D','E','F']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const a=report.cases[0].attempts[0];
  assert.equal(a.status,'failed');
  assert.deepEqual(a.checks.map(c=>c.label),['A','B','D','E'],a.error);
  assert.equal(a.checks[0].actual,2);
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(report.acceptance.fullRegression,false);
  assert.deepEqual(report.acceptance.unresolved,[]);
  assert.equal(await readFile(join(dir,'calls'),'utf8'),'ABDE!');
  const rows=report.verification[0].checkResults;
  assert.deepEqual(rows.map(c=>c.value),['failed','blocked','passed','passed','passed','blocked']);
  assert.deepEqual(rows[1].blockedBy,['A']);
  assert.deepEqual(rows[5].blockedBy,['C']);
  assert.deepEqual((await s.call('run_report',{runId,brief:true})).exceptions[0].checkResults,rows);
});

test('check groups validate dependencies before reading, recheck changing state and fail closed on unknown errors', {timeout:30000},async t=>{
  const {s,runId,dir}=await manualRun(t,`
import {test} from './kit/index';
import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
const item=(label:string,dependsOn:string[])=>({label,dependsOn,expected:true,
  read:async()=>{appendFileSync('calls',label);return true;}});
test('invalid',async({lab})=>{
  for(const plan of [[item('A',[]),item('A',[])],[item('A',['B'])],
    [item('X',[]),item('A',['B']),item('B',['A'])],[item('A',undefined)]]){
    await assert.rejects(lab.checkGroup(plan),/检查依赖/);
  }
  await lab.check({label:'ok',actual:1,expected:1});
});
test('state',async({lab})=>{
  let current=true;
  try {
    await lab.checkGroup([
      {...item('G',['H']),requires:async()=>current},
      {...item('H',[]),read:async()=>{current=false;return true;}},
      {...item('I',[]),when:async()=>false},
      item('J',[]),
    ]);
  } catch {}
});
test('unsafe',async({lab})=>{
  await lab.checkGroup([{...item('K',[]),read:async()=>{throw Error('unexpected driver failure');}},item('L',[])]);
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  assert.equal(await readFile(join(dir,'calls'),'utf8'),'J');
  assert.deepEqual(report.verification.map(v=>v.status),['assertion_recorded','unsuccessful','unsuccessful']);
  assert.deepEqual(report.verification[1].checkResults.map(r=>r.value),['blocked','passed','not_applicable','passed']);
  assert.equal(report.cases[1].result,'failed');
  assert.deepEqual(report.verification[2].checkResults.map(r=>r.value),['error','not_run']);
  assert.match(report.cases[2].attempts[0].error,/unexpected driver failure/);
  assert.equal(report.acceptance.allVerified,false);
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

test('WebView diagnostics respect lab.sensitive and retain only the public sample', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,screenFixture+`
test('sample',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fake';
  const create=sdk.createAgentDeviceClient;
  let reads=0;
  sdk.createAgentDeviceClient=()=>{
    const client=create();
    client.capture.snapshot=async()=>{
      reads++;
      return {appId:'fixture',viewport:{width:1,height:1},
        nodes:[{index:1,type:'android.webkit.WebView',rect:{x:0,y:0,width:1,height:1}}]};
    };
    return client;
  };
  const device=await openDevice({sdk,platform:'android',app:'fixture',serial:'fake'});
  const sample=()=>device.sampleWebView({samePage:()=>true});
  try {
    const hidden=await lab.sensitive(sample);
    if(hidden.status!=='unavailable'||reads||shots)throw Error('sensitive capture');
    const visible=await sample();
    // The fixture uses a valid grayscale PNG outside the sample decoder's RGB formats.
    if(visible.status!=='unknown'||shots!==1)throw Error('unexpected sample');
  } finally {await device.close();}
});
`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  const samples=attempt.observations.filter(o=>o.kind==='webViewSample');
  assert.deepEqual(samples.map(o=>[o.status,o.samples,o.whiteSamples,o.spanMs]),[['unknown',0,0,0]]);
});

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

test('report warns about implicit cold starts even on passing runs without counting foreground or sensitive steps',async t=>{
  const {s,runId}=await manualRun(t,`
import {test,openDevice} from './kit/index';
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{},close:async()=>{}},sessions:{close:async()=>{}}
})};
test('restart',async({lab})=>{
  process.env.TESTLAB_IOS_UDID='fake';
  const d=await openDevice({sdk,platform:'ios',app:'demo',serial:'fake',screenshots:false});
  try{
    await d.launch();
    await lab.step('reload',async()=>{await d.terminate();await d.launch()});
    await lab.step('hidden',()=>lab.sensitive(async()=>{await d.terminate();await d.launch()}));
    await lab.check({label:'done',actual:true,expected:true});
  } finally{await d.close()}
});`);
  await s.call('run_status',{runId,waitFor:'completion'});
  for(const brief of [true,false]){
    const report=await s.call('run_report',{runId,brief});
    assert.equal(report.run.state,'passed');
    assert.equal(report.restartReview?.items[0].count,1);
    assert.match(report.restartReview.next,/正常返回/);
  }
});

test('report treats an offline Android device as the first environment incident and adds network guidance',async t=>{
  const {s,runId}=await manualRun(t,`
import {test,openDevice} from './kit/index';
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{},close:async()=>{}},sessions:{close:async()=>{}}
})};
const androidState={androidForeground:async()=>true,androidBringToFront:async()=>true,androidNetwork:async()=>'offline'};
test('offline',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fake';
  const d=await openDevice({sdk,androidState,platform:'android',app:'demo.app',serial:'fake',screenshots:false});
  try{
    await lab.check({label:'已登录',actual:false,expected:true});
  } finally{await d.close()}
});`);
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId,brief:true});
  assert.equal(report.run.state,'failed');
  assert.deepEqual(report.networkReview?.items[0].phases,['open','close']);
  assert.match(report.networkReview.next,/环境受阻/);
  assert.equal(report.exceptions?.[0]?.firstIncident?.reason,'offline');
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
  const review=await client.rpc('tools/call',{name:'run_report',arguments:{runId:draft.runId,brief:true},
    _meta:{'dolina/sourceConversation':'85bd78b1-f3f6-48a0-9e12-987481489d93'}});
  const selection=JSON.parse(review.content[0].text).selection;
  assert.equal(selection.catalogId,entry.id);
  assert.equal(selection.partial,false);
  assert.equal(selection.catalogKey,undefined);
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
  const partial=JSON.parse((await run('run_report',{runId:single.run.runId})).content[0].text);
  assert.equal(partial.selection.partial,true);
  assert.equal(partial.selection.catalogId,undefined);
  const all=await finish((await start({...input,requestId:'all',select:{},purpose:'regression'})).runId);
  assert.equal(all.cases.length,2);
  assert.ok(all.cases.every(c=>!c.title.includes('tl-step')));
});

test('writing preflight reviews the saved suite without running it or losing helper results',async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-writing-')));
  const project=join(dir,'suite'), file=join(project,'selection.spec.ts');
  let s;
  t.after(async()=>{await s?.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(project);
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const common="throw Error('do not import')\nexport function select(rows){return rows.find(r=>r.name===target)}\n";
  await writeFile(file,common);
  s=await connect(project,join(dir,'store'),plugin);
  const inspect=async()=> (await s.call('project_inspect',{draft:true,lessons:{query:'select'}})).preflight;
  const first=await inspect();
  assert.equal(first.reuse.matches.length,1);
  assert.deepEqual(first.reuse.review.items,[]);
  await writeFile(file,common+"lab.precondition({actual:before.length, expected:0})\n");
  assert.deepEqual((await inspect()).reuse.review.items,[{file:'selection.spec.ts',line:3,kind:'empty-list'}]);
  await writeFile(file,common+"lab.check({actual:after.length, expected:0})\n");
  assert.deepEqual((await inspect()).reuse.review.items,[]);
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

test('MCP reuses recovery helpers without crediting branches that never ran or failed verification', {timeout:40000},async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-reuse-recovery-')));
  const project=join(dir,'suite'),data=join(dir,'data');
  let s;
  t.after(async()=>{await s?.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(join(project,'helpers'),{recursive:true});
  await cp(join(plugin,'templates/project/kit'),join(project,'kit'),{recursive:true});
  await symlink(join(root,'node_modules'),join(project,'node_modules'),'junction');
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const shared=join(project,'helpers/session.ts');
  await writeFile(shared,`
export async function readState(target){return target.ready?'ready':'missing'}
export async function restoreState(target){target.ready=!target.stale}
export async function readTotal(){return 1}
export async function readOther(){return true}
export async function readDependent(){return true}
export async function verifyTarget(lab){
  await lab.checkGroup([
    {label:'核对分项合计',dependsOn:[],expected:2,read:readTotal},
    {label:'核对其他属性',dependsOn:[],expected:true,read:readOther},
    {label:'核对占比',dependsOn:['核对分项合计'],expected:true,read:readDependent}
  ])
}
export async function prepare(lab,target){
  await lab.ensure({label:'恢复项目上下文',read:()=>readState(target),recover:()=>restoreState(target)})
}`);
  await writeFile(join(project,'targets.spec.ts'),`
import {test} from './kit/index';
import {prepare as ensureTarget,verifyTarget,restoreState} from './helpers/session';
test('ambiguous',async({lab})=>{
  const target={ready:false};
  await ensureTarget(lab,target);
  await restoreState(target);
  await lab.check({label:'unrelated',actual:false,expected:true});
});
test('uncertain',async({lab})=>{
  const target={ready:false};
  await lab.ensure({label:'context',read:async()=>target.ready?'ready':'missing',recover:async()=>{
    await restoreState(target);
    return 'unconfirmed';
  }});
  await lab.check({label:'unrelated',actual:false,expected:true});
});
test('grouped',async({lab})=>verifyTarget(lab));
test('already ready',async({lab})=>{
  const target={ready:true};
  await ensureTarget(lab,target);
  await lab.check({label:'ready',actual:target.ready,expected:true});
});
test('missing',async({lab})=>{
  const target={ready:false};
  await ensureTarget(lab,target);
  await lab.check({label:'ready',actual:target.ready,expected:true});
});
test('later assertion',async({lab})=>{
  await ensureTarget(lab,{ready:false});
  await lab.check({label:'unrelated',actual:false,expected:true});
});
test('stale',async({lab})=>{
  try {await ensureTarget(lab,{ready:false,stale:true});} catch {}
  await lab.check({label:'other',actual:1,expected:1});
});`);
  s=await connect(project,data,plugin);
  const lookup=async reuse=>(await s.call('project_inspect',{draft:true,reuse})).preflight.reuse.matches;
  const detail=async name=>(await lookup({helper:'helpers/session.ts#'+name}))[0];
  const run=async(grep,state)=>{
    const {runId}=await s.call('run_start',{requestId:grep,projects:['api'],environment:'fixture',purpose:'debug',select:{grep}});
    assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,state);
    return runId;
  };
  const [method]=await lookup({query:'恢复项目上下文'});
  assert.equal(method?.helper,'helpers/session.ts#prepare');
  assert.deepEqual(new Set(method.calls),new Set(['helpers/session.ts#readState','helpers/session.ts#restoreState']));
  assert.equal((await detail('restoreState')).affectedCount,6);
  await run('already','passed');
  assert.equal((await detail('readState')).evidence[0]?.state,'debug_passed');
  assert.equal((await detail('restoreState')).unverified,true);
  const verified=await run('missing','passed');
  await s.close();
  s=await connect(project,data,plugin);
  assert.equal((await detail('restoreState')).evidence[0]?.runId,verified);
  assert.equal((await detail('restoreState')).evidence[0]?.state,'debug_passed');
  const partial=await run('later assertion','failed');
  await s.close();
  s=await connect(project,data,plugin);
  const partialProof=(await detail('restoreState')).evidence[0];
  assert.equal(partialProof.runId,partial);
  assert.equal(partialProof.state,'recheck');
  assert.equal(partialProof.local?.kind,'prerequisite');
  assert.equal((await detail('prepare')).evidence[0]?.local,undefined);
  assert.equal((await detail('readState')).evidence[0]?.local,undefined);
  const preflight=(await s.call('project_inspect',{draft:true,lessons:{query:'restoreState'}})).preflight;
  assert.equal(preflight.stepEvidence[0].helper,'helpers/session.ts#restoreState');
  assert.deepEqual(preflight.lessons,[]);
  assert.ok(!JSON.stringify(preflight.stepEvidence).includes('unrelated'));
  for(const name of ['ambiguous','uncertain']){
    const id=await run(name,'failed');
    const [proof]=(await detail('restoreState')).evidence;
    assert.equal(proof.runId,id);
    assert.equal(proof.local,undefined);
  }
  await run('stale','failed');
  assert.equal((await detail('restoreState')).evidence[0]?.local,undefined);
  assert.equal((await detail('restoreState')).evidence[0]?.state,'recheck');
  const [group]=await lookup({query:'核对分项合计'});
  assert.equal(group?.helper,'helpers/session.ts#verifyTarget');
  assert.deepEqual(new Set(group.calls),new Set(['readTotal','readOther','readDependent'].map(n=>'helpers/session.ts#'+n)));
  assert.equal((await detail('readDependent')).affectedCount,1);
  const grouped=await run('grouped','failed');
  const report=await s.call('run_report',{runId:grouped});
  assert.deepEqual(report.verification[0].checkResults.map(r=>r.value),['failed','passed','blocked']);
  assert.equal((await detail('readOther')).evidence[0]?.state,'recheck');
  assert.equal((await detail('readOther')).evidence[0]?.local?.kind,'groupCheck');
  assert.equal((await detail('readTotal')).evidence[0]?.local,undefined);
  assert.equal((await detail('verifyTarget')).evidence[0]?.local,undefined);
  assert.equal((await detail('readDependent')).unverified,true);
  await writeFile(shared,(await readFile(shared,'utf8'))+'\n');
  assert.equal((await detail('prepare')).evidence[0]?.state,'changed');
  assert.equal((await detail('readOther')).evidence[0]?.local,undefined);
});

test('index isolates callback usage for imported prerequisites and preserves the original methods',async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const {lookup}=await import((await import('node:url')).pathToFileURL(join(plugin,'dist/code-index.mjs')));
  const tests=await realpath(await mkdtemp(join(tmpdir(),'testlab-shared-prerequisite-')));
  t.after(()=>rm(tests,{recursive:true,force:true}));
  await mkdir(join(tests,'helpers'));
  await writeFile(join(tests,'helpers/plan.ts'),`
    throw Error('never execute this module');
    export async function inspectState(){return 'ready'}
    export async function prepareState(){}
    export const shared={label:'准备工作区',read:inspectState,recover:prepareState};
    export const unused={label:'unrelated',read:inspectState};
  `);
  await writeFile(join(tests,'example.spec.ts'),`
    import {shared as common,unused} from './helpers/plan';
    async function open(lab){await lab.ensure(common)}
    test('one',async({lab})=>open(lab));
    test('two',async({lab})=>lab.withTestData({prepare:common},async()=>{}));
    test('three',async({lab})=>lab.ensure(unused));
  `);
  const method=name=>lookup({tests},{helper:'helpers/plan.ts#'+name}).matches[0];
  assert.equal(method('inspectState').affectedCount,3);
  assert.equal(method('prepareState').affectedCount,2);
  assert.equal(method('prepareState').unverified,true);
  assert.equal(method('shared'),undefined);
  const [caller]=lookup({tests},{helper:'example.spec.ts#open'}).matches;
  assert.deepEqual(caller.purpose,['准备工作区']);
  assert.deepEqual(new Set(caller.calls),new Set(['helpers/plan.ts#inspectState','helpers/plan.ts#prepareState']));
});

test('index isolates projects and teams, preserves closures and follows page objects without executing project code',async t=>{
  const pkg=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const {lookup,extract}=await import((await import('node:url')).pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-static-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const [a,b]=['a','b'].map(id=>({tests:join(dir,id),dir:join(dir,'data',id),team:{scope:'team-1'}}));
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
  const {suiteDigest,readSuite}=await import((await import('node:url')).pathToFileURL(join(pkg,'dist/team-files.mjs')));
  const append=(run,seq,body)=>db.prepare('INSERT INTO events VALUES (?,?,?)').run(run,seq,JSON.stringify(body));
  append('r3',0,{kind:'run.begin',inputDigest:suiteDigest(readSuite(tests,{complete:true}))});
  const local={kind:'prerequisite',before:0,after:2};
  const event={kind:'case.end',caseId:'inventory',project:'ios',helpers:[[row.key,row.signature]],
    result:'failed',code:{state:'matched',closed:true},effects:[{key:row.key,...local}]};
  db.prepare('UPDATE events SET body=? WHERE run=? AND seq=1').run(JSON.stringify(event),'r3');
  assert.deepEqual(result().evidence[0].local,local);
  append('r3',2,{...event,caseId:'second'});
  assert.equal(result().evidence[0].local,undefined);
  db.prepare("DELETE FROM events WHERE run='r3' AND seq=2").run();
  assert.deepEqual(result().evidence[0].local,local);
  add('r4','failed','a');
  db.prepare("UPDATE events SET body=? WHERE run='r4'").run(JSON.stringify({kind:'retention.summary'}));
  assert.equal(result().evidence[0].local,undefined);
});

test('assistance and manual prompts drop after verifying a shared method without hiding a changed result', {timeout:35000},async t=>{
  // Same fixture and business rule throughout. The first run simulates one
  // model choice and one user resolution. Only the project lookup is improved.
  const useMethod=local=>[
    "import {test} from './kit/index';import {readFileSync,existsSync} from 'node:fs';",
    local?"import {find} from './helpers/find';":"const find=()=>undefined;",
    "test('record total',async({lab})=>{",
    "  const rows=JSON.parse(readFileSync('fixtures/records.json','utf8'));",
    "  let item=find(rows);",
    "  await lab.ensure({label:'match source',timeoutMs:10000,",
    "    assist:{rule:'same object',observed:'two sources',options:['archive','live']},",
    "    read:async(_,choice)=>{item??=rows.find(r=>r.source===choice);return item?.id===7?'ready':'unknown';}});",
    "  await lab.waitForUser('Confirm ownership',async()=>find(rows)?.id===7||existsSync('.confirmed'),{timeoutMs:10000});",
    "  await lab.check({label:'total',actual:item.total,expected:22});",
    "});"
  ].join('\n');
  const options={assistance:true,purpose:'regression',requiredChecks:['total']};
  const rows=[{id:3,source:'archive',total:22},{id:7,source:'live',total:22}];
  const {s,dir,runId,meta,request,signal}=await manualRun(t,useMethod(false),options,false,{rows});
  const call=async(name,args)=>{
    const r=await s.rpc('tools/call',{name,arguments:args,_meta:meta});
    assert.ok(!r.isError,r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const wait=runId=>call('run_status',{runId,waitFor:'completion',waitMs:8000});
  const {assistance}=await wait(runId);
  assert.equal(assistance.rule,'same object');
  await call('run_assist',{runId,request:assistance.request,option:1});
  const prompt=await request();
  assert.equal(prompt.question,'Confirm ownership');
  await writeFile(join(dir,'.confirmed'),'yes');
  assert.equal((await signal(prompt.id,'recheck')).userWait,'ended');
  assert.equal((await wait(runId)).state,'passed');
  await rm(join(dir,'.confirmed'));
  await mkdir(join(dir,'helpers'));
  await writeFile(join(dir,'helpers/find.ts'),"export function find(rows){const matches=rows.filter(r=>r.id===7&&r.source==='live');return matches.length===1?matches[0]:undefined;}");
  await writeFile(join(dir,'manual.spec.ts'),useMethod(true));
  for(const [requestId,data] of [['same',rows],['reordered',[...rows].reverse()],['defect',[rows[0],{...rows[1],total:24}]]]){
    await writeFile(join(dir,'fixtures/records.json'),JSON.stringify(data));
    const {runId:next}=await call('run_start',{requestId,projects:['api'],environment:'fixture',...options});
    const done=await wait(next);
    assert.equal(done.assistance,undefined);
    assert.equal(done.state,requestId==='defect'?'failed':'passed');
    const events=await call('run_status',{runId:next,waitFor:'events'});
    assert.doesNotMatch(JSON.stringify(events),/assist\.receipt|user\.wait/);
    const report=await call('run_report',{runId:next});
    const attempt=report.cases[0].attempts[0];
    assert.equal(attempt.code.state,'matched');
    assert.equal(attempt.checks[0].expected,22);
    assert.equal(attempt.checks[0].actual,requestId==='defect'?24:22);
    if(requestId==='defect')assert.equal(report.run.outcome,'assertion_failed');
    else assert.equal(report.acceptance.fullRegression,true,JSON.stringify(report.acceptance));
  }
});

// Supply a trusted release directory, never an existing user project. Exercise
// the actual MCP processes as well as project-local copies of both SDKs.
if(process.env.TESTLAB_LEGACY_PLUGIN){
  const legacy=resolve(process.env.TESTLAB_LEGACY_PLUGIN);
  const current=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
  for(const [server,plugin] of Object.entries({legacy,current})){
    for(const [sdk,source] of Object.entries({legacy,current})){
      test('kit interoperability / service '+server+' / kit '+sdk,{timeout:60000},async t=>{
        const dir=await realpath(await mkdtemp(join(tmpdir(),'tl-interop-')));
        const project=join(dir,'suite');
        let s;
        t.after(async()=>{await s?.close();await rm(dir,{recursive:true,force:true});});
        await cp(join(source,'templates/project/kit'),join(project,'kit'),{recursive:true});
        await symlink(join(root,'node_modules'),join(project,'node_modules'),'junction');
        await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
        await writeFile(join(project,'total.spec.ts'),`
          import {test} from './kit/index';
          import {existsSync} from 'node:fs';
          test('price',async({lab})=>{
            await lab.check({label:'total',actual:existsSync('../defect')?24:22,expected:22});
          });`);
        s=await connect(project,join(dir,'data'),plugin);
        const {tools}=await s.rpc('tools/list',{});
        const resume=tools.find(tool=>tool.name==='run_list').inputSchema.properties.resume;
        if(server==='current')assert.equal(resume.type,'boolean');
        for(const expected of ['passed','failed']){
          if(expected==='failed')await writeFile(join(dir,'defect'),'1');
          const args={requestId:expected,projects:['api'],environment:'fixture',purpose:'regression',requiredChecks:['total']};
          const {runId}=await s.call('run_start',args);
          assert.equal((await s.call('run_start',args)).runId,runId);
          assert.equal((await s.call('run_status',{runId,waitFor:'completion'})).state,expected);
          const report=await s.call('run_report',{runId});
          assert.equal(report.acceptance.fullRegression,expected==='passed');
          const attempt=report.cases[0].attempts[0];
          assert.equal(attempt.checks[0].expected,22);
          assert.equal(attempt.checks[0].actual,expected==='passed'?22:24);
          if(server==='current'&&sdk==='current')assert.equal(attempt.code.state,'matched');
          t.diagnostic(JSON.stringify({expected,code:attempt.code?.state??'unavailable',resume:!!resume}));
        }
      });
    }
  }
}

test('hybrid observations follow their Playwright step and respect private work and skipCapture', {timeout:30000},async t=>{
  for(const skipCapture of [true,false]){
    const {s,runId}=await manualRun(t,screenFixture+`
test('web checkpoints',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fixture';
  const create=sdk.createAgentDeviceClient;
  sdk.createAgentDeviceClient=()=>{
    const client=create();
    client.capture.snapshot=async()=>({appId:'fixture',viewport:{width:100,height:100},
      nodes:[{index:1,type:'android.webkit.WebView',rect:{x:0,y:0,width:100,height:100}}]});
    return client;
  };
  const flags=[];
  const device=await openDevice({sdk,platform:'android',app:'fixture',serial:'fixture',screenshots:false,
    fallback:{observeWebView:async({includeNetwork})=>{flags.push(includeNetwork);}}});
  const samePage=()=>true;
  try{
    const inspect=async()=>{
      await device.observeWebView({samePage,includeNetwork:true,startedAt:performance.now(),
        page:'fixture',context:'main',frame:'main',step:'private-step'});
      // This deliberately invalid app identifier must fail before accessing ADB.
      await device.hybrid({samePage,includeNetwork:true,
        web:{origin:'https://private.example',path:'/private-path',locator:{strategy:'id',value:'private-target'}}});
    };
    await lab.step('internal',()=>lab.sensitive(inspect));
    await lab.step('public',inspect);
    if(flags.length!==2||flags[0]!==false||flags[1]!==${!skipCapture})throw Error('incorrect network policy');
  }finally{await device.close();}
});
`,{skipCapture});
    await s.call('run_status',{runId,waitFor:'completion'});
    const report=await s.call('run_report',{runId});
    const attempt=report.cases[0].attempts[0];
    assert.equal(attempt.status,'passed',attempt.error);
    assert.equal(attempt.observations.filter(o=>o.kind==='webViewTarget').length,1);
    const steps=attempt.steps.filter(x=>x.evidence?.some(e=>e.data?.kind==='webViewTarget'));
    assert.deepEqual(steps.map(step=>step.title),['public']);
    assert.doesNotMatch(JSON.stringify(attempt),/private-target|private-path|private\.example/);
  }
});

test('hybrid session recovery rereads membership after a lost tap and leaves guest checks alone', {timeout:30000},async t=>{
  const {s,runId}=await manualRun(t,screenFixture+`
test('hybrid session',async({lab})=>{
  process.env.TESTLAB_ANDROID_SERIAL='fixture';
  let member=false,taps=0;
  const create=sdk.createAgentDeviceClient;
  sdk.createAgentDeviceClient=()=>{
    const client=create();
    client.capture.snapshot=async()=>({appId:'fixture.app',viewport:{width:300,height:500},nodes:[
      {index:1,type:'android.webkit.WebView',packageName:'fixture.app',rect:{x:0,y:0,width:300,height:500}},
      {index:2,ref:'session',text:member?'Member':'Sign in'}
    ]});
    client.interactions.press=async()=>{taps++;member=true;throw Error('private receipt detail')};
    return client;
  };
  const device=await openDevice({sdk,platform:'android',app:'fixture.app',serial:'fixture',dialogs:[],screenshots:false});
  const samePage=tree=>tree.appId==='fixture.app';
  const target=value=>({samePage,native:{strategy:'text',value}});
  const visible=async value=>(await device.hybrid(target(value))).status==='ready';
  const session=goal=>({
    label:'session',
    read:async()=>{
      if(await visible(goal))return 'ready';
      return goal==='Member'&&await visible('Sign in')?'missing':'unknown';
    },
    recover:async()=>{
      try{
        await device.hybrid({...target('Sign in'),action:'tap',
          after:tree=>tree.nodes.some(node=>node.text==='Member')});
      }catch(error){
        if(error.code!=='ACTION_UNCERTAIN')throw error;
        return 'unconfirmed';
      }
    }
  });
  try{
    await lab.ensure(session('Sign in'));
    await lab.check({label:'guest',actual:taps,expected:0});
    await lab.ensure(session('Member'));
    await lab.ensure(session('Member'));
    await lab.check({label:'member',actual:[await visible('Member'),taps],expected:[true,1]});
  }finally{await device.close();}
});
`,{purpose:'debug',skipCapture:true});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.deepEqual(attempt.observations.filter(o=>o.kind==='prerequisite').map(o=>o.value),
    ['ready','missing','dispatch','unconfirmed','ready','ready']);
  assert.doesNotMatch(JSON.stringify(report),/private receipt detail/);
});

test('new conversation gets a read-only repair review only for a proven changed helper, then a dependency revokes the lesson',
  {timeout:45000},async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-learning-')));
  const project=join(dir,'suite'),data=join(dir,'data');
  let client;
  t.after(async()=>{await client?.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(join(project,'helpers'),{recursive:true});
  await cp(join(plugin,'templates/project/kit'),join(project,'kit'),{recursive:true});
  await symlink(join(root,'node_modules'),join(project,'node_modules'),'junction');
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const amounts=join(project,'helpers/amounts.ts'),rates=join(project,'helpers/rates.ts');
  const helper='helpers/amounts.ts#total';
  await writeFile(rates,'export const factor=100');
  await writeFile(amounts,"import {factor} from './rates';export function total(row){return row.list/factor}");
  await writeFile(join(project,'helpers/count.ts'),'export function count(rows){return rows.length}');
  await writeFile(join(project,'orders.spec.ts'),`
    import {test} from './kit/index';
    import {count} from './helpers/count';
    import {total} from './helpers/amounts';
    test('订单金额',async({lab})=>{
      const rows=[{list:1800,paid:1200}];
      await lab.checkGroup([
        {label:'订单数',dependsOn:[],read:()=>count(rows),expected:1},
        {label:'金额',dependsOn:[],read:()=>total(rows[0]),expected:12}
      ]);
    });`);
  let owner='qa-one';
  client=await connect(project,data,plugin);
  const call=async(name,args,source=owner)=>{
    const r=await client.rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':source}});
    assert.ok(!r.isError,r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const run=async(requestId,purpose='regression')=>{
    const {runId}=await call('run_start',{requestId,projects:['api'],environment:'fixture',purpose,requiredChecks:['订单数','金额']});
    await call('run_status',{runId,waitFor:'completion'});
    return call('run_report',{runId});
  };
  const inspect=async()=>(await call('project_inspect',{draft:true,lessons:{query:'订单金额'}})).preflight;
  const first=await run('original');
  assert.equal(first.run.state,'failed');
  const failedRunId=first.run.runId,caseId=first.cases[0].caseId;
  await call('diagnosis_save',{runId:failedRunId,caseId,category:'test',verified:['采用了原价']});
  await client.close();
  owner='qa-two';
  client=await connect(project,data,plugin);
  assert.equal((await inspect()).stepEvidence[0].runId,failedRunId);
  await writeFile(amounts,"import {factor} from './rates';export function total(row){return row.paid/factor}");
  assert.equal((await run('try','debug')).lessonReview,undefined);
  const fixed=await run('verify'),runId=fixed.run.runId;
  assert.equal(fixed.acceptance.fullRegression,true,JSON.stringify(fixed.errors));
  assert.deepEqual(fixed.lessonReview?.methods,[helper]);
  assert.equal(fixed.lessonReview.failedRunId,failedRunId);
  assert.deepEqual((await call('run_report',{runId,brief:true})).lessonReview,fixed.lessonReview);
  assert.equal((await call('run_report',{runId},'other')).lessonReview,undefined);
  assert.deepEqual((await inspect()).lessons,[]);
  const saved=await call('project_lesson_save',{failedRunId,runId,helper,problem:'订单金额不对',solution:'按实付分值合计后换算'});
  assert.equal(saved.recheck,false);
  assert.equal((await call('run_report',{runId})).lessonReview,undefined);
  await client.close();
  owner='qa-three';
  client=await connect(project,data,plugin);
  assert.equal((await inspect()).lessons[0].helper,helper);
  await writeFile(rates,'export const factor=10');
  const stale=(await inspect()).lessons[0];
  assert.equal(stale.reason,'helper_changed');
  assert.equal(stale.solution,undefined);
  assert.equal(stale.helper,undefined);
});

test('a clean formal pass after a helper change offers renewal and the renewed practice is usable again',
  {timeout:60000},async t=>{
  const plugin=process.env.TESTLAB_STAGED_PLUGIN||join(root,'packages/plugin');
  const dir=await realpath(await mkdtemp(join(tmpdir(),'testlab-renewal-')));
  const project=join(dir,'suite'),data=join(dir,'data');
  let client;
  t.after(async()=>{await client?.close();await rm(dir,{recursive:true,force:true});});
  await mkdir(join(project,'helpers'),{recursive:true});
  await cp(join(plugin,'templates/project/kit'),join(project,'kit'),{recursive:true});
  await symlink(join(root,'node_modules'),join(project,'node_modules'),'junction');
  await writeFile(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const amounts=join(project,'helpers/amounts.ts');
  const helper='helpers/amounts.ts#total';
  await writeFile(amounts,'export function total(row){return row.list/100}');
  await writeFile(join(project,'orders.spec.ts'),`
    import {test} from './kit/index';
    import {total} from './helpers/amounts';
    test('订单金额',async({lab})=>{
      await lab.checkGroup([{label:'金额',dependsOn:[],read:()=>total({list:1800,paid:1200}),expected:12}]);
    });`);
  client=await connect(project,data,plugin);
  const call=async(name,args,source='qa-one')=>{
    const r=await client.rpc('tools/call',{name,arguments:args,_meta:{'dolina/sourceConversation':source}});
    assert.ok(!r.isError,r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const run=async requestId=>{
    const {runId}=await call('run_start',{requestId,projects:['api'],environment:'fixture',purpose:'regression',requiredChecks:['金额']});
    await call('run_status',{runId,waitFor:'completion'});
    return call('run_report',{runId});
  };
  const lessons=async()=>(await call('project_inspect',{draft:true,lessons:{query:'订单金额'}})).preflight.lessons;
  const failed=await run('original');
  assert.equal(failed.run.state,'failed');
  const failedRunId=failed.run.runId,caseId=failed.cases[0].caseId;
  await call('diagnosis_save',{runId:failedRunId,caseId,category:'test',verified:['采用了原价']});
  await writeFile(amounts,'export function total(row){return row.paid/100}');
  const fixed=await run('fix');
  assert.equal(fixed.lessonRenewal,undefined);
  const entry={issueKey:'paid-amount',category:'data',helper};
  assert.equal((await call('project_lesson_save',{failedRunId,runId:fixed.run.runId,...entry,
    problem:'订单金额不对',solution:'按实付金额换算'})).recheck,false);

  await writeFile(amounts,'export function total(row){const paid=row.paid;return paid/100}');
  assert.equal((await lessons())[0].reason,'helper_changed');
  const pass=await run('after-change');
  assert.equal(pass.run.state,'passed');
  assert.deepEqual(pass.lessonRenewal?.items,[{...entry,caseId,reason:'helper_changed'}]);
  assert.deepEqual((await call('run_report',{runId:pass.run.runId,brief:true})).lessonRenewal,pass.lessonRenewal);
  assert.equal((await call('run_report',{runId:pass.run.runId},'other')).lessonRenewal,undefined);
  assert.equal((await lessons())[0].reason,'helper_changed');

  const renewed=await call('project_lesson_save',{runId:pass.run.runId,caseId,...entry,
    problem:'订单金额不对',solution:'先取实付金额再换算'});
  assert.equal(renewed.saved,true);
  assert.equal(renewed.recheck,false);
  const [usable]=await lessons();
  assert.equal(usable.recheck,false);
  assert.equal(usable.helper,helper);
  assert.equal(usable.solution,'先取实付金额再换算');
  assert.equal((await call('run_report',{runId:pass.run.runId})).lessonRenewal,undefined);
  assert.equal((await run('steady')).lessonRenewal,undefined);
});

test('local routes reuse known states, reread an unfamiliar screen and dispatch one path per goal', {timeout:30000}, async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('existing inventory',async({lab})=>{
  const calls:string[]=[];
  const paths={empty:async()=>calls.push('create'),partial:async()=>calls.push('edit'),full:async()=>calls.push('remove')};
  for(const key of ['empty','partial','full']){
    let reads=0;
    const result=await lab.route({label:'inventory',paths,intervalMs:5,
      assist:{rule:'list',observed:'loading',options:['open']},
      read:async(signal)=>{
        signal.throwIfAborted();
        reads++;
        if(key==='partial'&&reads===1)return {state:'unknown'};
        if(key==='full'&&reads===1)return {state:'pending'};
        return {state:'ready',key};
      }});
    if(reads!==(key==='empty'?1:2)||result!==calls.length)throw Error('unexpected read or result');
  }
  await lab.check({label:'selected',expected:'create,edit,remove',actual:calls.join(',')});
});`,{purpose:'regression',requiredChecks:['selected']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  assert.equal(report.run.state,'passed',report.cases[0].attempts[0].error);
  assert.equal(report.acceptance.allVerified,true);
});

test('route cannot replace required states, replay uncertain writes or fall through on errors', {timeout:30000}, async t=>{
  const {s,runId}=await manualRun(t,`
import {test} from './kit/index';
test('negative paths',async({lab})=>{
  let dispatches=0;
  for(const state of ['unknown','unconfirmed','full','constructor','empty']){
    try {
      await lab.route({label:'requires empty',intervalMs:5,
        read:async()=>['unknown','unconfirmed'].includes(state)?{state}:{state:'ready',key:state},
        paths:{empty:async()=>{dispatches++;throw Error('business error')},another:async()=>dispatches++}});
      throw Error('unexpected success');
    } catch (e) {
      if(state==='empty' && e.message!=='business error')throw e;
      if(e.message==='unexpected success')throw e;
    }
  }
  await lab.check({label:'one attempt',expected:1,actual:dispatches});
});`,{purpose:'regression',requiredChecks:['one attempt']});
  await s.call('run_status',{runId,waitFor:'completion'});
  const report=await s.call('run_report',{runId});
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.deepEqual(attempt.observations.filter(o=>o.value==='blocked').map(o=>o.reason),
    ['unknown','action-uncertain','missing','missing']);
  assert.equal(report.run.state,'failed');
});

test('route assistance requires two unknown observations and a fresh local read, never dispatches the suggestion', {timeout:30000}, async t=>{
  const {s,runId,meta,dir}=await manualRun(t,`
import {test} from './kit/index';
import {appendFileSync} from 'node:fs';
test('resolve a page',async({lab})=>{
  const actual=await lab.route({label:'screen',intervalMs:5,timeoutMs:10000,
    assist:{rule:'verify location',observed:'unknown page',options:['archive','live']},
    read:async(_,hint)=>{
      appendFileSync('reads',String(hint)+'\\n');
      return hint==='live'?{state:'ready',key:'confirmed'}:{state:'unknown'};
    },
    paths:{live:async()=>false,confirmed:async()=>true}});
  await lab.check({label:'fresh',actual,expected:true});
});`,{assistance:true});
  const call=async(name,args)=>s.rpc('tools/call',{name,arguments:{runId,...args},_meta:meta});
  const status=await call('run_status',{waitFor:'completion',waitMs:6000});
  const item=JSON.parse(status.content[0].text).assistance;
  assert.ok(item);
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\nundefined\n');
  const reply=await call('run_assist',{request:item.request,option:1});
  assert.equal(JSON.parse(reply.content[0].text).state,'delivered');
  await call('run_status',{waitFor:'completion'});
  assert.equal((await s.call('run_report',{runId})).run.state,'passed');
  assert.equal(await readFile(join(dir,'reads'),'utf8'),'undefined\nundefined\nlive\n');
});
