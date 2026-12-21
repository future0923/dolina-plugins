import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { readdir, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { adb } from './devices.mjs';
const exec = promisify(execFile);
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(),'Library/Android/sdk');
const dirNames = async dir => (await readdir(dir,{withFileTypes:true}).catch(()=>[])).filter(e=>e.isDirectory()).map(e=>e.name);
export const imagePackage='system-images;android-37.0;google_apis;arm64-v8a';
export const imageFiles=['system.img','ramdisk.img','vendor.img','encryptionkey.img'];
export function imageReady(folder){
  try{
    return imageFiles.every(file=>{
      const info=statSync(join(folder,file));
      return info.isFile() && info.size>0;
    });
  }catch{return false;}
}
export async function imageOptions() {
  const base=join(sdk,'system-images'); const images=[];
  for (const release of await dirNames(base)) for(const variant of await dirNames(join(base,release))) for(const arch of await dirNames(join(base,release,variant))) {
    const folder=join(base,release,variant,arch);
    const metadata=await readFile(join(folder,'source.properties'),'utf8').catch(()=>'');
    const id=['system-images',release,variant,arch].join(';');
    // Only enforce this partition layout for the image we install.
    if(!metadata || (id===imagePackage && !imageReady(folder))) continue;
    images.push({platform:'android',kind:'image',id,name:`Pixel 7 · ${variant} · ${arch}`,runtime:'Android API '+release.replace('android-',''),state:'available'});
  }
  return images;
}
export async function createAndroid(dir,id) {
  const choice=(await imageOptions()).find(d=>d.id===id);if(!choice)throw Error('系统镜像已变更，请重新检测');
  const avdDir=join(dir,'avd');await mkdir(avdDir,{recursive:true,mode:0o700});
  const name=`TestLab_${randomUUID().replaceAll('-','')}`;
  const env={...process.env,ANDROID_AVD_HOME:avdDir};
  await new Promise((resolve,reject)=>{const child=execFile(join(sdk,'cmdline-tools/latest/bin/avdmanager'),['create','avd','-n',name,'-k',id,'-d','pixel_7'],{env,timeout:60000},e=>e?reject(e):resolve());child.stdin.end('no\n');});
  const ini=join(avdDir,name+'.ini');const config=await readFile(ini,'utf8');
  const api=/;android-(\d+)/.exec(id)?.[1];if(api && config.includes('target=android-0'))await writeFile(ini,config.replace(/^target=android-0$/m,'target=android-'+api));
  return {id:name,platform:'android',kind:'emulator',name:'Pixel 7',runtime:choice.runtime,state:'offline'};
}
export async function startAndroid(dir,id){
  const child=spawn(join(sdk,'emulator/emulator'),['-avd',id,'-no-window','-no-audio','-no-snapshot'],{env:{...process.env,ANDROID_AVD_HOME:join(dir,'avd')},stdio:'ignore',detached:true});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();
}
function duplicates(values) {
  const seen=new Set(), conflicts=new Set();
  for(const value of values) {
    if(seen.has(value))conflicts.add(value);
    seen.add(value);
  }
  return conflicts;
}

// ADB assigns a fresh transport to an AVD on each boot. Only the AVD name
// can be used as a registration key. Never guess when names or transports
// overlap, including a name that happens to match a physical device ID.
export async function stableAndroid(devices,issues=[],run=exec){
  const transports=duplicates(devices.filter(d=>d.platform==='android').map(d=>d.serial??d.id));
  const found=await Promise.all(devices.map(async d=>{
    if(d.platform!=='android')return d;
    const serial=d.serial??d.id;
    if(transports.has(serial))return null;
    if(d.kind!=='emulator')return d;
    if(!/^emulator-\d+$/.test(serial))return null;
    const read = async args => {
      try {
        const {stdout} = await run(adb,['-s',serial,...args],{timeout:3000});
        const name = stdout.trim().replace(/\r?\nOK$/,'');
        return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,159}$/.test(name) &&
          name!=='OK' && !/^emulator-\d+$/.test(name) ? name : null;
      } catch { return null; }
    };
    const avd = await read(['shell','getprop','ro.boot.qemu.avd_name']) ?? await read(['emu','avd','name']);
    return avd ? {...d,id:avd,serial} : null;
  }));
  const names=duplicates(found.filter(d=>d?.platform==='android').map(d=>d.id));
  if(names.size||transports.size)issues.push({platform:'android',message:'Android 设备标识重复，请关闭同名模拟器或为其改名后重新检测。'});
  if(found.some((d,i)=>!d&&!transports.has(devices[i].serial??devices[i].id)))
    issues.push({platform:'android',message:'无法识别部分 Android 模拟器的 AVD 名称，请等待启动完成后重新检测。'});
  return found.filter(d=>d && (d.platform!=='android'||!names.has(d.id)));
}
