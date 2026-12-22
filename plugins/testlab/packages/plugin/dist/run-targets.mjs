import {ensureAndroidScreen} from './android-screen.mjs';
import {inventory,probeInstallation,requireInstalled,targetApp,validApp} from './readiness.mjs';
import {iosDriver} from './ios-driver.mjs';
import {platformLabels} from './source-config.mjs';

export const deviceEnv=new Map([['ios','TESTLAB_IOS_UDID'],['android','TESTLAB_ANDROID_SERIAL']]);
const validDevice=(platform,id)=>typeof id==='string'&&(platform==='ios'?
  /^[A-Fa-f0-9-]{20,48}$/:/^[A-Za-z0-9_\[][A-Za-z0-9_.:\[\]-]{0,159}$/).test(id);
const appKey=platform=>'TESTLAB_'+platform.toUpperCase()+'_APP_ID';
const registered=(service,platform,id)=>{
  const row=service.db.prepare('SELECT model FROM devices WHERE key=?').get(platform+':'+id);
  if(!row)throw Error('DEVICE_UNREGISTERED · 请先登记 '+platformLabels[platform]+' 设备');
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

// A catalog button may reuse an explicit, verified selection for this exact
// local suite. Registration, a connected phone, or an inherited shell variable
// alone never nominates a physical device. Do not write device ids to a flow.
export function catalogTargets(service,mobile,catalogKey,environment) {
  const options={appIds:{}};
  const candidates=service.db.prepare(`
    SELECT DISTINCT json_extract(e.body,'$.device') device,json_extract(e.body,'$.appId') app
      FROM runs r JOIN events e ON e.run=r.id
      WHERE r.state IN ('passed','failed')
        AND json_extract(r.params,'$.team.scope') IS ?
        AND json_extract(r.params,'$.catalogKey')=? AND json_extract(r.params,'$.environment')=?
        AND json_extract(r.params,'$.previous') IS NULL
        AND json_extract(e.body,'$.kind')='device.target' AND json_extract(e.body,'$.platform')=?
        AND json_extract(e.body,'$.device')=json_extract(r.params,?)
        AND json_extract(e.body,'$.appId')=coalesce(json_extract(r.params,?),json_extract(r.params,'$.appId'))
        AND json_extract(e.body,'$.state')='installed'
        AND (json_extract(e.body,'$.driver') IS NULL OR json_extract(e.body,'$.snapshot')='verified')
      LIMIT 2`);
  for(const platform of mobile) {
    const key=platform+'Device';
    const choices=candidates.all(service.team?.scope??null,catalogKey,environment,platform,'$.'+key,'$.appIds.'+platform);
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
    bindings.push({platform,key,kind,selected,apps,automatic,requestedRevision:plan?.platforms[platform]?.revision??previous?.targets?.[platform]?.requestedRevision??branches[platform]?.branch});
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
    ? {simulatorPlatforms:bindings.map(b=>b.platform)} : undefined;
  for(const {platform,key,kind,selected,apps,automatic,requestedRevision} of bindings) {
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
    const evidence={platform,device:found?.id??id,appId,requestedRevision,...observed,revisionVerified:false};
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
    targets[platform]={device:targets[platform]?.device??device,appId,version,commit,revision,state:'installed',revisionVerified:true};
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
