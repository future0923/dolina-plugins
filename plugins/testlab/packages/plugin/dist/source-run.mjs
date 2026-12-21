import {classifyBuild} from './build-history.mjs';
import {signingHint} from './signing.mjs';
import {detectXcodeTool} from './xcode-tools.mjs';
// Build and install inside the existing run's process group and device leases.
import {spawn, execFileSync} from 'node:child_process';
import {writeFileSync,writeSync,realpathSync,readFileSync,statSync,readdirSync,rmSync,createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {basename,join,resolve,relative,isAbsolute,sep} from 'node:path';
import {adb,deviceList} from './devices.mjs';
import {stableAndroid} from './android-fleet.mjs';
import {iosPlan,buildFailure,investigate,simulatorTrial} from './ios-build.mjs';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';

const [manifest, ...testArgs] = process.argv.slice(2);
const {source, output, prepareOnly, xcodeTool} = JSON.parse(readFileSync(manifest, 'utf8'));
const checkoutRoot = join(output,'checkout');
// Plans saved before per-platform repositories build every platform from the plan's repository.
const located = spec => ({repository: spec.repository ?? source.repository, commit: spec.commit ?? source.commit, revision: spec.revision ?? source.revision});
// Two platforms may share a working tree while targeting different commits.
const checkoutKey = ({repository, commit}) => JSON.stringify([repository,commit]);
const checkouts = new Map();
for (const spec of Object.values(source.platforms)) {
  const origin = located(spec);
  const key = checkoutKey(origin);
  if (!checkouts.has(key)) checkouts.set(key, {...origin,checkout:join(checkoutRoot,String(checkouts.size))});
}
function emit(kind, data) {
  const frame = Buffer.from(JSON.stringify({kind,...data})+'\n');
  for(let at=0;at<frame.length;) at+=writeSync(3,frame,at,frame.length-at);
}
function inside(root, name) {
  root = realpathSync(root);
  const path = realpathSync(resolve(root,name));
  const part = relative(root,path);
  if (part === '..' || part.startsWith('..'+sep) || isAbsolute(part)) throw Error('构建路径超出源码快照：'+name);
  return path;
}
const buildEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => [
  'PATH','HOME','TMPDIR','USER','LOGNAME','LANG','LC_ALL','DEVELOPER_DIR','SDKROOT','JAVA_HOME',
  'GRADLE_USER_HOME','ANDROID_HOME','ANDROID_SDK_ROOT','ANDROID_USER_HOME','ANDROID_AVD_HOME',
].includes(key)));
// Transport IDs are local to the ADB server that supplied the inventory.
const adbEnv={...buildEnv};
for(const key of ['ADB_SERVER_SOCKET','ANDROID_ADB_SERVER_ADDRESS','ANDROID_ADB_SERVER_PORT']) {
  if(process.env[key])adbEnv[key]=process.env[key];
}
// The scheduler signals the whole process group. Keep the lease until the
// current subprocess exits, and never start the next installation on cancel.
let cancelled = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { cancelled = true; });

function command(bin, args, cwd, options={}) {
  if (cancelled) throw Error('源码运行已取消');
  return new Promise((ok,fail)=>{
    const child=spawn(bin,args,{cwd,env:options.env??(bin===adb?adbEnv:buildEnv),stdio:options.runner?['ignore','ignore','inherit',3]:['ignore','pipe','pipe']});
    let tail='', diagnostics='', first='';
    for(const stream of [child.stdout,child.stderr].filter(Boolean)){
      let pending='';
      function scan(line) {
        if(!/error:|^ld:|Undefined symbols|referenced from:|None of the architectures/.test(line))return;
        if(!first&&!line.includes('produced no further output'))first=line.slice(0,400);
        diagnostics=(diagnostics+'\n'+line).slice(-32000);
      }
      stream.setEncoding('utf8').on('data',s=>{
        tail=(tail+s).slice(-2500);
        if(bin!=='/usr/bin/xcodebuild')return;
        const lines=(pending+s).split('\n');
        pending=lines.pop().slice(-32000);
        for(const line of lines)scan(line);
      }).on('end',()=>scan(pending));
    }
    child.once('error',fail);
    child.once('close',(code,signal)=>{
      if (cancelled) fail(Error('源码运行已取消'));
      else if (code===0) ok();
      else fail(Error(bin+' '+(signal??code)+' '+(diagnostics?buildFailure(first+'\n'+diagnostics+'\n'+tail):tail)));
    });
  });
}
function capture(bin,args) {
  return execFileSync(bin,args,{encoding:'utf8',env:bin===adb?adbEnv:buildEnv,timeout:30000,maxBuffer:8*1024*1024}).trim();
}

// A build can outlive its emulator. Revalidate the approved AVD at the
// original serial and pin install and verification to this live connection.
async function androidTarget(serial) {
  const expected=process.env.TESTLAB_ANDROID_AVD;
  if(!expected||!/^emulator-\d+$/.test(serial))throw Error('DEVICE_NOT_SELECTED · 请指定已登记的 Android 模拟器');
  const {devices,issues}=await deviceList({simulatorPlatforms:['android'],includeTransport:true});
  if(issues.length)throw Error('DEVICE_CHECK_FAILED · 无法复核 Android 模拟器');
  const current=(await stableAndroid(devices)).find(d=>d.serial===serial);
  if(!current||current.id!==expected||current.state!=='device')
    throw Error('DEVICE_CHANGED · 构建后 Android 模拟器已变化或离线，未安装应用');
  if(!current.transport||devices.filter(d=>d.transport===current.transport).length!==1)
    throw Error('DEVICE_CHECK_FAILED · 无法确认 Android 模拟器连接，未安装应用');
  return ['-t',current.transport];
}
async function build(platform, spec) {
  const origin=located(spec);
  const {checkout}=checkouts.get(checkoutKey(origin));
  const cwd=inside(checkout,spec.directory);
  const device=process.env[platform==='ios'?'TESTLAB_IOS_UDID':'TESTLAB_ANDROID_SERIAL'];
  if (!device) throw Error('未配置测试设备：'+platform);
  emit('run.phase',{phase:'building',title:platform+' · '+origin.revision+' · '+origin.commit.slice(0,8)});
  let run;
  if(spec.autoIOS){
    run=async (bin,args)=>{
      if(cancelled)throw Error('已取消构建');
      const result=await promisify(execFile)(bin,args,{cwd,env:buildEnv,timeout:['/usr/bin/otool','/usr/bin/lipo'].includes(bin)?3000:90000,maxBuffer:12*1024*1024});
      return result.stdout;
    };
    const tool=prepareOnly?xcodeTool:await detectXcodeTool({dir:resolve(output,'..')});
    let evidence,detected;
    try {detected=await iosPlan(cwd,spec,device,tool,run,inside,partial=>{evidence=partial;});}
    catch(error) {
      if(evidence)emit('source.diagnosis',{platform,evidence});
      if(['missing','mismatch'].includes(evidence?.pods))error.message='PODS_'+evidence.pods.toUpperCase()+' · '+error.message;
      throw error;
    }
    spec={...spec,...detected};
    emit('source.plan',{platform,appId:spec.appId,evidence:spec.evidence});
    emit('run.phase',{phase:'building',title:spec.provider+' · '+spec.scheme+' · '+spec.appId});
  }
  if(!spec.autoIOS)emit('source.plan',{platform,appId:spec.appId});
  const [bin,...args]=spec.command;
  try {
    if(spec.evidence?.pods==='missing')throw Error('PODS_MISSING · 源码快照缺少 Pods，需核对依赖准备步骤');
    if(spec.evidence?.pods==='mismatch')throw Error('PODS_MISMATCH · Podfile.lock 与 Pods/Manifest.lock 不一致');
    const verified=spec.useActiveArch&&simulatorTrial(spec,'');
    if(verified)emit('run.phase',{phase:'building',title:'复用已验证的模拟器架构方案'});
    await command(bin,verified||args,cwd);
    if(verified)emit('source.diagnosis',{platform,appId:spec.appId,evidence:{...spec.evidence,activeArchTrial:'built'}});
  } catch(error) {
    if(cancelled||!spec.autoIOS)throw error;
    const evidence=await investigate(cwd,spec,device,run,error.message);
    const retry=spec.useActiveArch&&!/^PODS_/.test(error.message)?args:simulatorTrial({...spec,useActiveArch:false},error.message);
    if(retry) {
      emit('run.phase',{phase:'building',title:spec.useActiveArch?'复验默认构建配置':'隔离复验 · 仅构建当前模拟器架构'});
      try {await command(bin,retry,cwd);evidence.activeArchTrial=spec.useActiveArch?'default':'built';}
      catch(second) {
        evidence.activeArchTrial=classifyBuild(second.message)??'failed';
        error.message+='\n隔离复验：'+second.message;
      }
    }
    emit('source.diagnosis',{platform,appId:spec.appId,evidence});
    if(spec.physical && classifyBuild(error.message)==='signing')
      error.message+=' · '+signingHint(spec.team);
    if(!['built','default'].includes(evidence.activeArchTrial))throw error;
  }
  const artifact=inside(checkout,resolve(cwd,spec.artifact));
  async function sha(file) {
    const hash=createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  }
  let digest, version;
  if(platform==='ios'){
    const field=(app,key)=>capture('/usr/bin/plutil',['-extract',key,'raw','-o','-',join(app,'Info.plist')]);
    if(field(artifact,'CFBundleIdentifier')!==spec.appId)throw Error('iOS 构建的 bundle ID 不匹配');
    const binary=field(artifact,'CFBundleExecutable');
    digest=await sha(inside(artifact,binary));
    emit('run.phase',{phase:'installing',title:'正在安装 '+spec.appId});
    if(spec.physical) {
      if(!prepareOnly || !spec.autoIOS || field(artifact,'DTPlatformName')!=='iphoneos')throw Error('需要已签名的真机构建');
      await command('/usr/bin/codesign',['--verify','--strict',artifact],cwd);
      await command('/usr/bin/xcrun',['devicectl','device','install','app','--device',device,artifact],cwd);
      const apps=JSON.parse(capture('/usr/bin/xcrun',['devicectl','device','info','apps','--device',device,'--bundle-id',spec.appId,'--quiet','--json-output','-']));
      if(!apps.result?.apps?.some(a=>a.bundleIdentifier===spec.appId && String(a.bundleVersion)===field(artifact,'CFBundleVersion')))
        throw Error('真机应用已提交安装，版本未确认，请在手机上核实');
    } else {
      await command('/usr/bin/xcrun',['simctl','install',device,artifact],cwd);
      const installed=capture('/usr/bin/xcrun',['simctl','get_app_container',device,spec.appId,'app']);
      if(await sha(inside(installed,binary))!==digest || await sha(join(installed,'Info.plist'))!==await sha(join(artifact,'Info.plist')))throw Error('iOS 安装校验失败');
    }
    version=field(artifact,'CFBundleShortVersionString')+' ('+field(artifact,'CFBundleVersion')+')';
  }else{
    if(!statSync(artifact).isFile() || !artifact.endsWith('.apk'))throw Error('需要单个 APK');
    const tools=join(buildEnv.ANDROID_HOME??buildEnv.ANDROID_SDK_ROOT,'build-tools');
    const versions=readdirSync(tools).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
    const badging=capture(join(tools,versions[0],'aapt'),['dump','badging',artifact]);
    if(badging.match(/^package: name='([^']+)'/m)?.[1]!==spec.appId)throw Error('Android 构建的 package ID 不匹配');
    digest=await sha(artifact);
    const deviceArgs=await androidTarget(device);
    await command(adb,[...deviceArgs,'install','-r',artifact],cwd);
    const apk=capture(adb,[...deviceArgs,'shell','pm','path',spec.appId]).split('\n').find(line=>line.startsWith('package:')&&line.endsWith('/base.apk'));
    if(!apk)throw Error('Android 包未安装：'+spec.appId);
    const installed=join(output,'installed.apk');
    await command(adb,[...deviceArgs,'pull',apk.slice(8),installed],cwd);
    if(await sha(installed)!==digest)throw Error('Android 安装校验失败');
    const details=capture(adb,[...deviceArgs,'shell','dumpsys','package',spec.appId]);
    version=(details.match(/versionName=(\S+)/)?.[1]??'')+' ('+(details.match(/versionCode=(\d+)/)?.[1]??'')+')';
  }
  const receipt={platform,device,appId:spec.appId,version,sha256:digest,digestOf:platform==='ios'?'executable':'apk',
    ...(spec.autoIOS && {scheme:spec.scheme,provider:spec.provider}),
    repository:basename(origin.repository),revision:origin.revision,commit:origin.commit};
  emit('source.install',receipt);
  return receipt;
}
let testing=false;
try {
  for (const {repository,commit,checkout} of checkouts.values()) {
    emit('run.phase',{phase:'building',title:'检出 '+basename(repository)+' '+commit.slice(0,8)});
    await command('git',['clone','--local','--no-hardlinks','--no-checkout','--',repository,checkout],output);
    await command('git',['-c','core.hooksPath=/dev/null','checkout','--detach',commit],checkout);
    if(capture('git',['-C',checkout,'rev-parse','HEAD'])!==commit)throw Error('源码检出版本不符');
  }
  const builds=[];
  for(const [platform,spec] of Object.entries(source.platforms)) {
    try {builds.push(await build(platform,spec));}
    catch(error) {
      if(!cancelled)emit('source.failure',{platform,code:classifyBuild(error.message)??'build_error'});
      throw error;
    }
  }
  const receipt={app:source.app,revision:source.revision,commit:source.commit,builds};
  writeFileSync(join(output,'source.json'),JSON.stringify(receipt,null,2));
  testing=true;
  if(!prepareOnly)await command(process.execPath,testArgs,process.cwd(),{runner:true,env:{...process.env,TESTLAB_SOURCE_RECEIPT:JSON.stringify(receipt)}});
} catch(error) {
  if(!testing){
    const message=String(error.message);
    emit('runner.error',{message:message.length<=2500?message:message.slice(0,1200)+'\n…\n'+message.slice(-1290)});
  }
  process.exitCode=1;
} finally {
  rmSync(checkoutRoot,{recursive:true,force:true});
  rmSync(join(output,'installed.apk'),{force:true});
}
