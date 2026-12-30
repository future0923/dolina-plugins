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

// Keep the phase and a bounded exit status. The launcher diagnostics can
// contain app content, local paths and signing identities, never forward them.
function snapshotFailure(error,phase){
  const message=String(error?.message??'');
  const details=error?.details;
  if(details?.reason==='IOS_RUNNER_DEVICE_NOT_PROVISIONED'||/provisioning|development team|signing|codesign|build-for-testing/i.test(message))
    return Error('IOS_DRIVER_SIGNING · 未能使用匹配当前设备的签名驱动，请检查 Xcode 签名及设备授权后再试。');
  const exit=details?.xcodebuild?.exitCode;
  const early=/Runner did not accept connection \((xcodebuild|launcher) exited early\)/i.exec(message);
  if(early||Number.isInteger(exit)&&exit>0&&exit<=255){
    const code=Number.isInteger(exit)&&exit>0&&exit<=255?'，退出码 '+exit:'';
    const process=early?.[1].toLowerCase()==='launcher'?'启动器':'xcodebuild';
    return Error('IOS_SNAPSHOT_FAILED · '+process+' 在 XCTest 驱动连接前退出'+code+'。先核对驱动启动日志和设备连接，尚不能确定是否锁屏。');
  }
  if(details?.reason==='IOS_RUNNER_OWNED_BY_OTHER_DAEMON')
    return Error('IOS_SNAPSHOT_FAILED · 其他服务仍占用 XCTest 驱动，请先核实原会话和设备释放情况。');
  if(details?.reason==='IOS_RUNNER_CONNECT_TIMEOUT'||/Runner did not accept connection/i.test(message))
    return Error('IOS_SNAPSHOT_FAILED · XCTest 驱动未建立连接，请核对设备连接和驱动启动状态。');
  if(/xctestrun/i.test(message))return Error('IOS_DRIVER_SIGNING · 请核对 XCTest 驱动文件、签名及设备授权。');
  return Error('IOS_SNAPSHOT_FAILED · '+phase+'。请检查设备状态和应用前台，恢复后先核对快照。');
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
