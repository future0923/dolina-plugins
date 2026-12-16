// Build and install inside the existing run's process group and device leases.
import {spawn, execFileSync} from 'node:child_process';
import {writeFileSync,writeSync,realpathSync,readFileSync,statSync,readdirSync,rmSync,createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {basename,join,resolve,relative,isAbsolute,sep} from 'node:path';
import {adb} from './devices.mjs';

const [manifest, ...testArgs] = process.argv.slice(2);
const {source, output} = JSON.parse(readFileSync(manifest, 'utf8'));
const checkoutRoot = join(output,'checkout');
// Plans saved before per-platform repositories build every platform from the plan's repository.
const located = spec => ({repository: spec.repository ?? source.repository, commit: spec.commit ?? source.commit, revision: spec.revision ?? source.revision});
const repositories = [...new Set(Object.values(source.platforms).map(spec => located(spec).repository))];
const checkoutOf = repository => join(checkoutRoot, String(repositories.indexOf(repository)));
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
// The scheduler signals the whole process group. Keep the lease until the
// current subprocess exits, and never start the next installation on cancel.
let cancelled = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { cancelled = true; });

function command(bin, args, cwd, options={}) {
  if (cancelled) throw Error('源码运行已取消');
  return new Promise((ok,fail)=>{
    const child=spawn(bin,args,{cwd,env:options.env??buildEnv,stdio:options.runner?['ignore','ignore','inherit',3]:['ignore','pipe','pipe']});
    let tail='';
    for(const stream of [child.stdout,child.stderr].filter(Boolean)){
      stream.setEncoding('utf8').on('data',s=>{tail=(tail+s).slice(-2500);});
    }
    child.once('error',fail);
    child.once('close',(code,signal)=>{
      if (cancelled) fail(Error('源码运行已取消'));
      else if (code===0) ok();
      else fail(Error(bin+' '+(signal??code)+' '+tail));
    });
  });
}
function capture(bin,args) {
  return execFileSync(bin,args,{encoding:'utf8',env:buildEnv,timeout:30000,maxBuffer:8*1024*1024}).trim();
}
async function build(platform, spec) {
  const origin=located(spec);
  const checkout=checkoutOf(origin.repository);
  const cwd=inside(checkout,spec.directory);
  const device=process.env[platform==='ios'?'TESTLAB_IOS_UDID':'TESTLAB_ANDROID_SERIAL'];
  if (!device) throw Error('未配置测试设备：'+platform);
  emit('run.phase',{phase:'building',title:platform+' · '+origin.revision+' · '+origin.commit.slice(0,8)});
  const [bin,...args]=spec.command;
  await command(bin,args,cwd);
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
    await command('/usr/bin/xcrun',['simctl','install',device,artifact],cwd);
    const installed=capture('/usr/bin/xcrun',['simctl','get_app_container',device,spec.appId,'app']);
    if(await sha(inside(installed,binary))!==digest || await sha(join(installed,'Info.plist'))!==await sha(join(artifact,'Info.plist')))throw Error('iOS 安装校验失败');
    version=field(installed,'CFBundleShortVersionString')+' ('+field(installed,'CFBundleVersion')+')';
  }else{
    if(!statSync(artifact).isFile() || !artifact.endsWith('.apk'))throw Error('需要单个 APK');
    const tools=join(buildEnv.ANDROID_HOME??buildEnv.ANDROID_SDK_ROOT,'build-tools');
    const versions=readdirSync(tools).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
    const badging=capture(join(tools,versions[0],'aapt'),['dump','badging',artifact]);
    if(badging.match(/^package: name='([^']+)'/m)?.[1]!==spec.appId)throw Error('Android 构建的 package ID 不匹配');
    digest=await sha(artifact);
    const deviceArgs=['-s',device];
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
    repository:basename(origin.repository),revision:origin.revision,commit:origin.commit};
  emit('source.install',receipt);
  return receipt;
}
let testing=false;
try {
  for(const repository of repositories){
    const {commit}=located(Object.values(source.platforms).find(spec=>located(spec).repository===repository));
    const checkout=checkoutOf(repository);
    emit('run.phase',{phase:'building',title:'检出 '+basename(repository)+' '+commit.slice(0,8)});
    await command('git',['clone','--local','--no-hardlinks','--no-checkout','--',repository,checkout],output);
    await command('git',['-c','core.hooksPath=/dev/null','checkout','--detach',commit],checkout);
    if(capture('git',['-C',checkout,'rev-parse','HEAD'])!==commit)throw Error('源码检出版本不符');
  }
  const builds=[];
  for(const [platform,spec] of Object.entries(source.platforms)) builds.push(await build(platform,spec));
  const receipt={app:source.app,revision:source.revision,commit:source.commit,builds};
  writeFileSync(join(output,'source.json'),JSON.stringify(receipt,null,2));
  testing=true;
  await command(process.execPath,testArgs,process.cwd(),{runner:true,env:{...process.env,TESTLAB_SOURCE_RECEIPT:JSON.stringify(receipt)}});
} catch(error) {
  if(!testing)emit('runner.error',{message:String(error.message).slice(-2500)});
  process.exitCode=1;
} finally {
  rmSync(checkoutRoot,{recursive:true,force:true});
  rmSync(join(output,'installed.apk'),{force:true});
}
