import {mutation} from './writer.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { join, extname, isAbsolute, basename } from 'node:path';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createAndroid,imageOptions,stableAndroid,startAndroid } from './android-fleet.mjs';
import {lockDevice} from './device-lock.mjs';
import {exploring} from './explore.mjs';
import { deviceList, adb } from './devices.mjs';

const run = promisify(execFile);
const ios = (...args) => run('/usr/bin/xcrun', ['simctl', ...args], {timeout:45000});
const inflight = new Set();

export async function deviceOptions() {
  const {devices,issues} = await deviceList();
  const options = devices.filter(d => d.kind === 'device' || d.kind === 'simulator').map(d => ({...d,
    label: d.runtime?.replace(/^.*\.iOS-/, 'iOS ').replaceAll('-', '.') || d.platform}));
  return {options,issues};
}

// Display fields the host draws as they are: model name, system version and device frame.
function presented(device) {
  const simulatorModel = device.kind === 'simulator' && device.platform === 'ios'
    ? device.deviceType?.replace(/^com\.apple\.CoreSimulator\.SimDeviceType\./, '').replaceAll('-', ' ') : '';
  const model = simulatorModel || device.name;
  const os = device.runtime?.split('.iOS-')[1] ? `iOS ${device.runtime.split('.iOS-')[1].replaceAll('-', '.')}`
    : device.runtime || (device.platform === 'ios' ? 'iOS' : 'Android');
  return {...device, model, os, frame: device.platform === 'ios' && !model.includes('iPad') ? 'island' : 'plain'};
}

async function screen(device) {
  const temp = await mkdtemp(join(tmpdir(), 'testlab-screen-'));
  const raw = join(temp,'screen.png'), small = join(temp,'preview.jpg');
  try {
    if (device.platform === 'ios') await ios('io',device.id,'screenshot',raw);
    else {
      const {stdout} = await run(adb,['-s',device.id,'exec-out','screencap','-p'],{encoding:'buffer',maxBuffer:12*1024*1024,timeout:8000});
      const {writeFile} = await import('node:fs/promises'); await writeFile(raw,stdout);
    }
    await run('/usr/bin/sips',['-Z','340','-s','format','jpeg',raw,'--out',small],{timeout:5000});
    return (await readFile(small)).toString('base64');
  } finally { await rm(temp,{recursive:true,force:true}); }
}

export async function fleet(service, inventory) {
  const entries = service.db.prepare('SELECT * FROM devices ORDER BY rowid').all();
  const detected=await stableAndroid(inventory.devices);
  const devices = [];
  for (const entry of entries) {
    const model = JSON.parse(entry.model);
    const live = detected.find(d => d.platform === model.platform && d.id === model.id);
    const online = live?.state === 'Booted' || live?.state === 'device';
    const booting = live?.state === 'Booting' || live?.state === 'Creating';
    let preview = entry.preview;
    if (online && model.kind !== 'device' && (!entry.captured || Date.now() - entry.captured > 30000)) {
      const fresh = await screen({...model,id:live.serial??live.id}).catch(() => null);
      if (fresh) { mutation(service.db, 'preview').run(fresh, Date.now(),entry.key); preview = fresh; }
    }
    const held = [...service.active.entries()].find(([,slot]) => slot.deviceIds?.includes(`${model.platform}:${live?.serial??model.id}`));
    const lease=exploring(service,model.platform,model.id);
    devices.push({...presented(model),state:held||lease?'busy':booting?'booting':online?'idle':'offline',preview,holder:held?.[0]??lease?.id,holderKind:lease?'exploration':'run',
      sourceConversation:held?.[1].sourceConversation??lease?.owner,estimatedReleaseAt:held?.[1].estimatedReleaseAt??lease?.expires,managed:!!entry.managed,
      note:lease?'设备正用于探索':held?'当前运行正在使用这台设备':booting?'正在启动系统':online?(entry.build ? `已安装 ${entry.build}`:'已连接，可以运行测试'):
        model.kind==='device'?'检查 USB 线和手机上的调试授权。':'模拟器已关机。',
      canReset:!!entry.managed && model.platform==='ios' && !held && !lease && online});
  }
  const candidates = [...await imageOptions(),...detected.filter(d=>!entries.some(e=>e.key===`${d.platform}:${d.id}`) || d.kind === "simulator")];
  return {devices,candidates:candidates.map(presented),issues:inventory.issues,
    reset:{unavailable:'仅可重置 Test Lab 管理的空闲 iOS 模拟器',
      warning:'抹掉这台模拟器里的 App、数据和登录状态，恢复到 Test Lab 创建时的样子，无法撤销。只有 Test Lab 创建的模拟器可以重置。'}};
}

export async function deviceAction(service, {action,id,platform,path}) {
  const key = `${platform}:${id}`;
  if (inflight.has(key)) throw Error('设备操作正在执行');
  inflight.add(key);let release;
  try {
    const inventory = await deviceList();
    const found = (await stableAndroid(inventory.devices)).find(d=>d.id===id && d.platform===platform);
    const save = (device,managed) => mutation(service.db, 'register').run(`${device.platform}:${device.id}`,JSON.stringify(device),managed);
    if (action==='register') {
      if (!found) throw Error('设备已断开，请重新检测');
      save(found,0); return {id};
    }
    if (action==='create' && platform==='android') {const model=await createAndroid(service.dir,id);save(model,1);await startAndroid(service.dir,model.id);return {id:model.id};}
    if (action==='create' && found?.platform==='ios' && found.deviceType) {
      const name = `Test Lab · ${found.name} · ${randomUUID().slice(0,6)}`;
      const created = (await ios('create', name, found.deviceType, found.runtime)).stdout.trim();
      save({...found,name:found.name,id:created},1);
      await ios('boot',created); return {id:created};
    }
    const entry = service.db.prepare('SELECT * FROM devices WHERE key=?').get(key);
    if(action==='start' && entry?.managed && platform==='android' && !found){await startAndroid(service.dir,id);return {id};}
    if (!entry || !found) throw Error('设备未登记或已断开');
    release=lockDevice(service,platform,found.serial??id);
    if ([...service.active.values()].some(s=>s.deviceIds?.includes(`${platform}:${found.serial??id}`))) throw Error('设备正由测试占用');
    if (action==='start' && platform==='ios' && found.kind==='simulator') await ios('boot',id);
    else if (action==='reset' && entry.managed && platform==='ios' && found.kind==='simulator') {
      await ios('shutdown',id); await ios('erase',id);
      mutation(service.db, 'reset').run(key);
      await run('/usr/bin/xcrun',['simctl','bootstatus',id,'-b'],{timeout:180000});
    } else if (action==='install' && typeof path==='string' && isAbsolute(path)) {
      const file = await stat(path);
      if (platform==='ios' && found.kind==='simulator' && extname(path)==='.app' && file.isDirectory()) await ios('install',id,path);
      else if (platform==='ios' && found.kind==='device' && extname(path)==='.app' && file.isDirectory()) await run('/usr/bin/xcrun',['devicectl','device','install','app','--device',id,path],{timeout:90000});
      else if (platform==='android' && extname(path)==='.apk' && file.isFile()) await run(adb,['-s',found.serial??id,'install','-r',path],{timeout:90000});
      else throw Error('请选择适用于此设备的 .app 或 .apk 构建');
      mutation(service.db, 'install').run(basename(path),key);
    } else throw Error('设备不支持此操作');
    return {id};
  } finally {release?.(); inflight.delete(key); }
}
