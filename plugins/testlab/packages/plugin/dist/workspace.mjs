import {randomUUID} from 'node:crypto';
import {catalog,delivery,selections,usesTestData} from './catalog.mjs';
import {launchOptions} from './run-targets.mjs';
import {experience} from './project-lessons.mjs';
import {guardTeam,teamOverview} from './mysql-team.mjs';
import {writePrivate} from './team.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {ruleChanges} from './rules.mjs';
import { fleet } from './fleet.mjs';
import { deviceList, usbPhoneHints, matchesUsbPhone, watchAndroid } from './devices.mjs';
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
    cache={fleetScope:randomUUID(),storageRevision:service.storageRevision,team:service.team,directory:service.tests};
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
    scan={at:Date.now(),owner,...(last&&Date.now()-lastAt<ttl&&{last,lastAt,raw:scan.raw})};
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

// A dashboard subscription lives only while the visible device tab is reading.
// ADB changes invalidate the Android projection immediately. Periodic probes
// cover unpaired USB devices, iOS, AVDs and a missing/restarted ADB server.
const listeners=new WeakMap();
function observe(service) {
  let item=listeners.get(service);
  if(!item) {
    item={dirty:false,epoch:0};
    item.close=(service.watchAndroid??watchAndroid)(()=>{item.dirty=true;item.epoch++;});
    listeners.set(service,item);
  }
  clearTimeout(item.idle);
  item.idle=setTimeout(()=>{
    item.close();
    listeners.delete(service);
  },15000);
  item.idle.unref?.();
  return item;
}

export function getConnectionEpoch(service) {return observe(service).epoch;}

function combine(parts) {
  const rows=parts.filter(Boolean);
  const field=key=>rows.flatMap(p=>p[key]??[]);
  return {devices:field('devices'),issues:field('issues'),candidates:field('candidates'),reset:rows[0]?.reset};
}

function readFleet(service,scan,androidOnly=false) {
  if (scan.pending)return scan.pending;
  const timer=fleetTimer();
  const current=()=>service.workspaceInventory===scan&&(!scan.owner||snapshot(service)===scan.owner);
  const check=()=>{if(!current())throw Error('工作副本或设备已切换');};
  scan.error=undefined;
  scan.partial=undefined;
  const finish=data=>{
    check();
    scan.last={...data,fleetTiming:timer.summary()};
    scan.lastAt=Date.now();
    return scan.last;
  };
  if(scan.value) {
    // Existing callers may already have started an inventory read.
    scan.pending=timer.stage('inventory',()=>scan.value,7000).then(data=>{
      check();
      return fleet(service,data,{stage:timer.stage,current});
    }).then(finish);
  } else {
    const previous=scan.last;
    // The raw list is also consumed by non-watching clients. Keep the whole
    // inventory, including the last Android authorization update, in that cache.
    const raw=androidOnly?{ios:scan.raw.ios}:{};
    const completed=new Set();
    const platforms=androidOnly?['android']:['android','ios'];
    const other=platform=>previous&&Object.fromEntries(['devices','candidates','issues'].map(k=>
      [k,(previous[k]??[]).filter(d=>d.platform===platform)]));
    const requestFor=platform=>timer.stage('inventory',
      ()=>(service.deviceList??deviceList)({platforms:[platform],stage:timer.stage}),7000)
      .catch(error=>{
        if(error.name!=='TimeoutError')throw error;
        return {devices:[],issues:[{platform,message:'设备检测超时，请重新检测'}]};
      });
    const requests=platforms.map(requestFor);
    scan.value=Promise.all(requests).then(rows=>combine(androidOnly?[...rows,raw.ios]:rows));
    scan.value.catch(()=>{}); // A failed platform is reported by the projection below.
    const parts={};
    if(androidOnly)parts.ios=other('ios');
    const joined=()=>combine([parts.android??other('android'),parts.ios??other('ios')]);
    async function project(platform,request) {
      const data=await request;
      check();
      const hints=platform==='android'
        ?timer.stage('usb',signal=>(service.usbPhoneHints??usbPhoneHints)(data.devices,signal),1800).catch(()=>[])
        :Promise.resolve([]);
      const part=await fleet(service,data,{stage:timer.stage,current,platform});
      check();
      raw[platform]=data;
      const publish=()=>{
        completed.add(platform);
        parts[platform]=part;
        scan.partial={...joined(),platforms:[...completed]};
      };
      // ADB cannot see USB-only phones. Do not drop them on every poll
      // while the slower USB reader is still running.
      const defer=platform==='android'&&(parts.android??previous)?.devices.some(d=>d.state==='no-adb');
      if(!defer)publish();
      const missing=await hints;
      check();
      if(missing.length) {
        const hidden=service.db.prepare("SELECT name FROM runtime_options WHERE name GLOB 'deviceHidden:android:*' AND value=1").all()
          .map(({name})=>({platform:'android',kind:'device',id:name.slice('deviceHidden:android:'.length)}));
        for(const d of missing) {
          if(hidden.some(phone=>matchesUsbPhone(d,phone)))continue;
          const known=part.devices.findIndex(phone=>matchesUsbPhone(d,phone));
          const hint={...d,note:d.hint,os:'Android'};
          if(known<0)part.devices.push(hint);
          else if(part.devices[known].state==='offline')part.devices[known]={...hint,id:part.devices[known].id};
        }
      }
      if(defer||missing.length)publish();
    }
    // Android may be authorized or unplugged while Xcode is still
    // enumerating. Refresh only this side, serially, within the same budget.
    let updating;
    const initial=requests.map((request,i)=>project(platforms[i],request));
    scan.refreshAndroid=()=>{
      if(!parts.android||updating||timer.summary().durationMs>7000)return false;
      updating=initial[0].then(()=>project('android',requestFor('android')))
        .catch(error=>{scan.error=error;}).finally(()=>{updating=undefined;});
      return true;
    };
    scan.pending=Promise.all(initial).then(async()=>{
      scan.refreshAndroid=undefined;
      await updating;
      if(scan.error)throw scan.error;
      check();
      scan.raw=raw;
      scan.value=Promise.resolve(combine([raw.android,raw.ios]));
      return finish(joined());
    });
  }
  scan.pending=scan.pending.finally(()=>{scan.pending=undefined;});
  return scan.pending;
}

function deviceSection(service,refresh,poll,watch) {
  const subscription=watch&&observe(service);
  const previous=service.workspaceInventory;
  let androidOnly=false;
  if(subscription&&!poll&&!refresh&&previous?.owner===snapshot(service)&&previous.last&&!previous.pending) {
    if(!previous.error&&Date.now()-(previous.fullAt??previous.at)<5000) {
      if(!subscription.dirty)return {unchanged:true};
      androidOnly=!!previous.raw?.ios&&Date.now()-previous.lastAt<ttl;
    }
    refresh=true;
  }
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
  if(subscription&&subscription.dirty&&scan.pending&&scan.refreshAndroid?.())subscription.dirty=false;
  if (!scan.pending) {
    if(subscription)subscription.dirty=false;
    if(androidOnly&&!scan.raw?.ios)androidOnly=false;
    if(androidOnly)scan.fullAt=previous.fullAt??previous.at;
    readFleet(service,scan,androidOnly).catch(error=>{scan.error=error;});
  }
  if(watch&&scan.partial&&scan.delivered!==scan.partial) {
    scan.delivered=scan.partial;
    return {...scan.partial,pending:true,partial:true};
  }
  return {pending:true};
}

const transient = new Set([
  'PROTOCOL_CONNECTION_LOST','ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE',
  'EHOSTUNREACH','ENETUNREACH','EAI_AGAIN','ER_CON_COUNT_ERROR',
]);
export const agentSections = ['open','overview','devices','deviceStatus','cases','special'];
const sections = new Set([...agentSections,'experience','launchOptions']);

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
      if (!managed && args.section==='experience')
        throw Error('section=experience 仅供桌面查看。请用 project_inspect 的 lessons 按当前任务检索经验。');
      if (args.section==='launchOptions') {
        if (!managed) throw Error('section=launchOptions 仅供桌面运行窗口使用。请用 section=overview 核对用例，另用 device_list 和 app_check 核对设备与应用。');
        if (args.runId!==undefined) throw Error('请从用例列表打开运行窗口');
        const directory=service.tests;
        const options=await launchOptions(service,()=>selections(service),args.catalogKey,args.refresh===false,{
          platform:args.platform,watch:args.watch,epoch:args.watch&&args.platform==='android'?getConnectionEpoch(service):undefined,
        });
        if (service.switching || team!==service.team || directory!==service.tests) throw Error('工作副本已切换');
        if(options.unchanged||(options.checking&&args.platform&&args.platform!=='all'))return options;
        return {...options,testData:usesTestData(service,args.catalogKey)};
      }
      if (args.catalogKey!==undefined || args.runId!==undefined) return {delivery:delivery(service,args)};
      return await workspace(service,{...args,watch:managed&&args.watch===true});
    } catch (error) {
      noteFailure(service,args.section,stage,error,attempt+1);
      if (!transient.has(error.mysqlCode) || attempt>=waits.length ||
          performance.now()-start>1500 || service.switching || team!==service.team) throw error;
      await delay(waits[attempt]);
    }
  }
}

export async function workspace(service, {refresh=false,section,watch=false}={}) {
  if(section==='special')return catalog(service,{definitions:true,special:true});
  const cache=snapshot(service);
  const team=service.team;
  if (section==='devices'||section==='deviceStatus') {
    return deviceSection(service,refresh,section==='deviceStatus',watch);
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
      split:true,fleetScope:cache.fleetScope,cached,mysql,teamProject,hasDevices:!!recent,hasExperience:!!cache.experience};
  }
  if (section!==undefined) throw Error('未知的工作区分区');
  // Keep the complete response for existing MCP callers.
  const [data,teamCases]=await Promise.all([readFleet(service,inventory(service,refresh)),
    mysql ? teamOverview(service) : undefined]);
  if (team!==service.team) throw Error('工作副本已切换');
  return {mysql,teamProject,experience:experience(service),teamCases,...catalog(service,{definitions:true}),...history(service),...data,service:info};
}
