import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {doctor} from './devices.mjs';
import {prepareDevice,version} from './agent-device.mjs';

const sdk=process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(),'Library','Android','sdk');
const imagePackage='system-images;android-37.0;google_apis;arm64-v8a';
const image=join(sdk,...imagePackage.split(';'),'system.img');
const manager=join(sdk,'cmdline-tools','latest','bin','sdkmanager');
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
  base.push({id:'android-image',title:'Android 17 模拟器镜像',state:existsSync(image)?'ok':'missing',detail:imagePackage,fixIcon:'download',fix:!existsSync(image)&&existsSync(manager)?'安装':null});
  const task=service.repair;
  return {items:base,background:service.background(),repair:task?{id:task.id,state:task.state,progress:task.progress,detail:task.detail}:null};
}
export function repair(service,{id,action}) {
  if(action==='cancel') {
    if(service.repair?.id!==id || service.repair.state!=='running')throw Error('没有正在进行的修复');
    service.repair.state='cancelling';
    if (service.repair.controller) service.repair.controller.abort();
    else service.repair.child.kill('SIGTERM');
    return {state:'cancelling'};
  }
  if(action!=='start' || !['agent-device','android-image'].includes(id))throw Error('不支持的修复操作');
  if(['running','cancelling'].includes(service.repair?.state))throw Error('另一个修复正在执行');
  if(id==='agent-device'){
    // The tool waits for a result. A user-initiated repair polls environment_check.
    void prepareDevice(service).catch(()=>{});
    return {state:'running'};
  }
  const child=spawn(manager,['--sdk_root='+sdk,imagePackage],{stdio:['ignore','pipe','pipe']});
  const job={id,state:'running',progress:null,detail:'正在下载系统镜像',child};service.repair=job;
  let last='';
  const onData=part=>{const text=String(part);last=(last+text).slice(-1200);if(id==='android-image'){const matches=[...last.matchAll(/(\d{1,3})%/g)];if(matches.length)job.progress=Math.min(100,Number(matches.at(-1)[1]));}};
  child.stdout.on('data',onData);child.stderr.on('data',onData);
  child.on('error',error=>{job.state='error';job.detail=error.message;});
  child.on('close',code=>{if(job.state==='error')return;job.state=job.state==='cancelling'?'cancelled':code===0?'done':'error';job.detail=job.state==='error'?last.trim().slice(-320):job.state==='done'?'修复完成':'已取消';service.changes.emit('finished');});
  return {state:'running'};
}
