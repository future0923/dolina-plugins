import {spawn} from 'node:child_process';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {imagePackage,imageFiles,imageReady} from './android-fleet.mjs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {doctor} from './devices.mjs';
import {detectXcodeTool,installXcodeTool} from './xcode-tools.mjs';
import {prepareDevice,version} from './agent-device.mjs';

const sdk=process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(),'Library','Android','sdk');
const image=join(sdk,...imagePackage.split(';'));
const manager=join(sdk,'cmdline-tools','latest','bin','sdkmanager');
// sdkmanager treats a leftover package.xml as an installed image, even if
// every partition is gone. Fetch into an empty SDK with the same accepted
// license, then restore only missing files from the same revision.
function prepareImageRoot(){
  if(!existsSync(join(image,'package.xml')) || imageReady(image))return sdk;
  const temp=mkdtempSync(join(sdk,'.testlab-image-'));
  try{
    for(const file of ['licenses/android-sdk-license','licenses/android-sdk-arm-dbt-license','emulator/package.xml','emulator/source.properties']){
      if(!existsSync(join(sdk,file)))continue;
      mkdirSync(join(temp,file.split('/')[0]),{recursive:true});
      copyFileSync(join(sdk,file),join(temp,file));
    }
    return temp;
  }catch(error){rmSync(temp,{recursive:true,force:true});throw error;}
}
function verifyImage(root){
  const staged=join(root,...imagePackage.split(';'));
  if(!imageReady(staged))throw Error('安装后系统镜像文件仍不完整');
  if(root===sdk)return;
  const metadata=dir=>readFileSync(join(dir,'source.properties'));
  if(!metadata(staged).equals(metadata(image)))throw Error('系统镜像版本不一致，请在 Android Studio 中重新安装');
  for(const file of imageFiles){
    const target=join(image,file);
    // No overwrites, even when Android Studio installs concurrently.
    if(!existsSync(target))linkSync(join(staged,file),target);
  }
  if(!imageReady(image))throw Error('系统镜像损坏，请在 Android Studio 中重新安装');
}
export async function environment(service) {
  const running=['running','cancelling'].includes(service.repair?.state);
  if (!running || !service.toolVersions) service.toolVersions=await doctor(service);
  const {items}=service.toolVersions;
  const base=['xcode','node','agent-device','java'].map(id=>{
    const item=items.find(x=>x.id===id);
    if (id==='agent-device') {
      const ready=item.state==='ok';
      return {...item,title:'agent-device '+version,detail:'用于 iOS 和 Android 探索与回归'+
        (ready?'':'，安装到插件数据目录'),fixIcon:'download',fix:ready?null:'安装'};
    }
    if(item.state!=='ok')return item;
    const found=item.detail.match(/\d+(?:\.\d+)*/)?.[0];
    return {...item,title:item.title+(found?' '+found:''),detail:{xcode:'iOS 模拟器运行和构建',node:'运行 testlabd 和测试工程',java:'Android 构建'}[id]};
  });
  const installed=imageReady(image);
  base.push({id:'android-image',title:'Android 17 模拟器镜像',state:installed?'ok':'missing',detail:imagePackage,fixIcon:'download',fix:!installed&&existsSync(manager)?'安装':null});
  if(process.platform==='darwin') {
    const tool=await detectXcodeTool(service);
    base.splice(1,0,{id:'xcodebuildmcp',title:'XcodeBuildMCP（可选）',state:tool?'ok':'optional',
      detail:tool?'已接入 '+tool.version+' · 辅助 Agent 识别工程和构建方案':'当前使用 Xcode 原生工具。安装到插件目录后，可辅助 Agent 识别工程和构建方案',
      fixIcon:'download',fix:tool?null:'安装'});
  }
  const task=service.repair;
  return {items:base,background:service.background(),repair:task?{id:task.id,state:task.state,progress:task.progress,detail:task.detail}:null};
}
export function repair(service,{id,action},gesture=false) {
  if(id==='xcodebuildmcp' && (!gesture || process.platform!=='darwin'))
    throw Error('请由用户点击设置 → 插件 → Test Lab → 环境检查中的安装按钮，跳过仍可使用 Xcode');
  if(action==='cancel') {
    if(service.repair?.id!==id || service.repair.state!=='running')throw Error('没有正在进行的修复');
    service.repair.state='cancelling';
    if (service.repair.controller) service.repair.controller.abort();
    else service.repair.child.kill('SIGTERM');
    return {state:'cancelling'};
  }
  if(action!=='start' || !['agent-device','android-image','xcodebuildmcp'].includes(id))throw Error('不支持的修复操作');
  if(['running','cancelling'].includes(service.repair?.state))throw Error('另一个修复正在执行');
  if(id==='xcodebuildmcp') {
    const job={id,state:'running',controller:new AbortController(),detail:'正在安装 XcodeBuildMCP'};
    service.repair=job;
    installXcodeTool(service,job.controller.signal).then(()=>{
      job.state='done';job.detail='XcodeBuildMCP 已就绪';
    },()=>{
      job.state=job.controller.signal.aborted?'cancelled':'error';
      job.detail=job.state==='cancelled'?'已取消':'安装或校验失败，请检查 npm 和网络，仍可使用 Xcode';
    }).finally(()=>service.changes.emit('finished'));
    return {state:'running'};
  }
  if(id==='agent-device'){
    // The tool waits for a result. A user-initiated repair polls environment_check.
    void prepareDevice(service).catch(()=>{});
    return {state:'running'};
  }
  const root=prepareImageRoot();
  const cleanup=()=>{if(root!==sdk)rmSync(root,{recursive:true,force:true});};
  let child;
  try{child=spawn(manager,['--sdk_root='+root,imagePackage],{stdio:['ignore','pipe','pipe']});}
  catch(error){cleanup();throw error;}
  const job={id,state:'running',progress:null,detail:'正在下载系统镜像',child};service.repair=job;
  let last='';
  const onData=part=>{const text=String(part);last=(last+text).slice(-1200);if(id==='android-image'){const matches=[...last.matchAll(/(\d{1,3})%/g)];if(matches.length)job.progress=Math.min(100,Number(matches.at(-1)[1]));}};
  child.stdout.on('data',onData);child.stderr.on('data',onData);
  let failed;
  child.once('error',error=>{failed=error;});
  child.once('close',code=>{
    try{
      if(job.state==='cancelling'){job.state='cancelled';job.detail='已取消';return;}
      if(failed)throw failed;
      if(code!==0)throw Error(last.trim().slice(-320)||'系统镜像安装失败');
      verifyImage(root);
      job.state='done';job.detail='修复完成';
    }catch(error){
      job.state='error';job.detail=error.message;
    }finally{
      try{cleanup();}catch{job.detail+='，临时目录清理失败';}
      service.changes.emit('finished');
    }
  });
  return {state:'running'};
}
