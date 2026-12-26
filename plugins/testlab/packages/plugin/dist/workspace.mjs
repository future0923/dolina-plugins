import {catalog,delivery,selections,usesTestData} from './catalog.mjs';
import {launchOptions} from './run-targets.mjs';
import {experience} from './project-lessons.mjs';
import {guardTeam,teamOverview} from './mysql-team.mjs';
import {writePrivate} from './team.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {ruleChanges} from './rules.mjs';
import { fleet } from './fleet.mjs';
import { deviceList } from './devices.mjs';
import { deviceVersion } from './agent-device.mjs';

// Only the dashboard reads this projection. Evidence and attachments stay in the report.
export function history(service) {
  const runs = service.list('regression').filter(run=>run.purpose!=='debug');
  const query = service.db.prepare(`SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind') IN ('case.begin','case.end','check') ORDER BY seq`);
  const ruleMap = new Map();
  for (const run of runs) {
    const changes = ruleChanges(service.db,run.runId);
    const cases = new Map();
    for (const {body} of query.iterate(run.runId)) {
      const event = JSON.parse(body);
      if (event.kind === 'case.begin') {
        cases.set(event.caseId,{project:event.project,title:event.title,status:'running',checks:[]});
        continue;
      }
      const item = cases.get(event.caseId);
      if (!item) continue;
      if (event.kind === 'case.end') item.status = ({expected:'passed',unexpected:'failed'})[event.outcome] ?? event.outcome;
      if (event.kind === 'check' && event.data?.rule) item.checks.push(event.data);
    }
    run.platforms = run.projects.map(name => ({name, results:[], passed:0, failed:0, total:0}));
    run.flaky = [];
    for (const [id,item] of cases) {
      const platform = run.platforms.find(p => p.name === item.project);
      if (platform) {
        platform.total++;
        if (platform.results.length < 24) platform.results.push(item.status);
        if (item.status === 'passed' || item.status === 'flaky') platform.passed++;
        else if (item.status === 'failed') platform.failed++;
      }
      if (item.status === 'flaky') run.flaky.push(item.title);
      for (const check of item.checks) {
        let rule = ruleMap.get(check.rule);
        if (!rule) { rule = {id:check.rule, title:check.label, change:changes.get(check.rule), cases:new Set(), platforms:{}, history:new Map()}; ruleMap.set(check.rule,rule); }
        rule.cases.add(id);
        const passed = isDeepStrictEqual(check.actual,check.expected);
        const current = rule.platforms[item.project];
        if (!current || current.run === run.runId && !passed) rule.platforms[item.project] = {run:run.runId,passed};
        if (rule.history.has(run.runId) || rule.history.size<10) rule.history.set(run.runId,(rule.history.get(run.runId) ?? true) && passed);
      }
    }
  }
  return {runs,rules:Array.from(ruleMap.values(),r=>({...r,cases:r.cases.size,history:[...r.history.values()].reverse()}))};
}

// The service owns one project. A login, logout or checkout replacement must
// never reuse projections from another working copy, even in the same process.
const snapshots = new WeakMap();
const ttl = 30_000;
// A cached overview must not reintroduce a deleted or superseded practice.
export function invalidateExperience(service) {
  const cache=snapshots.get(service);
  if(cache)delete cache.experience;
}
function snapshot(service) {
  let cache=snapshots.get(service);
  if (!cache || cache.storageRevision!==service.storageRevision || cache.team!==service.team || cache.directory!==service.tests) {
    cache={storageRevision:service.storageRevision,team:service.team,directory:service.tests};
    snapshots.set(service,cache);
  }
  return cache;
}

// The host serializes reads on one MCP transport. Never occupy that
// transport while Xcode checks a paired phone or captures a simulator.
function inventory(service,refresh,poll=false) {
  const owner=snapshot(service);
  let scan=service.workspaceInventory;
  if(scan?.owner&&scan.owner!==owner)scan=undefined;
  if(scan)scan.owner??=owner;
  // A poll collects a request, even if the client was asleep past the TTL.
  // Only a new request should expire an unread result and start another scan.
  if(poll&&!refresh&&scan?.unread)return scan;
  if (!scan || (!scan.pending && (refresh || Date.now()-scan.at>=ttl))) {
    const {last,lastAt}=scan??{};
    scan={at:Date.now(),owner,...(last&&Date.now()-lastAt<ttl&&{last,lastAt})};
    service.workspaceInventory=scan;
  }
  return scan;
}

// Dashboard only. A hung external tool must not consume the desktop's entire
// polling window. Stop the child and discard any answer that arrives late.
// Use fixed stage names and aggregate times, never paths, device IDs or output.
function fleetTimer() {
  const start=performance.now(), stages={};
  async function stage(name,work,limit) {
    const at=performance.now(), budget=Math.min(limit,10_000-(at-start));
    const info=stages[name]??={count:0,maxMs:0,timeouts:0,failed:0};
    const controller=new AbortController();
    let timer;
    info.count++;
    try {
      if(budget<=0)throw new DOMException('设备检测超时','TimeoutError');
      const timeout=new Promise((_,reject)=>{
        timer=setTimeout(()=>{
          reject(new DOMException('设备检测超时','TimeoutError'));
          controller.abort();
        },budget);
      });
      return await Promise.race([work(controller.signal),timeout]);
    } catch(error) {
      if(error.name==='TimeoutError'||error.killed)info.timeouts++;
      else info.failed++;
      throw error;
    } finally {
      clearTimeout(timer);
      info.maxMs=Math.max(info.maxMs,Math.round(performance.now()-at));
    }
  }
  return {stage,summary:()=>({durationMs:Math.round(performance.now()-start),stages})};
}

function readFleet(service,scan) {
  if (!scan.pending) {
    const timer=fleetTimer();
    scan.error=undefined;
    scan.value??=deviceList({stage:timer.stage});
    const current=()=>service.workspaceInventory===scan&&(!scan.owner||snapshot(service)===scan.owner);
    scan.pending=timer.stage('inventory',()=>scan.value,7000).then(data=>{
      if(!current())throw Error('工作副本或设备已切换');
      return fleet(service,data,{stage:timer.stage,current});
    }).then(data=>{
      scan.last={...data,fleetTiming:timer.summary()};
      scan.lastAt=Date.now();
      return scan.last;
    }).finally(()=>{scan.pending=undefined;});
  }
  return scan.pending;
}

function deviceSection(service,refresh,poll) {
  const scan=inventory(service,refresh,poll);
  if (poll && scan.error) {
    service.workspaceInventory=undefined;
    throw scan.error;
  }
  if (poll && !scan.pending && scan.last && scan.value) {
    scan.unread=false;
    const ageMs=Math.max(0,Date.now()-scan.at);
    return {...scan.last,fleetTiming:{...scan.last.fleetTiming,ageMs,stale:ageMs>=ttl}};
  }
  scan.unread=true;
  if (!scan.pending)readFleet(service,scan).catch(error=>{scan.error=error;});
  return {pending:true};
}

const transient = new Set([
  'PROTOCOL_CONNECTION_LOST','ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE',
  'EHOSTUNREACH','ENETUNREACH','EAI_AGAIN','ER_CON_COUNT_ERROR',
]);
const sections = new Set(['open','overview','experience','cases','devices','deviceStatus','launchOptions']);

// Keep one local diagnostic for a failed read. Never persist the driver message,
// SQL, addresses, arguments or credentials, even if the original error contains them.
function noteFailure(service,section,stage,error,attempt) {
  if (!service.paths) return;
  const code=transient.has(error.mysqlCode) ? error.mysqlCode :
    error.message==='请先登录 Test Lab' ? 'LOGIN_REQUIRED' :
    error.mysqlCode ? 'MYSQL_ERROR' : error.code==='ERR_SQLITE_ERROR' ? 'SQLITE_ERROR' : 'READ_ERROR';
  try {
    writePrivate(service.paths.dir,'workspace-read.json',{
      at:new Date().toISOString(),section:sections.has(section)?section:'full',stage,code,attempt,
    });
  } catch { /* A diagnostic must not change the outcome of the read. */ }
}

export function readErrorCode(error) {
  if (!transient.has(error.mysqlCode)) return;
  return error.mysqlCode==='ER_CON_COUNT_ERROR' ? 'busy' : 'team_database';
}

// Only workspace reads can be replayed. Recheck authorization before each read,
// even on a cache hit. Never continue a retry under a different team.
export async function readWorkspace(service,args,managed=false) {
  const team=service.team;
  const start=performance.now();
  // Dolina owns the page lifetime and retry schedule. Do not multiply
  // attempts. Keep the short compatibility retry for older MCP clients.
  const waits=managed ? [] : [150,450];
  for (let attempt=0;;attempt++) {
    let stage='verify';
    try {
      if (team!==service.team) throw Error('工作副本已切换');
      await guardTeam(service);
      if (team!==service.team || service.switching) throw Error('工作副本已切换');
      stage='snapshot';
      if (args.section==='launchOptions') {
        if (!managed || args.runId!==undefined) throw Error('请从用例列表打开运行窗口');
        const directory=service.tests;
        const options=await launchOptions(service,selections(service),args.catalogKey,args.refresh===false);
        if (service.switching || team!==service.team || directory!==service.tests) throw Error('工作副本已切换');
        return {...options,testData:usesTestData(service,args.catalogKey)};
      }
      if (args.catalogKey!==undefined || args.runId!==undefined) return {delivery:delivery(service,args)};
      return await workspace(service,args);
    } catch (error) {
      noteFailure(service,args.section,stage,error,attempt+1);
      if (!transient.has(error.mysqlCode) || attempt>=waits.length ||
          performance.now()-start>1500 || service.switching || team!==service.team) throw error;
      await delay(waits[attempt]);
    }
  }
}

export async function workspace(service, {refresh=false,section}={}) {
  const cache=snapshot(service);
  const team=service.team;
  if (section==='devices'||section==='deviceStatus') {
    return deviceSection(service,refresh,section==='deviceStatus');
  }
  if (section==='experience') {
    cache.experience=experience(service);
    return {experience:cache.experience};
  }
  const auth=team?.auth();
  const mysql=!!auth?.mysql,teamProject=auth?.project;
  if (section==='cases') {
    const teamCases=mysql ? await teamOverview(service) : undefined;
    if (team!==service.team) throw Error('工作副本已切换');
    return {teamCases};
  }
  const driver=deviceVersion(service);
  const info={label:'testlabd', ...(driver && {detail:`agent-device ${driver}`})};
  if (section==='open'||section==='overview') {
    // Runs and the rule matrix are projections of the very same event scan.
    // No subprocess or remote case query is on this path.
    const cached=section==='open' && !!cache.history && Date.now()-cache.at<ttl;
    if (!cached) {
      cache.history=history(service);
      cache.at=Date.now();
    }
    const inventory=service.workspaceInventory;
    const recent=inventory?.owner===cache && Date.now()-inventory.lastAt<ttl ? inventory.last : undefined;
    return {...cache.history,...catalog(service,{definitions:true}),...recent,experience:cache.experience,service:info,
      split:true,cached,mysql,teamProject,hasDevices:!!recent,hasExperience:!!cache.experience};
  }
  if (section!==undefined) throw Error('未知的工作区分区');
  // Keep the complete response for existing MCP callers.
  const [data,teamCases]=await Promise.all([readFleet(service,inventory(service,refresh)),
    mysql ? teamOverview(service) : undefined]);
  if (team!==service.team) throw Error('工作副本已切换');
  return {mysql,teamProject,experience:experience(service),teamCases,...catalog(service,{definitions:true}),...history(service),...data,service:info};
}
