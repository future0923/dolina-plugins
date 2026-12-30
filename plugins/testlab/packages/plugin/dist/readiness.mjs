import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {adb,deviceList} from './devices.mjs';
import {studioAvds,syncDevices} from './device-catalog.mjs';
import {stableAndroid} from './android-fleet.mjs';
import {lockDevice} from './device-lock.mjs';
import {iosDriver,resetSnapshotFailure} from './ios-driver.mjs';
import {join} from 'node:path';

const exec=promisify(execFile);
export const validApp=id=>typeof id==='string' && /^[a-zA-Z0-9_][\w.-]{1,179}$/.test(id);
function installed(version,build) {
  const safe=value=>['string','number'].includes(typeof value)&&/^[\w.+-]{1,100}$/.test(value);
  return {state:'installed',...(safe(version)&&{version:String(version)}),...(safe(build)&&{build:String(build)})};
}

// Installation and version are separate observations. Never infer a revision
// from a display version, or return raw device metadata to a conversation.
export async function probeInstallation(found,app,run=exec,{version=true}={}) {
  if(!validApp(app))throw Error('无效的 App 标识');
  if(found?.state==='unauthorized')return {state:'unauthorized'};
  if(!found||!['device','Booted'].includes(found.state))return {state:'offline'};
  const options={timeout:15000,maxBuffer:4194304};
  try {
    if(found.platform==='android') {
      const shell=['-s',found.serial??found.id,'shell'];
      const {stdout}=await run(adb,[...shell,'pm','path',app],options);
      if(!/^package:/m.test(stdout))return {state:stdout.trim()?'unknown':'missing'};
      if(!version)return installed();
      try {
        const {stdout:details}=await run(adb,[...shell,'dumpsys','package',app],options);
        return installed(details.match(/^\s*versionName=(\S+)/m)?.[1],details.match(/^\s*versionCode=(\d+)/m)?.[1]);
      } catch {return installed();}
    }
    if(found.kind==='simulator') {
      const {stdout}=await run('/usr/bin/xcrun',['simctl','get_app_container',found.id,app,'app'],options);
      if(!stdout.trim())return {state:'unknown'};
      if(!version)return installed();
      try {
        const {stdout:plist}=await run('/usr/bin/plutil',['-convert','json','-o','-',join(stdout.trim(),'Info.plist')],options);
        const info=JSON.parse(plist);
        return info.CFBundleIdentifier===app?installed(info.CFBundleShortVersionString,info.CFBundleVersion):installed();
      } catch {return installed();}
    }
    const {stdout}=await run('/usr/bin/xcrun',['devicectl','device','info','apps','--device',found.id,
      '--bundle-id',app,'--include-default-apps','--quiet','--json-output','-'],options);
    const apps=JSON.parse(stdout).result?.apps;
    if(Array.isArray(apps)) {
      const item=apps.find(a=>a.bundleIdentifier===app);
      return item?installed(item.bundleShortVersionString??item.bundleShortVersion??item.shortVersion,item.bundleVersion):{state:'missing'};
    }
  } catch(error) {
    if(error.code!=='ENOENT'&&/No such file or directory|not installed|application data container.*not found/i.test(error.message))
      return {state:'missing'};
  }
  return {state:'unknown'};
}
export async function probeApp(found,app,run=exec) {
  return (await probeInstallation(found,app,run)).state;
}
const requests=new WeakMap();
const key=(s,owner,platform,id)=>JSON.stringify([s.tests,s.team?.scope,owner,platform,id]);
// A failed exploration still identifies the target. Do not transfer intent
// between conversations or assume that yesterday's installation is current.
export function trackApp(service,owner,platform,id,app) {
  if(!validApp(app)||!owner)return;
  if(!requests.has(service))requests.set(service,new Map());
  const cache=requests.get(service);
  const k=key(service,owner,platform,id);
  cache.delete(k);
  cache.set(k,{app,at:Date.now()});
  if(cache.size>128)cache.delete(cache.keys().next().value);
}
export function targetApp(service,owner,platform,id) {
  const last=requests.get(service)?.get(key(service,owner,platform,id));
  if(last&&Date.now()-last.at<3600000)return last.app;
}
export async function inventory(options,scan) {
  const {devices,issues:reported=[]}=await (scan??deviceList(options));
  const issues=[...reported];
  return {devices:await stableAndroid(devices,issues),issues};
}
// Scope a live scan to the requested platform. Device inventory may change
// during a team switch. Never publish that scan into the next project.
export async function discoverDevices(service,platform) {
  if(platform!==undefined&&!['android','ios'].includes(platform))throw Error('无效的设备平台');
  const {db,team,tests}=service;
  const live=await (service.inventory??inventory)(platform?{platforms:[platform]}:undefined);
  const relevant=d=>!platform||d.platform===platform;
  const devices=live.devices.filter(relevant),issues=(live.issues??[]).filter(relevant);
  let studioScanned=false;
  if(platform!=='ios'&&!issues.some(i=>i.platform==='android')) {
    const {ids,studio}=await studioAvds(service);
    studioScanned=!!studio;
    for(const id of ids)if(!devices.some(d=>d.platform==='android'&&d.id===id))
      devices.push({id,name:id,kind:'emulator',platform:'android',state:'offline'});
  }
  if(service.switching||team!==service.team||tests!==service.tests||db!==service.db)
    throw Error('工作副本已切换');
  syncDevices(service,devices,issues,platform,{studioScanned});
  return {...live,devices,issues};
}

// Unapproved phones do not enter the hardware catalog. Show them in
// diagnostics and as disabled choices only, never as run targets.
export function blockedPhones(live,models) {
  const known=new Set(models.map(d=>d.platform+':'+d.id));
  return live.devices.filter(d=>d.kind==='device'&&['unauthorized','no-permissions','no permissions','no-adb'].includes(d.state)
    &&!known.has(d.platform+':'+d.id));
}

export async function appCheck(service,{platform,app,device},owner) {
  if(!validApp(app)||!['ios','android'].includes(platform))throw Error('请选择平台和有效的 App 标识');
  const live=await discoverDevices(service,platform);
  const models=service.db.prepare('SELECT model FROM devices').all().map(row=>JSON.parse(row.model));
  const rows=[...models,...blockedPhones(live,models)].filter(d=>d.platform===platform&&(!device||device===d.id));
  if(device&&!rows.length)throw Error('DEVICE_UNREGISTERED · 未发现目标设备，请核对连接和调试授权后重新检测');
  const devices=[];
  for(const d of rows) {
    const found=live.devices.find(item=>item.platform===platform&&item.id===d.id&&item.kind===d.kind);
    const entry={device:d.id,name:d.name,kind:d.kind,revisionVerified:false};
    if(found&&['unauthorized','no-permissions','no permissions','no-adb'].includes(found.state)){
      devices.push({...entry,state:'unauthorized',...(found.hint&&{hint:found.hint})});
      continue;
    }
    let release;
    try {
      if(found)release=lockDevice(service,platform,found.serial??found.id);
      const probe=!found&&live.issues?.some(i=>i.platform===platform)?{state:'unknown'}:
        await (service.probeInstallation??probeInstallation)(found,app);
      if(probe.state==='installed'&&platform==='ios'&&d.kind==='device') {
        entry.driver=(await (service.iosDriver??iosDriver)(d.id)).state;
        if(device)resetSnapshotFailure(service,device,app);
      }
      devices.push({...entry,...probe});
      if(device)trackApp(service,owner,platform,device,app);
    } catch(error) {
      if(error.code!=='DEVICE_BUSY')throw error;
      devices.push({...entry,state:'busy'});
    } finally {release?.();}
  }
  devices.sort((a,b)=>Number(b.state==='installed')-Number(a.state==='installed'));
  return {app,platform,devices,launchVerified:false,revisionVerified:false,
    next:probeNext(devices)};
}

export function probeNext(devices) {
  if(!devices.length)return '尚无已登记设备。用 device_list 核实连接和调试授权，在线设备会自动发现，沿用用户已选目标。';
  if(devices.some(d=>d.state==='installed'))return '指定版本先核对构建回执。沿用用户已选真机，未选定才问。用 explore_start 启动已装应用，再用 explore_act 的 snapshot 验证页面。';
  if(devices.some(d=>d.state==='busy'))return '设备正被占用。先结束自己已完成的探索。已有任务沿用 nextForResult 等待。新用例已准备且获授权时，可用 run_start 指定原设备和应用排队一次。释放后重新核实安装状态，不要抢占或重复启动。';
  if(devices.some(d=>d.state==='unauthorized'))return '设备尚未授权。请在设备上核对并允许本机连接后再检查。';
  if(devices.every(d=>d.state==='offline'))return '先用 device_list 核实设备连接、解锁和模拟器启动状态，恢复后再查安装情况。';
  if(devices.some(d=>d.state==='unknown'))return '安装状态未知，先检查设备授权、工具和错误证据，不能假定应用缺失。';
  return '未找到目标应用。核对应用标识、构建诊断和可用替代设备。真机安装沿用已有授权，未授权才问。验证安装后再运行依赖该应用的用例。';
}
export async function requireInstalled(found,app,probe=probeApp) {
  const observed=await probe(found,app);
  const state=observed?.state??observed;
  if(state==='installed')return observed;
  if(state==='unauthorized')throw Error('DEVICE_UNAUTHORIZED · 设备尚未授权，请在设备上允许本机连接');
  if(state==='missing')throw Error('APP_NOT_INSTALLED · 目标应用未安装，请核对应用标识和设备，检查构建诊断或选择已装应用的设备。真机安装沿用已有授权，未授权才问');
  if(state==='offline')throw Error('DEVICE_OFFLINE · 请检查设备连接、启动及解锁状态');
  throw Error('APP_CHECK_FAILED · 无法确认安装状态，请核对设备授权与平台工具');
}

// Inventory is only registration metadata. Avoid live device scans, starting
// adb or collecting identifiers before the agent knows the requested scope.
export function readiness(service,{environments,agentDevice,runner,knownIssues,verifiedBuilds}) {
  const registered=service.db.prepare("SELECT json_extract(model,'$.platform') platform,json_extract(model,'$.kind') kind,count(*) n FROM devices WHERE json_valid(model) GROUP BY 1,2").all();
  const count=(platform,kind)=>registered.find(d=>d.platform===platform&&d.kind===kind)?.n??0;
  const buildNotes=[...knownIssues,...verifiedBuilds];
  const mobile=(platform,virtualKind)=>{
    const physical=count(platform,'device'),virtual=count(platform,virtualKind);
    const gaps=[];
    if(agentDevice!=='installed')gaps.push('agent_device');
    if(!physical&&!virtual)gaps.push('registration');
    const ios=platform==='ios';
    const conflict=ios&&knownIssues.some(n=>n.target==='simulator'&&n.code==='simulator_sdk');
    const routes=[];
    if(physical)routes.push({kind:'device',requires:'user_selection',first:'app_check'});
    if(virtual)routes.push({kind:virtualKind,first:'app_check',...(conflict&&{recheck:'simulator_sdk'})});
    if(!routes.length)routes.push({first:'device_list',then:'app_check'});
    return {gaps,routes,registered:{physical,virtual},live:'unchecked',
      ...(ios&&{mac:{buildCandidate:buildNotes.some(n=>n.evidence?.targets?.designedForMobile===true),
        mobileRunnerSupported:false}}),
      next:conflict?'先验证历史架构冲突是否仍存在。核对已获授权的真机和已装应用，只问尚未授权的切换或安装。':
        '先查在线状态和安装情况。沿用用户已选真机，启动后用 explore_act 的 snapshot 核实目标页面。'};
  };
  const accounts=environments.accounts??[];
  return {
    regression:{gaps:runner==='ready'?[]:['runner'],verify:'run_report'},
    api:{gaps:environments.state==='configured'?[]:['environment'],
      authenticated:accounts.filter(a=>a.authentication==='configured').length,
      withFixtures:accounts.filter(a=>a.fixtures?.length).length},
    ios:mobile('ios','simulator'),android:mobile('android','emulator'),
    guidance:'仅核对任务涉及的分支和环境。按用例核实账号状态与测试数据，集中提出实际缺口。可先探索，不必等回归环境就绪。'
  };
}
