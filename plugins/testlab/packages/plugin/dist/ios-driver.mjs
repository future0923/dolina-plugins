// Inspect only agent-device's managed, local device builds. Never search a
// project or accept an agent-supplied path, signing identity or team.
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {version} from './agent-device.mjs';
import {matchProfile} from './signing.mjs';

const exec=promisify(execFile);
const cache=join(homedir(),'.agent-device','apple-runner','derived','ios-device');
async function local(path,parent,directory=false) {
  if(!path.startsWith(parent+sep)||await realpath(path)!==path)throw Error('invalid cache path');
  const stat=await lstat(path);
  if((directory?!stat.isDirectory():!stat.isFile()||stat.size>4194304)||
    stat.uid!==process.getuid()||(stat.mode&0o022))throw Error('invalid cache entry');
}

async function candidate(dir,id,build,command) {
  const file=join(dir,'.agent-device-runner-cache.json');
  await local(file,dir);
  const meta=JSON.parse(await readFile(file,'utf8'));
  if(meta.schemaVersion!==3||meta.packageVersion!==version||meta.platformName!=='iOS'||
      meta.deviceKind!=='device'||meta.sdkName!=='iphoneos'||meta.xcodeBuildVersion!==build)return;
  const team=meta.runnerSigningBuildSettings.find(s=>/^DEVELOPMENT_TEAM=[A-Z0-9]{10}$/.test(s))?.slice(17);
  const testBundle=meta.runnerBundleBuildSettings.find(s=>s.startsWith('AGENT_DEVICE_IOS_RUNNER_TEST_BUNDLE_ID='))?.split('=')[1];
  if(!team||!testBundle)return;
  const {xctestrunPath:path,xctestrunDigest,xctestrunSize,productPaths}=meta.artifacts;
  const app=productPaths.find(p=>p.endsWith('/AgentDeviceRunnerUITests-Runner.app'));
  if(!app||!path.endsWith('.xctestrun'))return;
  await local(path,dir);
  await local(app,dir,true);
  const data=await readFile(path);
  if(data.length!==xctestrunSize||createHash('sha256').update(data).digest('hex')!==xctestrunDigest)return;
  const plist=JSON.parse(await command('/usr/bin/plutil',['-convert','json','-o','-',path]));
  const targets=plist.TestConfigurations?.flatMap(c=>c.TestTargets??[])??
    Object.entries(plist).filter(([key])=>key!=='__xctestrun_metadata__').map(([,t])=>t);
  if(targets.length!==1||typeof targets[0]?.TestHostPath!=='string')return;
  const host=targets[0].TestHostPath.replace(/^__TESTROOT__\//,dirname(path)+'/');
  const bundle=targets[0].TestBundlePath?.replace(/^__TESTHOST__\//,app+'/').replace(/^__TESTROOT__\//,dirname(path)+'/');
  if(resolve(host)!==app||!bundle||resolve(bundle)!==join(app,'PlugIns','AgentDeviceRunnerUITests.xctest'))return;
  await local(bundle,app,true);
  const profile=join(app,'embedded.mobileprovision');
  await local(profile,app);
  await command('/usr/bin/codesign',['--verify','--deep','--strict',app]);
  const details=await command('/usr/bin/codesign',['-dv',app]);
  if(!details.split(/\r?\n/).includes('TeamIdentifier='+team)||
    !details.split(/\r?\n/).includes('Identifier='+testBundle+'.xctrunner'))return;
  const xml=await command('/usr/bin/security',['cms','-D','-i',profile]);
  const value=key=>xml.match(new RegExp('<key>'+key+'</key>\\s*<(?:string|date)>([^<]*)<'))?.[1];
  const list=key=>[...(xml.match(new RegExp('<key>'+key+'</key>\\s*<array>([\\s\\S]*?)</array>'))?.[1]??'').matchAll(/<string>([^<]+)<\/string>/g)].map(m=>m[1]);
  if(matchProfile({TeamIdentifier:list('TeamIdentifier'),ExpirationDate:value('ExpirationDate'),
    Entitlements:{'application-identifier':value('application-identifier'),'get-task-allow':/<key>get-task-allow<\/key>\s*<true\s*\/>/.test(xml)},
    ProvisionedDevices:list('ProvisionedDevices')},team,testBundle+'.xctrunner',id)==='candidate')return path;
}

export async function iosDriver(id,root=cache,run=exec) {
  const command=async(bin,args)=>{
    const {stdout,stderr}=await run(bin,args,{timeout:4000,maxBuffer:4194304});
    return stdout||stderr||'';
  };
  try {
    if(await realpath(root)!==root)return {state:'unverified'};
    const dirs=(await readdir(root,{withFileTypes:true})).filter(d=>d.isDirectory()&&/^cache-[0-9a-f]{16}$/.test(d.name));
    if(!dirs.length)return {state:'missing'};
    const build=(await command('/usr/bin/xcodebuild',['-version'])).match(/Build version (\S+)/)?.[1];
    if(!build||dirs.length>24)return {state:'unverified'};
    const matches=[];
    for(const entry of dirs) {
      const path=await candidate(join(root,entry.name),id,build,command).catch(()=>undefined);
      if(path)matches.push(path);
      if(matches.length>1)return {state:'ambiguous'};
    }
    return matches.length?{state:'matched',path:matches[0]}:{state:'unverified'};
  } catch(error) {return {state:error.code==='ENOENT'?'missing':'unverified'};}
}

// Only report fixed text and a bounded exit status. SDK hints include generic
// advice about unlocking and trust even when the failure has a different cause.
function snapshotFailure(error,phase){
  const message=typeof error?.message==='string'?error.message:'';
  const details=error?.details??{};
  const exit=details.xcodebuild?.exitCode;
  const code=Number.isInteger(exit)&&exit>0&&exit<=255?'，退出码 '+exit:'';
  const early=/Runner did not accept connection \((xcodebuild|launcher) exited early\)/i.exec(message);
  const launcher=details.reason==='runner_process_exited'||early?.[1].toLowerCase()==='launcher';
  const exited=launcher||early||details.runnerConnectFailureReason==='xcodebuild_exited_early';
  const build=details.reason==='build_failed_unclassified'||/build-for-testing failed/i.test(message);
  if(exited)phase=(launcher?'启动器':'xcodebuild')+' 在 XCTest 驱动连接前退出';
  else if(build)phase='XCTest 驱动构建失败';
  const fail=(text,kind='IOS_SNAPSHOT_FAILED')=>Error(kind+' · '+phase+code+'。'+text);
  const signing=text=>fail(text,'IOS_DRIVER_SIGNING');
  if(error?.code==='DEVICE_NOT_FOUND'&&details.usbmuxDeviceAttached===false)
    return fail('USB 通道未发现目标设备，请核对数据线连接和设备信任状态。');
  if(details.kind==='not_ready'){
    if(details.tunnelState==='unavailable')return fail('CoreDevice 开发通道不可用，请核对设备连接。');
    if(details.tunnelState==='connecting')return fail('CoreDevice 开发通道正在连接，请核对 Xcode 中的设备状态。');
  }
  switch(details.reason){
    case 'IOS_RUNNER_OWNED_BY_OTHER_DAEMON':return fail('其他服务仍占用 XCTest 驱动，请先核实原会话和设备释放情况。');
    case 'device_developer_mode_disabled':return fail('设备报告开发者模式已关闭。');
    case 'devtools_security_developer_mode_disabled':return fail('Mac 的开发工具权限受限，请核对 DevToolsSecurity 状态。');
    case 'device_developer_disk_image_unavailable':return fail('设备报告开发磁盘映像不可用，请核对 Xcode 的设备支持状态。');
    case 'IOS_RUNNER_DEVICE_NOT_PROVISIONED':return signing('驱动描述文件未覆盖当前设备。');
    case 'signing_provisioning_profile_missing':return signing('未找到可用的驱动签名描述文件。');
    case 'signing_no_development_team':return signing('未配置驱动签名开发团队。');
    case 'signing_auth_key_incomplete':
    case 'signing_auth_key_invalid_path':return signing('请核对驱动签名密钥配置是否完整、可读。');
    case 'bundle_identifier_already_registered':return signing('驱动的应用标识注册失败，请核对开发团队和标识。');
    case 'signing_unspecified':return signing('请核对 Xcode 的驱动签名配置。');
  }
  // Physical devices have no dedicated SDK lock reason. Only accept an
  // explicit diagnostic, never the exit code, timeout or "keep unlocked".
  const locked=/^(?:error: )?(?:the )?device is locked[.!]?\s*$/im;
  if([message,details.xcodebuild?.stderr,details.output,details.stderr].some(s=>typeof s==='string'&&locked.test(s)))
    return fail('启动诊断报告设备已锁屏，请核实设备状态。');
  if(/\b(?:signing failed|requires a development team|0xe8008012)\b/i.test(message))
    return signing('请核对 Xcode 的驱动签名配置。');
  if(exited)return fail('请核对同次驱动启动日志和设备连接，退出原因待核实。');
  if(build)return fail('请核对同次 Xcode 构建的首个错误。');
  if(details.reason==='IOS_RUNNER_CONNECT_TIMEOUT'||details.runnerConnectFailureReason==='runner_connect_refused'||/Runner did not accept connection/i.test(message))
    return fail('XCTest 驱动未建立连接，请核对设备连接和驱动启动状态。');
  if(/xctestrun/i.test(message))return fail('请核对 XCTest 驱动文件是否存在且可读。');
  return fail('请检查设备状态和应用前台，恢复后先核对快照。');
}

// Verify one real accessibility tree in the already isolated daemon. Do not
// retain page text, screenshots or the signing profile in reports.
export async function verifyIOSSnapshot(sdk,{stateDir,host},udid,app,iosXctestrunFile,signal) {
  const session='testlab-'+randomUUID();
  const client=sdk.createAgentDeviceClient({session,stateDir},{host});
  const options={noRecord:true,...(iosXctestrunFile&&{iosXctestrunFile}),
    signal:AbortSignal.any([signal,AbortSignal.timeout(95000)])};
  let phase='未能打开目标应用';
  try {
    const launch=await client.apps.open({...options,platform:'ios',udid,app,snapshot:false,relaunch:false});
    phase='打开应用后未读取到真机页面';
    const tree=await client.capture.snapshot(options);
    if(!Array.isArray(tree?.nodes)||!tree.nodes.length)throw Error('empty snapshot');
    phase='读取到的前台应用与目标不一致';
    if([launch?.appBundleId,tree.appBundleId,tree.attachedAppBundleId].some(id=>id&&id!==app))
      throw Error('unexpected foreground app');
    // A plain sessions.close() also terminates a named iOS application.
    // Keep this session in the run's exclusive daemon. Its owner drains and
    // stops the daemon on every exit, including failed and aborted probes.
    return session;
  } catch(error) {
    throw snapshotFailure(error,phase);
  }
}

// Suppress blind retries only within this daemon, project and device identity.
// An explicit readiness check after remediation re-enables the probe.
const failures=new WeakMap();
export function resetSnapshotFailure(service,device,app) {
  const entry=failures.get(service);
  if(entry?.device===device&&entry.appId===app)failures.delete(service);
}
export async function probeSnapshot(service,{sdk,runtime,phone,env,record,signal}) {
  if(!phone)return;
  const key=JSON.stringify([service.team?.scope,phone,env.TESTLAB_IOS_XCTESTRUN]);
  const previous=failures.get(service);
  if(previous?.key===key&&Date.now()-previous.at<60000) {
    record({...phone,snapshot:'blocked'});
    throw Error(previous.reason+' · 同一设备刚刚预检失败，请排查并用 app_check 复核后再运行。');
  }
  try {
    const session=await (service.verifyIOSSnapshot??verifyIOSSnapshot)(sdk,runtime,phone.device,phone.appId,env.TESTLAB_IOS_XCTESTRUN,signal);
    if(session){
      env.TESTLAB_IOS_SESSION=session;
      env.TESTLAB_HANDOFF_SDK=env.TESTLAB_DEVICE_SDK;
      env.TESTLAB_DEVICE_SDK=new URL('./ios-worker.mjs',import.meta.url).href;
    }
    resetSnapshotFailure(service,phone.device,phone.appId);
    record({...phone,snapshot:'verified'});
  } catch(error) {
    if(signal.aborted)throw error;
    const reason=error.message.startsWith('IOS_DRIVER_SIGNING')?'IOS_DRIVER_SIGNING':'IOS_SNAPSHOT_FAILED';
    failures.set(service,{key,reason,device:phone.device,appId:phone.appId,at:Date.now()});
    record({...phone,snapshot:'failed'});
    throw error;
  }
}
