import {opened,policy,kept,archived} from './storage.mjs';
import {preflight as networkPreflight,beginCapture,endCapture,correlate} from './network.mjs';
import {selectCase} from './catalog.mjs';
import {assessRun,runTitle,workflow} from './workflow.mjs';
import {mkdtempSync, renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {rememberBuild,toolchain} from './build-history.mjs';
import {mysqlStatus} from './mysql-team.mjs';
import {accountFor,accountPool} from './http.mjs';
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
import {outcome} from './outcomes.mjs';
import {deviceEnv,targetOptions,catalogTargets,bindTargets,clearTargetEnv,preflightTargets,prepareScreen,targetReport,retryScope} from './run-targets.mjs';
import {probeSnapshot} from './ios-driver.mjs';
import {validateWriteScope,createWriteGuard,independentWrites,assignAccounts,reserveApi} from './write-guard.mjs';
import {exploring} from './explore.mjs';
import { location } from './location.mjs';
import { basename, dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const reporter = fileURLToPath(new URL('./reporter.mjs', import.meta.url));
const terminal = new Set(['passed', 'failed', 'cancelled', 'interrupted', 'error']);
function startReceipt(runId, state, deduplicated, purpose, series) {
  const nextForResult = terminal.has(state)
    ? {name:'run_report', arguments:{runId}}
    : {name:'run_status', arguments:{runId, waitFor:'completion'}};
  return {runId, state, deduplicated, purpose, ...(series&&{series}), nextForResult};
}
const format = value => JSON.stringify(value);
// A custom project may omit workers or enable fullyParallel. Apply the cap
// in Playwright itself, without modifying the user's config or test directory.
function cappedConfig(cwd,config,output,selectedProjects) {
  mkdirSync(output,{recursive:true,mode:0o700});
  const file=join(output,'mobile.config.mjs');
  writeFileSync(file,`
    import exported from ${JSON.stringify(pathToFileURL(join(cwd,config)).href)};
    import {resolve} from 'node:path';
    const root=${JSON.stringify(cwd)};
    const base=exported.default??exported;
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
  try { process.kill(-pid,signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Keep the live projection small. A report contains the complete trace and evidence;
// keep one status per step independently of the bounded title and image buffers.
function projectLiveCase(snapshot, event) {
  const {kind, caseId, attempt=0, stepId} = event;
  if (kind === 'case.begin') {
    const {title, project, deviceLabel, file='', line=0} = event;
    snapshot.cases.set(caseId, {caseId,title,project,deviceLabel,file,line,attempts:[],stepStates:[],
      ...(Number.isSafeInteger(event.plannedSteps)&&event.plannedSteps>0&&{plannedSteps:event.plannedSteps})});
    snapshot.active.set(caseId, {attempt, steps:new Map(), attachments:new Set()});
    return;
  }
  const active = snapshot.active.get(caseId);
  if (!active || active.attempt !== attempt) return;
  const item = snapshot.cases.get(caseId);
  if (kind === 'case.end') {
    item.result = ({unexpected:'failed',expected:'passed'})[event.outcome] ?? event.outcome;
    item.attempts = [];
    snapshot.active.delete(caseId);
    return;
  }
  if(kind==='artifact'&&['image/jpeg','image/png'].includes(event.contentType)){
    const owner=active.steps.get(stepId);
    const frames=item.frames??=[];
    frames.push({stepId,id:event.artifactId,name:event.name,contentType:event.contentType,bytes:event.bytes,purged:false,
      title:owner?.title??item.lastStep??item.title});
    if(frames.length>100)frames.shift();
    return;
  }
  if (kind === 'step.begin') {
    const {category,semantic,title} = event;
    if (!(semantic ? ['business','assertion'].includes(semantic) : category==='test.step')) {
      if(category==='test.attach')active.attachments.add(stepId);
      return;
    }
    const stepIndex=item.stepStates.push('running')-1;
    item.stepCount=item.stepStates.length;
    item.lastStep=title;
    const trace=item.trace??=[];
    trace.push({stepId,title,semantic,category});
    if(trace.length>128)trace.shift();
    active.steps.set(stepId, {stepId,title,category,semantic,stepIndex});
  } else if (kind === 'step.end') {
    // Standalone evidence is its own report row. Evidence already linked to
    // a parent belongs to that step and must not shift the following indices.
    const state=event.skipped?'skipped':event.error?'failed':'passed';
    if(active.attachments.delete(stepId) && event.evidenceStepId==null && event.evidence?.length){
      item.stepCount=item.stepStates.push(state);
      const trace=item.trace??=[];
      const label=event.evidence[0]?.data?.label;
      trace.push({stepId,title:typeof label==='string'?label:'test.attach',category:'test.attach'});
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
  item.attempts = current ? [{steps:[current],checks:[],observations:[]}] : [];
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

export class Runs {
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
        const rows = this.db.prepare("SELECT key FROM devices WHERE json_extract(model,'$.kind')=? AND json_extract(model,'$.platform')=?").all(kind,platform);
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
  projectDatabases(visit, {includeUnlisted = false} = {}) {
    const root = dirname(this.dir);
    for (const entry of readdirSync(root, {withFileTypes: true})) {
      const file = join(root, entry.name, 'runs.sqlite');
      if (!entry.isDirectory() || !existsSync(file)) continue;
      const db = file === join(this.dir, 'runs.sqlite') ? this.db : new DatabaseSync(file,{readOnly:true});
      try {
        if (db !== this.db) db.exec('PRAGMA busy_timeout=5000');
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
    if(params.debugStep&&params.writeBinding)throw Error('WRITE_SCOPE_INVALID · 写入单步请先核对结果和恢复状态，再用本次 writeScope 重新启动');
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

  start({ requestId, purpose='regression', requiredChecks=[], requiredChecksByProject, projects, environment, select = {}, repeat = 1, retries = 0, source, flow, catalogKey, iosDevice, androidDevice, appId, appIds, writeScope, apiAccount, independentDevices:explicitIsolation, skipCapture=false }, previous, sourceConversation,host,project,planId,planTitle,approvedTeam,userGesture=false) {
    if (!Array.isArray(projects) || !projects.length || projects.length > 16 ||
        projects.some(p => typeof p !== 'string' || !/^[\w.-]{1,64}$/.test(p))) throw Error('Invalid projects');
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160 ||
        typeof environment !== 'string' || !environment.trim() || environment.length > 128) throw Error('Invalid requestId or environment');
    if (select === null || typeof select !== 'object' || Array.isArray(select) || Object.keys(select).length>1 ||
        Object.keys(select).some(k => !['grep','step','caseTag'].includes(k)) ||
        (select.grep !== undefined && (typeof select.grep !== 'string' || select.grep.length > 512))) throw Error('Invalid selection');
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
      if(old && (!stored || stored.app!==source?.app || (stored.followTargets&&!previous ? undefined : stored.revision)!==source?.revision)) throw Error('REQUEST_CONFLICT');
      plan = stored ?? previous?.source ?? resolveSource(this.project, source, projects, this.sourceDirectory(), this.tests, this.locatedSources(project, projects), this.targets());
    }
    // Preserve the original display label across renames and idempotent retries.
    const existingRequest = this.db.prepare('SELECT params,plan FROM runs LEFT JOIN plan_origins ON run=id WHERE request=?').get(requestId);
    if (existingRequest && existingRequest.plan!==(planId ? String(planId) : null)) throw Error('REQUEST_CONFLICT');
    let label = existingRequest ? JSON.parse(existingRequest.params).planTitle :
      planId && typeof planTitle==='string' ? Array.from(planTitle.trim()).slice(0,80).join('') : previous?.planTitle;
    const saved = existingRequest && JSON.parse(existingRequest.params);
    const captured = saved ? undefined : this.team?.capture(flow);
    const binding = saved ? saved.team : captured?.ref;
    // Compare the snapshot that will actually be frozen for execution.
    // A checkout or file edit can race the scheduled job's last describe.
    if (planId && (approvedTeam || binding) && (!approvedTeam || !binding ||
        binding.scope!==approvedTeam.scope || binding.version!==approvedTeam.version ||
        binding.digest!==approvedTeam.digest || this.tests!==approvedTeam.directory)) {
      throw Error('团队套件已变化，请重新确认计划');
    }
    let file=previous?.file,partialSelection=caseTag!==undefined,independentDevices=false;
    if (saved && saved.catalogKey!==catalogKey) throw Error('REQUEST_CONFLICT');
    if (catalogKey!==undefined) {
      if (typeof catalogKey!=='string') throw Error('catalogKey 必须是 workspace_snapshot 返回的字符串');
      const extra = [
        flow!==undefined && 'flow', select.grep!==undefined && 'select', retries && 'retries',
        repeat!==1 && 'repeat', planId && 'planId', requiredChecks.length && 'requiredChecks',
        requiredChecksByProject!==undefined && 'requiredChecksByProject',
      ].filter(Boolean);
      if (extra.length) throw Error(`用 catalogKey 运行时，筛选、验收和重试都取自用例条目。去掉 ${extra.join('、')} 后重试，只保留 catalogKey、requestId、environment、purpose、projects、设备和 appId/appIds`);
      const entry=saved??selectCase(this,captured,catalogKey,projects);
      if (!saved) {
        label=entry.title;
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
      independentDevices=definition.independentDevices===true;
      if (definition.requiredChecks || definition.requiredChecksByProject) {
        if (!saved && (requiredChecks.length || requiredChecksByProject)) throw Error('请选择编排内的验收项');
        requiredChecks=definition.requiredChecks??[];
        requiredChecksByProject=definition.requiredChecksByProject;
      }
      select={grep:saved ? saved.grep : entry.grep};
      repeat=saved?.repeat ?? entry.repeat ?? 1;
      retries=saved?.retries ?? entry.retries ?? 0;
    } else if (binding?.flow) throw Error('REQUEST_CONFLICT');
    if(explicitIsolation!==undefined&&typeof explicitIsolation!=='boolean')throw Error('independentDevices 应为布尔值');
    if(explicitIsolation!==undefined&&!planId&&!previous)independentDevices=explicitIsolation;
    let grant,aliases,writeBinding,api,apiBinding;
    if(apiAccount!==undefined) {
      if(!projects.includes('api')||planId||plan||previous||!sourceConversation)
        throw Error('ACCOUNT_INVALID · 请在本次接口运行中指定账号别名');
      apiBinding=createHash('sha256').update(format([requestId,apiAccount])).digest('hex');
      if(!saved)[api]=accountPool(this,environment,[apiAccount],true);
    }
    if(writeScope!==undefined) {
      if(!sourceConversation||planId||plan||previous||repeat!==1||retries)throw Error('WRITE_SCOPE_INVALID · 写入需要当前会话和单次运行');
      writeBinding=createHash('sha256').update(format([requestId,writeScope])).digest('hex');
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
      }
    }
    if(api&&grant&&(Object.values(grant.accountTags).includes(api.accountTag)||
      api.dataTag&&Object.values(grant.dataTags).includes(api.dataTag)))
      throw Error('WRITE_SCOPE_INVALID · 接口和移动写入共享资源，请分开运行或换用独立账号');
    // A complete set of distinct account AND data bindings is sufficient
    // evidence for an ad-hoc run. Never override a saved flow or explicit false.
    if(explicitIsolation===undefined && !catalogKey && !flow && independentWrites(grant) &&
       grant.dataTags.ios && grant.dataTags.android && (!api||api.dataTag))independentDevices=true;
    const params = format({ ...(debugStep&&{debugStep}), ...(caseTag&&{caseTag}), ...(apiBinding&&{apiBinding}), ...(writeBinding&&{writeBinding}), ...(explicitIsolation!==undefined&&{explicitIsolation}), ...workflow(purpose,requiredChecks,requiredChecksByProject,projects), ...options, ...(skipCapture===true&&{skipCapture:true}), ...(catalogKey && {catalogKey}), ...(partialSelection && {partialSelection}), ...(file && {file}), ...(binding && {team:binding}), ...(label && {planTitle:label}), ...(plan && {source:plan}), projects: [...new Set(projects)].sort(), environment, grep: select.grep ?? null, repeat, retries, ...(previous && {previous:previous.runId}), ...(previous?.failedTests.length && {failedTests:previous.failedTests}) });
    const runId = randomUUID();
    const series=purpose==='debug'&&(select.grep||file)
      ? createHash('sha256').update(format([environment,file,select.grep,plan,binding?.scope])).digest('hex') : undefined;
    const prior = () => {
      const existing = this.db.prepare('SELECT * FROM runs WHERE request=?').get(requestId);
      if (!existing) return null;
      if (existing.params !== params) throw Error('REQUEST_CONFLICT');
      return startReceipt(existing.id, existing.state, true, purpose,series);
    };
    const existing = prior();
    if (existing) return existing;
    const info = this.inspect(false);
    if (info.state !== 'ready') throw Error('SETUP_REQUIRED');
    const cli = join(info.tests, 'node_modules', '@playwright', 'test', 'cli.js');
    const output = join(this.dir, runId);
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
    if(userGesture&&!planId&&skipCapture!==true){
      const networkCheck=networkPreflight(this,deviceIds,binding?.scope);
      if(networkCheck)return {networkCheck};
    }
    const bindings=bindTargets(this,{mobile,options:resolved,owner:sourceConversation,plan,planId,targets,pending,previous});
    const rules = projectRules(info.tests);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const at = new Date(started).toISOString();
      const saved = mutation(this.db, 'start')
        .run(runId,requestId,params,'queued',process.pid,at);
      if (saved.changes && planId) mutation(this.db, 'plan').run(runId,String(planId));
      if (saved.changes && sourceConversation) mutation(this.db, 'origin').run(runId,sourceConversation);
      if (saved.changes) recordRules(this.db,runId,at,rules);
      this.db.exec('COMMIT');
      if (!saved.changes) return prior();
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    const launch = releases => {
      if (catalogKey && !captured) selectCase(this,undefined,catalogKey,projects);
      const cwd = captured ? this.team.freeze(output,captured.suite,info.tests) : info.tests;
      if (previous?.failedTests.length) {
        mkdirSync(output, {recursive:true, mode:0o700});
        const selection = join(output, 'retry-selection.json');
        writeFileSync(selection, JSON.stringify({status:'failed', failedTests:previous.failedTests}), {mode:0o600});
        args.push('--last-failed', '--last-failed-file', selection);
      }
      const runnerEnv = {...process.env, ...targets};
      clearTargetEnv(runnerEnv,targets);
      // Respect an existing project transformer. No hit is better than
      // claiming a method ran based on a static reference alone.
      if(!runnerEnv.PW_TEST_SOURCE_TRANSFORM && !runnerEnv.PW_TEST_SOURCE_TRANSFORM_SCOPE) {
        runnerEnv.PW_TEST_SOURCE_TRANSFORM=fileURLToPath(new URL('./coverage.cjs',import.meta.url));
        runnerEnv.PW_TEST_SOURCE_TRANSFORM_SCOPE=realpathSync(cwd)+sep;
      }
      delete runnerEnv.TESTLAB_DEBUG_STEP;
      if(debugStep)runnerEnv.TESTLAB_DEBUG_STEP=debugStep;
      delete runnerEnv.TESTLAB_INPUT_DIR;
      delete runnerEnv.TESTLAB_FIXTURES;
      delete runnerEnv.TESTLAB_API_ACCOUNT;
      if(api) {
        releases.push(reserveApi(dirname(this.dir),api));
        runnerEnv.TESTLAB_API_ACCOUNT=api.name;
      }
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
      let isolated=false;
      if(candidates && (verified||!api&&!grant&&localOnly&&environment==='local')) {
        const stock=readFileSync(join(cwd,info.config),'utf8')===readFileSync(new URL('../templates/project/playwright.config.ts',import.meta.url),'utf8');
        if(stock||verified) {
          if(!stock||api)args[args.indexOf('--config')+1]=cappedConfig(cwd,info.config,output,projects);
          args[args.indexOf('--workers=1')]='--workers='+count;
          isolated=true;
        }
      }
      delete runnerEnv.TESTLAB_DEVICE_SDK;
      delete runnerEnv.TESTLAB_DEVICE_STATE_DIR;

      delete runnerEnv.TESTLAB_SOURCE_RECEIPT;
      if (plan) {
        mkdirSync(output,{recursive:true,mode:0o700});
        const manifest=join(output,'source-plan.json');
        writeFileSync(manifest,format({source:plan,output}),{mode:0o600});
        args.unshift(fileURLToPath(new URL('./source-run.mjs',import.meta.url)),manifest);
      }
      mutation(this.db, 'running').run(runId);
      const slot = { child:null, deviceIds, grant, timer: null, cancelling: false, sourceConversation, controller:new AbortController(),
        estimatedReleaseAt: estimatedMs === null ? null : Math.round(Date.now() + estimatedMs) };
      this.active.set(runId, slot);
      const watch = Number.isSafeInteger(host) && host>1 ? setInterval(()=>{
        if (!alive(host) && !this.background()) this.cancel(runId);
      },1000) : null;
      const excluded=new Set();
      const block=(platform,error)=>{
        if(!isolated||slot.controller.signal.aborted)throw error;
        excluded.add(platform);
        this.append(runId,{kind:'runner.error',phase:'preflight',message:platform+' · '+error.message});
      };
      let runtime, ended, phase='running', attempted=false, diagnostic = '';
      const finish = async (code, signal) => {
        clearInterval(watch);clearTimeout(slot.timer);
        endCapture(this,runId);
        slot.child = null;
        if(slot.guard) {
          const failures=slot.guard.failures();
          await slot.guard.close();
          for(const {platform,pending,error} of failures) {
            const reason=error??(pending
              ? `RESTORE_UNVERIFIED · 测试数据恢复未确认。已授权清理时用 writeScope.recoverRunId=${pending} 和 lab.recoverTestData 清理并复核，勿重放原操作。`
              : 'WRITE_NOT_STARTED · 本次授权未进入变更阶段，请核对账号、设备和初始状态。');
            this.append(runId,{kind:'runner.error',phase:'preflight',message:platform+' · '+reason});
            ended='blocked';
          }
        }
        if (slot.inputDir) {
          try { rmSync(slot.inputDir,{recursive:true,force:true}); } catch { diagnostic='人工步骤临时目录清理失败'; }
        }
        try { await runtime?.stop(); }
        catch (error) { ended=undefined; diagnostic='设备会话清理失败 '+error.message; }
        for (const release of releases) release();
        this.active.delete(runId);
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
        if (passed && !slot.cancelling && purpose==='regression' && !previous &&
            (requiredChecks.length || Object.keys(requiredChecksByProject??{}).length)) {
          try {
            const {acceptance}=readReport(this.db,this.dir,runId,new Map(),undefined,true);
            if(!acceptance.allVerified) {
              const missing=Object.entries(acceptance.byProject)
                .filter(([,p])=>p.missingChecks.length||p.missing||!p.passed)
                .map(([project,p])=>project+' · '+(p.missingChecks.join('、')||'缺少用例结果'));
              this.append(runId,{kind:'runner.error',phase:'verification',
                message:'验收未完成 · '+(missing.join(' / ').slice(0,800)||'请核对断言、跳过项和数据恢复')});
              passed=false;
            }
          } catch {
            this.append(runId,{kind:'runner.error',phase:'verification',message:'验收证据无法核对'});
            passed=false;
          }
        }
        const infraError = !ended || (!passed && (!attempted || phase==='building'));
        const status = slot.cancelling ? 'cancelled' : passed ? 'passed' : infraError ? 'error' : 'failed';
        this.finish(runId, status);
        this.dispatch();
      };
      const diagnostics=new Map();
      const remaining=new Set(Object.keys(plan?.platforms??{}));
      const launchRunner = () => {
        const child = slot.child = spawn(process.execPath, args, {
          cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          env: { ...runnerEnv, TESTLAB_ENV: environment, TESTLAB_RUN_ID: runId, FORCE_COLOR: '0', PLAYWRIGHT_HTML_OPEN: 'never', PLAYWRIGHT_HTML_OUTPUT_DIR: join(output, 'html') },
        });
        child.stderr.setEncoding('utf8').on('data', text => { diagnostic = (diagnostic + text).slice(-2048); });
        const lines = createInterface({ input: child.stdio[3], crlfDelay: Infinity });
        lines.on('line', line => {
          try {
            const event = JSON.parse(line);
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
            if (event.kind === 'case.begin') attempted=true;
            if (event.kind === 'run.phase' && ['building','running'].includes(event.phase)) {
              phase=event.phase;
              if (!slot.cancelling) mutation(this.db, 'phase').run(phase,runId);
            }
            if(!['network.state','network.request','device.target'].includes(event.kind))this.append(runId, event);
          } catch { diagnostic = 'Invalid runner event'; }
        });
        child.once('error', error => { diagnostic = error.message; });
        child.once('close', finish);
      };
      const begin = async () => {
        try {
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
          if(excluded.size===projects.length){ended='blocked';return finish(1);}
          if(slot.cancelling)return finish();
          if (sourceConversation) {
            slot.inputDir=mkdtempSync(join(tmpdir(),'testlab-wait-'));
            runnerEnv.TESTLAB_INPUT_DIR=slot.inputDir;
            if(grant) {
              slot.guard=await createWriteGuard({runId,environment,storageRoot:dirname(this.dir),targets:runnerEnv,dir:slot.inputDir,writeScope:grant,excluded});
              for(const platform of slot.guard.unavailable)excluded.add(platform);
              runnerEnv.TESTLAB_WRITE_SOCKET=slot.guard.path;
              if(slot.cancelling)return finish();
            }
          }
          if(slot.cancelling)return finish();
          if(excluded.size===projects.length){ended='blocked';return finish(1);}
          if (deviceIds.length) {
            runnerEnv.TESTLAB_DEVICE_SDK = deviceModule(this);
            const sdk=await import(runnerEnv.TESTLAB_DEVICE_SDK);
            runtime = await startRuntime(sdk);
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
    const job = {deviceIds, grant, host, launch, resolving:pending.length > 0};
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
        if (!this.waiting.delete(runId)) return;
        this.append(runId,{kind:'runner.error',phase:'preflight',message:error.message});
        this.finish(runId,'error');
        this.dispatch();
      });
    }
    this.dispatch();
    return startReceipt(runId, this.row(runId).state, false, purpose,series);
  }

  dispatch() {
    clearTimeout(this.queueTimer);
    this.queueTimer = null;
    const reserved = new Set();
    for (const [id, job] of this.waiting) {
      if (Number.isSafeInteger(job.host) && job.host > 1 && !alive(job.host) && !this.background()) {
        this.waiting.delete(id);
        this.finish(id,'cancelled');
        continue;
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
        this.waiting.delete(id);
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

  saveDiagnosis({runId, caseId, category, verified, inferred = [], missing = []}, sourceConversation) {
    this.row(runId);
    if (archived(this.db,runId)) throw Error("详细记录已清理");
    if (!['product','test','environment','data','flaky','unknown'].includes(category)) throw Error('无效的诊断分类');
    const sections = [verified, inferred, missing];
    if (sections.some(items => !Array.isArray(items) || items.length > 12 ||
        items.some(text => typeof text !== 'string' || !text.trim() || text.length > 1000)) ||
        sections.every(items => !items.length)) throw Error('诊断需要有效的证据或说明');
    if (caseId !== undefined && !this.report(runId).cases.some(item => item.caseId === caseId)) throw Error('用例不属于这次运行');
    const id = randomUUID();
    const body = {id, caseId, category, verified, inferred, missing, sourceConversation, at:new Date().toISOString()};
    mutation(this.db, 'diagnose').run(id, runId, JSON.stringify(body));
    this.changes.emit('team-sync',runId);
    return {id, runId};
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

  append(id, event) {
    if (event.kind==='user.wait') return this.inputEvent(id,event);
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
    const snapshot=this.progressCache.get(runId) ?? {
      cursor:0, cases:new Map(), active:new Map(), builds:new Map(), planned:0, plannedByProject:{}
    };
    for(const {seq,body} of this.db.prepare('SELECT seq,body FROM events WHERE run=? AND seq>? ORDER BY seq').iterate(runId,snapshot.cursor)){
      const e=JSON.parse(body);
      snapshot.cursor=seq;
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
    const {projects,grep,environment,source,purpose='regression',planTitle}=JSON.parse(row.params);
    const installed = source && {app:source.app,revision:source.revision,commit:source.commit,builds:[...snapshot.builds.values()]};
    const queuePosition=[...this.waiting.keys()].indexOf(runId)+1 || null;
    return {runId,state:row.state,nextSeq:cursor,progress:{planned,plannedByProject,phaseTitle,queuePosition,summary,cases,
      run:{runId,state:row.state,projects,environment,startedAt:row.started,purpose,title:runTitle({projects,grep,planTitle,purpose}),
        ...(installed && {source:installed})}}};
  }

  // Runner notifications are transient, scoped to one run and never part of a report.
  inputEvent(runId,event) {
    const slot=this.active.get(runId);
    if (!slot?.sourceConversation || slot.cancelling) return;
    const {caseId,attempt=0,stepId,kind}=event;
    if (kind==='user.wait') {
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
          (kind==='case.end' || item.stepId===stepId)))) slot.inputs.delete(key);
      }
      if (count===slot.inputs.size) return;
    } else return;
    this.changes.emit('input:'+runId);
  }

  async interactiveStatus(args,source,context) {
    const {runId,waitFor}=args;
    if (!context || !source) {
      return {value:waitFor==='progress' ? this.progress(runId) : await this.status(args)};
    }
    const active=()=>{
      const slot=this.active.get(runId);
      return slot?.sourceConversation===source && !slot.cancelling ? slot : undefined;
    };
    const identify=item=>runId+':'+item.token+':'+item.revision;
    const current=()=>[...(active()?.inputs?.values()??[])].filter(item=>item.deadlineAt>Date.now());
    const question=()=>{
      const item=current().find(item=>item.state!=='checking' && !context.handled?.includes(identify(item)));
      if (!item) return;
      return {id:identify(item),question:item.question,deadlineAt:item.deadlineAt,
        paused:item.state==='paused'};
    };
    if (!['progress','completion'].includes(waitFor)) return {value:await this.status(args)};
    const read=()=>waitFor==='progress'?this.progress(runId):this.status({...args,waitMs:0});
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
        ()=>!current().includes(item) || item.state!=='checking');
      return {value:{...await read(),userWait:current().includes(item)?item.state:'ended'}};
    }
    if (waitFor==='progress' || context.probe) return {value:await read(),input:question()};
    const previous=current().filter(item=>context.handled?.includes(identify(item)));
    if (previous.some(item=>item.state==='paused') && !question()) return {value:{...await read(),userWait:'paused'}};
    const untilExpiry=Math.max(0,Math.min(...previous.map(item=>item.deadlineAt))-Date.now());
    const waitMs=args.waitMs??30000;
    const wait=Number.isInteger(waitMs) && waitMs<=30000 ? Math.min(waitMs,untilExpiry) : waitMs;
    const value=await this.status({...args,waitMs:wait},()=>question() || previous.some(item=>!current().includes(item)));
    return {value,input:question()};
  }


  async status({ runId, afterSeq = 0, waitFor = 'events', waitMs = waitFor === 'completion' ? 30000 : 0 }, question) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw Error('Invalid cursor or wait');
    if (!['events','completion'].includes(waitFor)) throw Error('Invalid wait mode');
    const read = () => this.db.prepare('SELECT seq,at,body FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 100')
      .all(runId, afterSeq).map(({seq, at, body}) => {
        const event=JSON.parse(body);
        if(event.kind==='case.end')delete event.helpers;
        return {...event,seq,at};
      });
    const row = this.row(runId);
    const completion = waitFor === 'completion';
    if (waitMs && !terminal.has(row.state) && (completion || !read().length) && !question?.()) {
      const channel = completion ? 'complete:' + runId : runId;
      await new Promise((resolve,reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          this.changes.off(channel, done);
          if (question) this.changes.off('input:'+runId, check);
        };
        const done = () => { cleanup(); resolve(); };
        const check = () => {
          try { if (question()) done(); }
          catch (error) { cleanup(); reject(error); }
        };
        const timer = setTimeout(done, waitMs);
        this.changes.once(channel, done);
        if (question) this.changes.on('input:'+runId, check);
      });
    }
    if (completion) return {runId, state:this.row(runId).state};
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
    if (this.waiting.delete(id)) {
      this.finish(id,'cancelled');
      this.dispatch();
      return {state:'cancelled'};
    }
    const slot = this.active.get(id);
    if (!slot) throw Error('RUN_OWNED_BY_ANOTHER_RELAY');
    if (!slot.cancelling) {
      slot.cancelling = true;
      slot.controller?.abort();
      void slot.guard?.close();
      endCapture(this,id);
      mutation(this.db, 'cancel').run(id);
      const pid = slot.child?.pid;
      if (pid) {
        signalGroup(pid,'SIGINT');
        slot.timer = setTimeout(() => signalGroup(pid,'SIGKILL'), 30000);
      }
    }
    return { state: 'cancelling' };
  }
}


const screenshotReasons=new Set(['disabled','unavailable','limit','sensitive','oversize']);

// Pure reader shared with the offline sync command. It cannot become a writer,
// expire attachments, or mark another process's run as interrupted.
export function readReport(db,dir,runId,waiting=new Map(),queueReason=()=>null,checkingCompletion=false) {
  const row=db.prepare('SELECT * FROM runs WHERE id=?').get(runId);
  if (!row) throw Error('RUN_NOT_FOUND');
  if(archived(db,runId)) {
    const result=JSON.parse(db.prepare('SELECT body FROM events WHERE run=? ORDER BY seq LIMIT 1').get(runId).body);
    const params=JSON.parse(row.params);
    return {run:{runId,state:row.state,startedAt:row.started,endedAt:row.ended,projects:params.projects,
      title:runTitle(params),purpose:params.purpose??'regression',outcome:result.outcome,archived:true},
      summary:result.summary,counts:result.counts,cases:[],verification:[],errors:[],acceptance:{fullRegression:false,detailsExpired:true}};
  }
  const purged = new Map(db.prepare('SELECT id,expires FROM artifacts WHERE run=? AND bytes IS NULL').all(runId).map(row=>[row.id,row.expires]));
  const changes = ruleChanges(db,runId);
  const mark = check => changes.has(check?.rule) ? {...check,ruleChange:changes.get(check.rule)} : check;
  const cases = new Map(), errors = [], networkEvents=[];
  const builds=[],diagnostics=[],targets={};
  const screenshots={total:0,steps:0,cases:0,available:0,purged:0,reasons:{}};
  let planned=0, plannedByProject={}, phaseTitle=null, buildLog="";
  for (const event of db.prepare('SELECT body FROM events WHERE run=? ORDER BY seq').iterate(runId)) {
    const e = JSON.parse(event.body);
    if(e.kind==='network.request'||e.kind==='network.state')networkEvents.push(e);
    if(e.kind==='device.target'&&deviceEnv.has(e.platform)) {
      const {kind,platform,...data}=e;
      targets[platform]=data;
    }
    if (e.kind === 'source.diagnosis'||e.kind==='source.plan') diagnostics.push(e);
    if (e.kind === 'source.install') { const {kind,...receipt}=e; builds.push(receipt); }
    if (e.kind === 'run.begin') { planned=e.total; plannedByProject=e.plannedByProject ?? {}; }
    if (e.kind === 'run.phase') phaseTitle=e.title;
    if (e.kind === 'build.log') buildLog=(buildLog+e.text).slice(-16384);
    if (e.kind === 'runner.error') errors.push(e.message);
    if (!e.caseId) continue;
    if (!cases.has(e.caseId)) cases.set(e.caseId, { caseId: e.caseId, logicalCaseId:e.logicalCaseId || (e.file && e.title ? JSON.stringify([e.file,e.title]) : undefined), title: e.title, project: e.project, deviceLabel:e.deviceLabel, file: e.file, line: e.line, attempts: [] });
    const item = cases.get(e.caseId);
    if (e.kind === 'case.begin') {
      item.attempts.push({ atMs:e.atMs,steps: [], checks: [], observations: [] });
      if(Number.isSafeInteger(e.plannedSteps)&&e.plannedSteps>0)item.plannedSteps=e.plannedSteps;
      else delete item.plannedSteps;
    }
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
      Object.assign(attempt, { status: e.result, durationMs: e.durationMs, error: e.error });
      item.result = ({ unexpected: 'failed', expected: 'passed' })[e.outcome] ?? e.outcome;
    }
  }
  const summary = { total: cases.size, passed: 0, failed: 0, skipped: 0, flaky: 0, notRun: 0 };
  for (const item of cases.values()) summary[item.result ?? 'notRun']++;
  const html = join(dir, row.id, 'html', 'index.html');
  const htmlReport = terminal.has(row.state) && existsSync(html) ? { path: html, uri: pathToFileURL(html).href } : null;
  const params = JSON.parse(row.params);
  const network=correlate(cases,networkEvents);
  const {verification,acceptance}=assessRun(cases,checkingCompletion?{state:'passed'}:row,planned,errors,params,plannedByProject);
  const targetInfo=targetReport(params,targets,builds);
  const unverified=Object.entries(targetInfo.targets??{}).filter(([,t])=>t.requestedRevision&&!t.revisionVerified);
  if(unverified.length) {
    acceptance.unverifiedRevisions=unverified.map(([project])=>project);
    acceptance.fullRegression=false;
  }
  const queueIndex = [...waiting.keys()].indexOf(runId);
  if (queueIndex>=0) phaseTitle=queueReason(runId) ?? phaseTitle;
  const diagnoses = db.prepare('SELECT body FROM diagnoses WHERE run=? ORDER BY rowid').all(runId).map(row=>JSON.parse(row.body));
  const origin = db.prepare('SELECT conversation FROM run_origins WHERE run=?').get(runId);
  const source=params.source && {app:params.source.app,revision:params.source.revision,commit:params.source.commit,
    platforms:Object.fromEntries(Object.entries(params.source.platforms ?? {}).map(([key,{revision,commit}])=>[key,{revision,commit}])),builds,...(diagnostics.length&&{diagnostics})};
  const sourcePlan=db.prepare('SELECT plan FROM plan_origins WHERE run=?').get(runId)?.plan;
  const team=params.team && {version:params.team.version,digest:params.team.digest,flow:params.team.flow};
  return { ...(network&&{network}), ...(team && {team}), diagnoses, sourcePlan, sourceConversation:origin?.conversation, htmlReport, buildLog, planned, plannedByProject, phaseTitle, queuePosition:queueIndex < 0 ? null : queueIndex+1, run: { ...(kept(db,runId)&&{kept:true}), outcome:outcome(db,runId,row.state), ...(source && {source}), ...targetInfo, sourcePlan, planTitle:params.planTitle, purpose:params.purpose??'regression',requiredChecks:params.requiredChecks??[],requiredChecksByProject:params.requiredChecksByProject,title:runTitle(params), projects:params.projects, runId, state: row.state, startedAt: row.started, endedAt: row.ended, environment: JSON.parse(row.params).environment },
    summary, screenshots, verification, acceptance, cases: [...cases.values()], errors };
}
