import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { adb } from './devices.mjs';
const exec = promisify(execFile);
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(),'Library/Android/sdk');
const dirNames = async dir => (await readdir(dir,{withFileTypes:true}).catch(()=>[])).filter(e=>e.isDirectory()).map(e=>e.name);
export async function imageOptions() {
  const base=join(sdk,'system-images'); const images=[];
  for (const release of await dirNames(base)) for(const variant of await dirNames(join(base,release))) for(const arch of await dirNames(join(base,release,variant))) {
    const folder=join(base,release,variant,arch);
    const metadata=await readFile(join(folder,'source.properties'),'utf8').catch(()=>'');
    if(!metadata) continue;
    images.push({platform:'android',kind:'image',id:['system-images',release,variant,arch].join(';'),name:`Pixel 7 · ${variant} · ${arch}`,runtime:'Android API '+release.replace('android-',''),state:'available'});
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
export async function stableAndroid(devices){
  return Promise.all(devices.map(async d=>{
    if(d.platform!=='android'||d.kind!=='emulator')return d;
    const read = async args => {
      try {
        const {stdout} = await exec(adb,['-s',d.id,...args],{timeout:3000});
        const name = stdout.trim().split(/\r?\n/)[0];
        return name && name!=='OK' && !name.startsWith('KO:') ? name : null;
      } catch { return null; }
    };
    const avd = await read(['shell','getprop','ro.boot.qemu.avd_name']) ?? await read(['emu','avd','name']);
    return avd ? {...d,id:avd,serial:d.id} : null;
  })).then(all=>all.filter(Boolean));
}
