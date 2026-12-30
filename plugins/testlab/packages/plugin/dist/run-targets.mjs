import {usbPhoneHints,matchesUsbPhone} from './devices.mjs';
import {ensureAndroidScreen} from './android-screen.mjs';
import {blockedPhones,discoverDevices,inventory,probeInstallation,requireInstalled,targetApp,validApp} from './readiness.mjs';
import {iosDriver} from './ios-driver.mjs';
import {lockDevice} from './device-lock.mjs';
import {platformLabels} from './source-config.mjs';

export const deviceEnv=new Map([['ios','TESTLAB_IOS_UDID'],['android','TESTLAB_ANDROID_SERIAL']]);
// ADB falls back to the transport id when model: is absent. Project metadata
// can also contain a serial, path or credential in place of a display name.
export function safeDeviceLabel(value,ids=[]) {
  if(typeof value!=='string')return;
  const label=value.trim();
  if(!label||label.length>80||/^(ios|android)$/i.test(label)||
     /[\p{C}@/\\:=]|password|passwd|token|secret|credential|authorization|cookie|api.?key|bearer|验证码|密码|口令|emulator-\d+|\d{11}|[a-f0-9-]{20}|[\w-]{32}/iu.test(label))return;
  if(ids.some(id=>typeof id==='string'&&id&&(id===label||(id.length>=4&&label.toLowerCase().includes(id.toLowerCase())))))return;
  return label;
}

function deviceDisplay(found) {
  if(!found)return {};
  let model=found.name;
  if(found.platform==='ios') {
    // A paired phone's user-assigned name often identifies its owner.
    const type=found.deviceType?.replace(/^com\.apple\.CoreSimulator\.SimDeviceType\./,'').replaceAll('-',' ');
    model=found.kind==='device'?found.marketingName:type??found.name?.replace(/^Test Lab · (.*) · [0-9a-f]{6}$/i,'$1');
    if(!model&&/^i(?:Phone|Pad)(?: \d+[a-z]?| Pro| Max| Plus| SE| mini| Air)*$/.test(found.name))model=found.name;
  }
  const deviceLabel=safeDeviceLabel(model,[found.id,found.serial]);
  return {deviceKind:found.kind,...(deviceLabel&&{deviceLabel})};
}

// Device events are service-owned. A follow-up driver snapshot can omit
// fields, but a different target must never inherit the original identity.
export function recordTarget(targets,{kind,platform,...data}) {
  if(!deviceEnv.has(platform))return;
  const previous=targets[platform];
  // Carry only presentation fields. Installation and verification state
  // must still come from the latest observation.
  targets[platform]=previous?.device&&previous.device===data.device
    ? {...caseDevice({project:platform},targets),...data}:data;
}

export function caseDevice({project,deviceLabel},targets={}) {
  if(!deviceEnv.has(project))return {};
  const target=targets[project];
  const ids=Object.values(targets).map(t=>t.device);
  const label=safeDeviceLabel(deviceLabel,ids)??safeDeviceLabel(target?.deviceLabel,ids);
  const kind=target?.deviceKind;
  return {...(label&&{deviceLabel:label}),
    ...((kind==='device'||kind===(project==='ios'?'simulator':'emulator'))&&{deviceKind:kind})};
}

const validDevice=(platform,id)=>typeof id==='string'&&(platform==='ios'?
  /^[A-Fa-f0-9-]{20,48}$/:/^[A-Za-z0-9_\[][A-Za-z0-9_.:\[\]-]{0,159}$/).test(id);
const appKey=platform=>'TESTLAB_'+platform.toUpperCase()+'_APP_ID';
const registered=(service,platform,id)=>{
  const row=service.db.prepare('SELECT model FROM devices WHERE key=?').get(platform+':'+id);
  if(!row)throw Error('DEVICE_UNREGISTERED · 未发现 '+platformLabels[platform]+' 设备，请核对连接和调试授权');
  return JSON.parse(row.model);
};

export function targetOptions({mobile,appId,appIds,iosDevice,androidDevice,planId,source}) {
  if(appId!==undefined&&(!validApp(appId)||appIds!==undefined||source!==undefined||mobile.length!==1))
    throw Error('appId 仅适用于一个移动平台的已装应用回归，不可与 appIds 或 source 混用');
  const options={...(appId&&{appId})};
  if(appIds!==undefined) {
    if(!mobile.length||!appIds||typeof appIds!=='object'||Array.isArray(appIds)||source!==undefined||
      Object.keys(appIds).length!==mobile.length||mobile.some(p=>!Object.hasOwn(appIds,p)||!validApp(appIds[p])))
      throw Error('appIds 须完整对应已选移动平台，且不可与 source 混用');
    options.appIds=Object.fromEntries([...mobile].sort().map(p=>[p,appIds[p]]));
  }
  for(const [platform,id] of Object.entries({ios:iosDevice,android:androidDevice})) {
    if(id===undefined)continue;
    if(planId||!mobile.includes(platform)||!validDevice(platform,id))throw Error('指定的 '+platformLabels[platform]+' 设备无效');
    options[platform+'Device']=id;
  }
  return options;
}

// Only service-confirmed, explicitly requested device/app pairs qualify.
// Display suggestions and legacy exact-snapshot reuse use the same evidence.
const verifiedTargets=`
      FROM runs r JOIN events e ON e.run=r.id
      WHERE r.state IN ('passed','failed')
        AND json_extract(r.params,'$.team.scope') IS ?
        AND json_extract(r.params,'$.previous') IS NULL AND json_extract(r.params,'$.repair') IS NULL
        AND json_extract(e.body,'$.kind')='device.target' AND json_extract(e.body,'$.platform')=?
        AND json_extract(e.body,'$.device')=json_extract(r.params,?)
        AND json_extract(e.body,'$.appId')=coalesce(json_extract(r.params,?),json_extract(r.params,'$.appId'))
        AND json_extract(e.body,'$.state')='installed'
        AND (json_extract(e.body,'$.driver') IS NULL OR json_extract(e.body,'$.snapshot')='verified')`;
const targetArgs=(service,platform)=>[service.team?.scope??null,platform,'$.'+platform+'Device','$.appIds.'+platform];

// A catalog button may reuse an explicit, verified selection for this exact
// local suite. Registration, a connected phone, or an inherited shell variable
// alone never nominates a physical device. Do not write device ids to a flow.
export function catalogTargets(service,mobile,catalogKey,environment) {
  const options={appIds:{}};
  const candidates=service.db.prepare(`
    SELECT DISTINCT json_extract(e.body,'$.device') device,json_extract(e.body,'$.appId') app
      ${verifiedTargets}
        AND json_extract(r.params,'$.catalogKey')=? AND json_extract(r.params,'$.environment')=?
      LIMIT 2`);
  for(const platform of mobile) {
    const key=platform+'Device';
    const choices=candidates.all(...targetArgs(service,platform),catalogKey,environment);
    const label=platformLabels[platform];
    if(choices.length>1)
      throw Error('DEVICE_NOT_SELECTED · '+label+' 有多个已验证的设备或应用，请在会话里明确指定本次目标');
    if(!choices.length) {
      if(service.db.prepare("SELECT 1 FROM devices WHERE json_extract(model,'$.platform')=? AND json_extract(model,'$.kind')='device'").get(platform))
        throw Error('DEVICE_NOT_SELECTED · 请先在会话里为这条用例指定 '+label+' 设备和应用并验证，再从列表运行');
      continue;
    }
    const [{device,app}]=choices;
    if(!validDevice(platform,device)||!validApp(app))throw Error('DEVICE_NOT_SELECTED · 请重新核对 '+label+' 设备和应用');
    options[key]=device;
    options.appIds[platform]=app;
  }
  return options;
}

// Compatibility for non-incremental dialogs. New interactive reads below
// always scan on open, independently of cached dashboard projections.
// Neither run preflight nor the user's historical selection uses this cache.
const dialogs=new WeakMap();
const dialogTTL=10_000;
function dialogInventory(service,devices) {
  const {team,tests,workspaceInventory:scan,inventory:read,probeInstallation:probe}=service;
  const signature=JSON.stringify([team?.scope,tests,devices.map(d=>[d.key,d.kind])]);
  const cache=dialogs.get(service);
  const now=Date.now();
  if(cache?.signature===signature&&cache.team===team&&cache.scan===scan&&cache.read===read&&
    cache.probe===probe&&now-cache.at<dialogTTL)return cache;
  const options=devices.every(d=>d.kind==='simulator'||d.kind==='emulator')
    ? {simulatorPlatforms:[...new Set(devices.map(d=>d.platform))]}:undefined;
  const shared=!read&&scan?.value&&!scan.error&&now-scan.at<dialogTTL;
  const live=(read??inventory)(options,shared?scan.value:undefined);
  const next={signature,team,scan,read,probe,at:shared?scan.at:now,live,apps:new Map()};
  dialogs.set(service,next);
  return next;
}

// The host serializes reads on a single transport. Start a fresh job per
// platform, return promptly and collect it without holding up the other OS.
// Never place application details from one project or team in another.
const jobs=new WeakMap();
function platformOptions(service,entries,catalogKey,poll,{platform,watch,epoch}) {
  const {team,tests,db}=service;
  let pending=jobs.get(service);
  if(!pending)jobs.set(service,pending=new Map());
  const key=JSON.stringify([catalogKey,platform]);
  let item=pending.get(key);
  if(item&&(item.team!==team||item.tests!==tests||item.db!==db))item=undefined;
  const now=Date.now();
  const collect=poll&&item&&now-item.at<45_000;
  // A watch collects the same job until a transport changes. Periodic
  // inventory checks also catch USB-only or iOS phones without ADB events.
  if(collect&&watch&&item.result&&item.epoch===epoch&&now-item.at<(platform==='android'?4000:7000))
    return {unchanged:true,environment:'',targets:[]};
  if(!collect||(watch&&item.result)) {
    const previous=collect&&watch&&item.epoch===epoch?item:undefined;
    const list=typeof entries==='function'?entries():entries;
    const flow=list.find(e=>e.catalogKey===catalogKey)?.flow;
    if(!deviceEnv.has(platform)||!flow?.projects.includes(platform))throw Error('用例已变化，请刷新用例后重新选择');
    pending.delete(key);
    if(pending.size>=16)pending.delete(pending.keys().next().value);
    item={team,tests,db,at:now,epoch};
    pending.set(key,item);
    readLaunch(service,list,catalogKey,false,platform,item,previous).then(
      result=>{item.result=result;},error=>{item.error=error;});
  }
  if(item.error)throw item.error;
  return item.result??{checking:true,environment:'',targets:[]};
}

export async function launchOptions(service,entries,catalogKey,quick=false,request={}) {
  const {platform}=request;
  if(platform!==undefined&&platform!=='all')
    return platformOptions(service,entries,catalogKey,quick,request);
  return readLaunch(service,typeof entries==='function'?entries():entries,catalogKey,quick,platform);
}

// A catalogKey changes with *any* suite edit. The dialog can suggest a pair
// across snapshots, but starting still requires the current key and explicit
// choices. For receipts predating catalogId, require an unambiguous selector.
async function readLaunch(service,entries,catalogKey,quick,scope,item,previous) {
  const flow=entries.find(e=>e.catalogKey===catalogKey)?.flow;
  if(!flow)throw Error('用例已变化，请刷新用例后重新选择');
  const platforms=flow.projects.filter(p=>deviceEnv.has(p));
  if(!platforms.length)return {environment:'local',targets:[]};
  const legacy=entries.filter(({flow:f})=>f.title===flow.title&&f.file===flow.file&&f.grep===flow.grep).length===1;
  const query=service.db.prepare(`
    SELECT r.rowid seq, json_extract(r.params,'$.environment') environment,
      json_extract(e.body,'$.device') device, json_extract(e.body,'$.appId') appId,
      json_extract(r.params,'$.catalogKey') key,
      coalesce(json_extract(r.params,'$.catalogId'),json_extract(r.params,'$.team.flow')) flowId,
      json_extract(r.params,'$.planTitle') title, json_extract(r.params,'$.grep') grep, json_extract(r.params,'$.file') file
      ${verifiedTargets}
      ORDER BY r.rowid DESC`);
  let latest;
  const history=new Map();
  for(const platform of platforms) {
    const rows=[];
    for(const row of query.iterate(...targetArgs(service,platform))) {
      if(!validDevice(platform,row.device)||!validApp(row.appId))continue;
      row.same=row.key===catalogKey || (row.flowId ? row.flowId===flow.id :
        !!row.key && legacy && row.title===flow.title && row.grep===(flow.grep??null) && row.file===(flow.file??null));
      if(row.same&&(!latest||row.seq>latest.seq))latest=row;
      rows.push(row);
    }
    history.set(platform,rows);
  }
  const environment=latest?.environment??'local';
  // Determine the environment from the whole case, even when only one OS
  // is refreshing. A platform's earlier run cannot change its companion.
  const incremental=scope!==undefined;
  let live;
  if(incremental&&!quick)live=await discoverDevices(service,scope==='all'?undefined:scope);
  const devices=service.db.prepare('SELECT key,model FROM devices ORDER BY key').all()
    .map(({key,model})=>({...JSON.parse(model),key}))
    .filter(d=>(!incremental||scope==='all'||scope===d.platform)&&history.has(d.platform)&&validDevice(d.platform,d.id)&&d.key===d.platform+':'+d.id);
  if(live)devices.push(...blockedPhones(live,devices).filter(d=>history.has(d.platform)));
  // USB evidence may explain a missing phone but cannot select one. Probe
  // concurrently with app checks. Host identity is matched only in memory.
  const usb=scope==='android'&&!quick&&(!service.inventory||service.usbPhoneHints)
    ? (service.usbPhoneHints??usbPhoneHints)(live.devices,AbortSignal.timeout(1800)).catch(()=>[])
    : [];
  if(item)item.snapshot=JSON.stringify([environment,live,devices,
    [...history].map(([platform,rows])=>[platform,rows[0]?.seq])]);
  if(!devices.length&&!incremental)return {environment,targets:[]};
  const cache=quick?undefined:incremental?{apps:new Map()}:dialogInventory(service,devices);
  try {live??=await cache?.live;}
  catch(error) {
    if(dialogs.get(service)===cache)dialogs.delete(service);
    throw error;
  }
  const sameInventory=previous&&previous.snapshot===item.snapshot;
  const groups=sameInventory?previous.groups:await Promise.all(devices.map(async model=>{
    const {platform,id:device,kind}=model;
    const found=live?.devices.find(d=>d.id===device&&d.platform===platform&&d.kind===kind);
    const physical=kind==='device';
    // Keep the local registration label across both reads. A paired phone
    // can have a model-shaped nickname different from its hardware model.
    // Run evidence still uses the verified hardware, never the nickname.
    const name=deviceDisplay(model).deviceLabel??deviceDisplay(found).deviceLabel??
      platformLabels[platform]+(physical?' 真机':' 模拟器');
    const rows=history.get(platform).filter(r=>r.environment===environment);
    const same=rows.filter(r=>r.same);
    const previous=same[0];
    const apps=new Set((previous?same:rows).map(r=>r.appId));
    if(!apps.size)apps.add(undefined);
    const choices=[];
    for(const appId of apps) {
      const unavailable=quick?(appId?undefined:'请先在会话中指定应用'):
        await unavailableTarget(service,live,platform,found,appId,cache.apps);
      const selected=!unavailable&&previous?.device===device&&previous.appId===appId;
      choices.push({platform,device,physical,name,selected,...(appId&&{appId,appName:appId}),...(unavailable&&{unavailable})});
    }
    return choices;
  }));
  if(item)item.groups=groups;
  // Diagnostics describe this USB scan only. Keep them separate from the
  // base choices so they disappear when a cable is disconnected.
  const targets=groups.flat().map(choice=>({...choice}));
  for(const hint of await usb) {
    const prior=devices.find(d=>matchesUsbPhone(hint,d));
    const known=prior&&targets.filter(d=>d.device===prior.id);
    if(known?.length) {
      for(const choice of known)if(choice.unavailable)choice.unavailable=hint.hint;
    } else {
      targets.push({platform:'android',device:hint.id,name:hint.name,physical:true,selected:false,
        unavailable:hint.hint||'请检查 USB 调试'});
    }
  }
  return {environment,targets,...(quick&&{checking:true}),...(incremental&&{split:true})};
}

async function unavailableTarget(service,live,platform,found,appId,apps) {
  if(!found&&live.issues?.some(i=>i.platform===platform))return '无法检查设备';
  if(found?.state==='unauthorized')return '设备未授权';
  if(['no-permissions','no permissions'].includes(found?.state))return '请检查 USB 访问权限';
  if(found?.state==='no-adb')return found.hint||'请检查 USB 调试';
  if(!['device','Booted'].includes(found?.state))return '离线';
  if(!appId)return '请先在会话中指定应用';
  const key=JSON.stringify([platform,found.kind,found.id,found.serial,appId]);
  const cached=apps.get(key);
  if(cached instanceof Promise)return cached;
  const pending=checkApp(service,found,appId,cached==='installed');
  apps.set(key,pending);
  const unavailable=await pending;
  if(unavailable)apps.delete(key);
  else apps.set(key,'installed');
  return unavailable;
}

// Occupancy changes independently of the installation. Even a cache hit
// must acquire and immediately release the same lease as a fresh check.
async function checkApp(service,found,appId,installed) {
  let release;
  try {
    release=lockDevice(service,found.platform,found.serial??found.id);
    if(installed)return;
    const {state}=await (service.probeInstallation??probeInstallation)(found,appId,undefined,{version:false});
    if(state!=='installed')return state==='missing'?'应用未安装':'无法确认安装状态';
  } catch(error) {
    return error.code==='DEVICE_BUSY'?'设备占用中':'无法确认安装状态';
  } finally {release?.();}
}

// Capture application intent before entering the queue. An exploration in a
// different conversation, or a later one in this conversation, cannot change it.
export function bindTargets(service,{mobile,options,owner,plan,planId,targets,pending,previous}) {
  const bindings=[];
  const branches=mobile.length&&!plan&&!previous?service.targets():{};
  for(const platform of mobile) {
    const key=deviceEnv.get(platform);
    const selected=options[platform+'Device'];
    const automatic=pending.find(p=>p.platform===platform);
    const kind=selected?registered(service,platform,selected).kind:automatic?.kind;
    const registeredIds=automatic?[...automatic.registered].map(k=>k.slice(platform.length+1)):[];
    const apps=new Map([selected??targets[key],...registeredIds].filter(Boolean).map(id=>[id,
      plan?.platforms[platform]?.appId??options.appIds?.[platform]??options.appId??previous?.targets?.[platform]?.appId??
      (!planId&&!previous?targetApp(service,owner,platform,id):undefined)]));
    if(kind==='device') {
      if(plan)throw Error('源码运行不支持直接安装到真机，请按已有授权安装并核实应用，再用 appId 运行');
      if(!apps.get(selected))throw Error('APP_NOT_SELECTED · 请指定 '+platformLabels[platform]+' 的应用标识');
    }
    // A saved build preference cannot identify the binary already installed
    // on a device. Freeze it for context, separately from a source request.
    // Retries inherit the original evidence, including legacy requirements.
    const prior=previous?.targets?.[platform];
    const installed=options.appIds?.[platform]??options.appId;
    const branch=branches[platform]?.branch;
    const requestedRevision=plan?.platforms[platform]?.revision??prior?.requestedRevision??(installed?undefined:branch);
    const configuredRevision=prior?.configuredRevision??(installed?branch:undefined);
    bindings.push({platform,key,kind,selected,apps,automatic,requestedRevision,configuredRevision});
  }
  return bindings;
}

export function clearTargetEnv(env,targets) {
  delete env.TESTLAB_IOS_XCTESTRUN;
  delete env.TESTLAB_ANDROID_AVD;
  delete env.TESTLAB_WRITE_SOCKET;
  for(const [platform,key] of deviceEnv) {
    delete env[appKey(platform)];
    if(!targets[key])delete env[key];
  }
}

// Resolve stable device ids again under the lease. An emulator's adb serial
// can be recycled by another AVD while the run is queued.
export async function preflightTargets(service,{bindings,env,plan,record,signal}) {
  let live,phone,android;
  const missing=[];
  // A simulator-only run needs neither devicectl nor a scan of the other platform.
  const scan=bindings.every(b=>b.kind==='simulator'||b.kind==='emulator')
    ? {simulatorPlatforms:bindings.map(b=>b.platform)} : {platforms:bindings.map(b=>b.platform)};
  for(const {platform,key,kind,selected,apps,automatic,requestedRevision,configuredRevision} of bindings) {
    signal?.throwIfAborted();
    const serial=env[key];
    const id=selected??automatic?.resolved??serial;
    if(!serial) {
      const hasRegistered=service.db.prepare("SELECT 1 FROM devices WHERE json_extract(model,'$.platform')=?").get(platform);
      const code=hasRegistered?'DEVICE_NOT_SELECTED':'DEVICE_OFFLINE · 尚无已登记设备';
      missing.push(code+' · 请指定 '+platformLabels[platform]+' 设备');
      continue;
    }
    const appId=apps.get(id);
    if(appId)env[appKey(platform)]=appId;
    // Re-check the automatic choice under the lease, even when the test
    // supplies its own app. Record device readiness, not an inferred install.
    // Environment-only targets are not permission to wake a phone.
    if(platform==='ios'&&plan&&!selected&&!automatic?.resolved&&validDevice(platform,serial)) {
      // The iOS source worker installs through simctl. An inherited UDID
      // can identify a simulator even without a registered selection.
      const devices=await (service.inventory??inventory)({simulatorPlatforms:['ios']});
      signal?.throwIfAborted();
      const sim=devices.devices.find(d=>d.platform==='ios'&&d.kind==='simulator'&&d.id===serial&&d.state==='Booted');
      if(sim)record({platform,device:id,...deviceDisplay(sim),state:'ready',revisionVerified:false});
      continue;
    }
    if(!selected&&!automatic?.resolved&&(!appId||plan)&&!(platform==='android'&&plan))continue;
    live??=await (service.inventory??inventory)(scan);
    signal?.throwIfAborted();
    const found=live.devices.find(d=>d.platform===platform&&(d.serial??d.id)===serial);
    if(!found&&live.issues?.some(issue=>issue.platform===platform))
      throw Error('DEVICE_CHECK_FAILED · 无法枚举 '+platformLabels[platform]+' 设备，请核对平台工具');
    if(found) {
      if(platform==='android'&&plan&&found.kind!=='emulator')
        throw Error('源码运行不支持直接安装到真机，请按已有授权安装并核实应用，再用 appId 运行');
      const model=registered(service,platform,selected??automatic?.resolved??found.id);
      if(model.id!==found.id||model.kind!==found.kind||(kind&&kind!==found.kind))
        throw Error('DEVICE_CHANGED · '+platformLabels[platform]+' 设备已变化，请重新选择');
    }
    let observed;
    if(!plan&&appId)observed=await (service.probeInstallation??probeInstallation)(found,appId);
    else observed={state:!found?'offline':found.state==='unauthorized'?'unauthorized':
      ['device','Booted'].includes(found.state)?'ready':'offline'};
    signal?.throwIfAborted();
    const evidence={platform,device:found?.id??id,...deviceDisplay(found),appId,requestedRevision,...(configuredRevision&&{configuredRevision}),...observed,revisionVerified:false};
    if(!['installed','ready'].includes(observed.state)) {
      record(evidence);
      try {await requireInstalled(found,appId,async()=>observed);}
      catch(error){missing.push(platformLabels[platform]+' · '+error.message);}
      continue;
    }
    if(platform==='android') {
      if(plan)env.TESTLAB_ANDROID_AVD=found.id;
      if(selected||automatic?.resolved)android={serial,evidence};
    }
    if(platform==='ios'&&found.kind==='device'&&appId) {
      const driver=await (service.iosDriver??iosDriver)(found.id);
      evidence.driver=driver.state;
      if(driver.state==='matched')env.TESTLAB_IOS_XCTESTRUN=driver.path;
      phone=evidence;
    }
    record(evidence);
  }
  if(missing.length)throw Error(missing.join('\n'));
  return {phone,android};
}

// Avoid waking Android for a blocked companion platform or a missing SDK.
export async function prepareScreen(service,{android,record,signal}) {
  if(!android)return;
  signal.throwIfAborted();
  try {await (service.ensureAndroidScreen??ensureAndroidScreen)(android.serial,signal);}
  catch(error) {
    signal.throwIfAborted();
    record({...android.evidence,state:'blocked'});
    throw error;
  }
}

export function targetReport(params,targets,builds) {
  for(const receipt of builds) {
    const {platform,device,appId,version,commit,revision,sha256}=receipt;
    const spec=params.source?.platforms?.[platform];
    if(!spec||!deviceEnv.has(platform)||spec.appId!==appId||!commit||spec.commit!==commit||
       !revision||revision!==spec.revision||!device||!/^[-\w.+]+ \([-\w.+]+\)$/.test(version)||!/^[a-f0-9]{64}$/.test(sha256))continue;
    // An AVD keeps its registered id across boots. source-run checks that
    // id against the live serial and Runs checks the receipt's serial.
    const selected=targets[platform];
    const avd=platform==='android'&&selected?.deviceKind==='emulator'&&/^emulator-\d+$/.test(device);
    if(selected?.device&&selected.device!==device&&!avd)continue;
    targets[platform]={device:selected?.device??device,...caseDevice({project:platform},targets),
      appId,version,commit,revision,sha256,state:'installed',revisionVerified:true};
  }
  return Object.keys(targets).length?{targets}:{};
}

// Narrow the actual run before resolving devices, acquiring leases or
// building apps. Playwright's --last-failed only filters tests at launch.
export function retryScope(params,failed,targets={}) {
  const failedProjects=new Set(failed.map(c=>c.project));
  // A dependency outside the requested projects must never add a new target.
  const projects=failed.length&&failed.every(c=>params.projects.includes(c.project))
    ? params.projects.filter(p=>failedProjects.has(p)) : params.projects;
  const subset=values=>Object.fromEntries(Object.entries(values).filter(([p])=>projects.includes(p)));
  const options={projects};
  if(params.requiredChecksByProject)options.requiredChecksByProject=subset(params.requiredChecksByProject);
  if(params.source) {
    const platforms=subset(params.source.platforms);
    const [first]=Object.values(platforms);
    if(first) {
      options.source={...params.source,platforms};
      if(Object.keys(platforms).length!==Object.keys(params.source.platforms).length) {
        // The original summary may describe the checkout that already passed.
        for(const key of ['revision','commit','repository'])if(first[key])options.source[key]=first[key];
      }
    }
  }
  const mobile=projects.filter(p=>deviceEnv.has(p));
  if(!mobile.length)return options;
  if(params.appId)options.appId=params.appId;
  else if(params.appIds)options.appIds=subset(params.appIds);
  // App ids from a catalog gesture can exist only in the original target
  // receipts. Pin them for the next retry even if this one is cancelled in queue.
  else if(!params.source&&mobile.every(p=>validApp(targets[p]?.appId)))
    options.appIds=Object.fromEntries(mobile.map(p=>[p,targets[p].appId]));
  for(const platform of mobile) {
    const id=params[platform+'Device']??targets[platform]?.device;
    if(validDevice(platform,id))options[platform+'Device']=id;
  }
  return options;
}
