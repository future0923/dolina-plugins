import {proxyTag} from './network.mjs';
import {mutation} from './writer.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { join, extname, isAbsolute, basename, dirname } from 'node:path';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createAndroid,imageOptions,stableAndroid,startAndroid } from './android-fleet.mjs';
import {lockDevice,maintainSimulator,syncSimulators} from './device-lock.mjs';
import {exploring} from './explore.mjs';
import { deviceList, adb } from './devices.mjs';
import {inventory} from './readiness.mjs';

const run = promisify(execFile);
const ios = (...args) => run('/usr/bin/xcrun', ['simctl', ...args], {timeout:45000});
const inflight = new Set();

export async function deviceOptions(service) {
  const {devices,issues} = await (service?.inventory??inventory)();
  const options = devices.map(d => ({...d,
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
    if (device.platform === 'ios' && device.kind === 'device') {
      await run('/usr/bin/xcrun',['devicectl','device','capture','screenshot','--quiet','--timeout','7',
        '--device',device.id,'--destination',raw],{timeout:9500});
    } else if (device.platform === 'ios') await ios('io',device.id,'screenshot',raw);
    else {
      const {stdout} = await run(adb,['-s',device.id,'exec-out','screencap','-p'],{encoding:'buffer',maxBuffer:12*1024*1024,timeout:8000});
      const {writeFile} = await import('node:fs/promises'); await writeFile(raw,stdout);
    }
    for (const size of device.kind === 'device' ? ['1440','800'] : ['340']) {
      await run('/usr/bin/sips',['-Z',size,'-s','format','jpeg','-s','formatOptions','75',raw,'--out',small],{timeout:5000});
      const bytes = await readFile(small);
      if (bytes.length <= 720000) return bytes.toString('base64');
    }
    throw Error('截图过大');
  } finally { await rm(temp,{recursive:true,force:true}); }
}

// Booted and adb "device" both precede the OS being usable. Probe without
// -b: reading the fleet must never boot a powered-off simulator.
export async function simulatorReady(live, exec = run) {
  try {
    if (live.platform === 'ios') {
      await exec('/usr/bin/xcrun',['simctl','bootstatus',live.id],{timeout:1200});
      // bootstatus completes after migration, while the Apple logo may
      // still be visible. SpringBoard posts a non-zero startup state later.
      const signal = 'com.apple.springboard.finishedstartup';
      const {stdout} = await exec('/usr/bin/xcrun',['simctl','spawn',live.id,'notifyutil','-g',signal],{timeout:2000});
      const [name, value] = stdout.trim().split(/\s+/);
      return name === signal && Number(value) > 0;
    }
    const {stdout} = await exec(adb,['-s',live.serial,'shell','getprop','sys.boot_completed'],{timeout:1200});
    return stdout.trim() === '1';
  } catch { return false; }
}

// An AVD may take several scans to appear on adb after the process spawns.
const startupLimit = 180_000;
export async function deviceState(service, model, live, ready = simulatorReady, now = Date.now()) {
  const connected = live?.state === 'Booted' || live?.state === 'device';
  if (model.kind === 'device') return connected ? 'idle' : 'offline';
  const key = model.platform + ':' + model.id;
  const starts = service.simulatorStarts ??= new Map();
  const pending = starts.get(key);
  if (connected && await ready(live)) {
    // SpringBoard can report completion during the fade from the boot logo.
    // Confirm on the next inventory read before caching the first screen.
    if (live.platform === 'ios' && pending && !pending.confirming) {
      pending.confirming = true;
      return 'booting';
    }
    starts.delete(key);
    return 'idle';
  }
  if (!pending && !connected && !['Booting','Creating'].includes(live?.state)) return 'offline';
  const since = pending?.since ?? now;
  starts.set(key,{since});
  return now - since < startupLimit ? 'booting' : 'timeout';
}

async function startSimulator(service, platform, id) {
  if (platform === 'android') await startAndroid(service.dir,id);
  else await ios('boot',id);
  (service.simulatorStarts ??= new Map()).set(platform+':'+id, {since:Date.now()});
}

// Only the ID created by simctl in this Test Lab profile proves ownership.
// A registration, a matching model or a "Test Lab" name is insufficient.
function simulatorRecords(service) {
  const records = new Map();
  service.projectDatabases((db, _info, file) => {
    const rows = db.prepare("SELECT key, model, managed FROM devices WHERE key LIKE 'ios:%'").all();
    if (!rows.length) return;
    const queued = db.prepare("SELECT params FROM runs WHERE ended IS NULL AND state='queued'").all()
      .map(row => JSON.parse(row.params));
    for (const row of rows) {
      const model = JSON.parse(row.model);
      if (model.platform !== 'ios' || model.kind !== 'simulator' || row.key !== 'ios:' + model.id) continue;
      const record = records.get(row.key) ?? {managed:false, projects:[], queued:false};
      record.managed ||= row.managed === 1;
      record.projects.push(basename(dirname(file)));
      record.queued ||= queued.some(p => p.iosDevice ? p.iosDevice === model.id : p.projects?.includes('ios'));
      records.set(row.key, record);
    }
  }, {includeUnlisted:true});
  return records;
}

function eligible(model, live, record, state) {
  return !!record?.managed && !record.queued && model.platform === 'ios' && model.kind === 'simulator'
    && live?.kind === 'simulator' && live.platform === 'ios' && model.id === live.id
    && ((state === 'idle' && live.state === 'Booted') || (state === 'offline' && live.state === 'Shutdown'));
}

export async function fleet(service, scan) {
  const locked = syncSimulators(service);
  const entries = service.db.prepare('SELECT * FROM devices ORDER BY rowid').all();
  const records = entries.some(e => e.key.startsWith('ios:')) ? simulatorRecords(service) : new Map();
  const issues=[...(scan.issues??[])];
  const detected=await stableAndroid(scan.devices,issues);
  const devices = await Promise.all(entries.map(async entry => {
    const model = JSON.parse(entry.model);
    const live = detected.find(d => d.platform === model.platform && d.id === model.id && d.kind === model.kind);
    if(model.kind==='emulator') model.serial=live?.serial;
    const starting = service.simulatorStarts?.has(entry.key);
    const state = await deviceState(service, model, live);
    const online = state === 'idle';
    const booting = state === 'booting';
    let captured = entry.captured;
    let preview = starting || !online || model.kind === 'device' ? null : entry.preview;
    if (online && model.kind !== 'device' && (starting || !entry.captured || Date.now() - entry.captured > 30000)) {
      const fresh = await screen({...model,id:live.serial??live.id}).catch(() => null);
      if (fresh) { captured = Date.now(); mutation(service.db, 'preview').run(fresh,captured,entry.key); preview = fresh; }
    }
    const held = [...service.active.entries()].find(([,slot]) => slot.deviceIds?.includes(`${model.platform}:${live?.serial??model.id}`));
    const lease=exploring(service,model.platform,model.id);
    const record = records.get(entry.key);
    const busy = held || lease || locked.has(entry.key) || inflight.has(entry.key);
    const available = !busy && eligible(model, live, record, state);
    return {...presented(model),proxy:proxyTag(service,entry.key,live?.serial),state:busy?'busy':booting?'booting':online?'idle':'offline',preview,captured:preview ? captured : null,holder:held?.[0]??lease?.id,holderKind:lease?'exploration':'run',
      sourceConversation:held?.[1].sourceConversation??lease?.owner,estimatedReleaseAt:held?.[1].estimatedReleaseAt??lease?.expires,managed:record?.managed ?? !!entry.managed,
      note:lease?'设备正用于探索':held?'当前运行正在使用这台设备':busy?'设备正被占用':booting?'正在启动系统':online?(entry.build ? `已安装 ${entry.build}`:'已连接，可以运行测试'):
        state==='timeout'?'启动超时，请重新检测。':model.kind==='device'?'检查 USB 线和手机上的调试授权。':'模拟器已关机。',
      canReset:available,canDelete:available};
  }));
  const candidates = [...await imageOptions(),...detected.filter(d=>!entries.some(e=>e.key===`${d.platform}:${d.id}`) || d.kind === "simulator")];
  return {devices,candidates:candidates.map(presented),issues,
    reset:{unavailable:'仅可重置 Test Lab 管理的空闲 iOS 模拟器',
      warning:'保留这台模拟器，清空所有应用、数据和登录状态后重新启动。所有使用这台设备的项目都会受到影响，无法撤销。'}};
}

// Physical screens belong to the visible device page only. Never put them
// in the fleet cache, database, run artifacts or ordinary tool responses.
export async function devicePreview(service, {platform,id}, gesture, scan = deviceList, capture = screen) {
  if (gesture !== true) throw Error('请在设备页查看截图');
  const entry = service.db.prepare('SELECT model FROM devices WHERE key=?').get(`${platform}:${id}`);
  const model = entry && JSON.parse(entry.model);
  if (!model || model.platform !== platform || model.id !== id || !['ios','android'].includes(platform) ||
      !['device','simulator','emulator'].includes(model.kind)) throw Error('设备未登记');
  const physical = model.kind === 'device';
  const inventory = await scan(physical ? {} : {simulatorPlatforms:[platform]});
  const candidates = inventory.devices.filter(d => d.platform === platform && d.kind === model.kind);
  const live = (platform === 'android' && !physical ? await stableAndroid(candidates) : candidates)
    .find(d => d.id === id);
  if (!live || !['device','Booted'].includes(live.state)) throw Error('设备已断开');
  let preview;
  try { preview = await capture(live.serial ? {...live,id:live.serial} : live); }
  catch { throw Error(physical ? '请解锁设备后重试' : '截图失败，请重试'); }
  if (!physical) {
    // A manual simulator refresh bypasses the 30-second thumbnail cache.
    mutation(service.db, 'preview').run(preview,Date.now(),platform+':'+id);
  }
  return {preview};
}

async function changeSimulator(service, id, operation, {scan = deviceList, execute = ios, ready = simulatorReady} = {}) {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw Error('无效的模拟器 ID');
  const key = 'ios:' + id;
  if (inflight.has(key)) throw Error('设备操作正在执行');
  inflight.add(key);
  try {
    await maintainSimulator(service, id, async publish => {
      const {devices} = await scan({simulatorPlatforms:['ios']});
      const live = devices.find(d => d.platform === 'ios' && d.id === id && d.kind === 'simulator');
      const entry = service.db.prepare('SELECT model FROM devices WHERE key=?').get(key);
      if (!entry || !live) throw Error('模拟器未登记或不存在');
      const model = JSON.parse(entry.model);
      if (model.platform !== 'ios' || model.id !== id || model.kind !== 'simulator') throw Error('设备登记信息不匹配');
      const state = await deviceState(service, model, live, ready);
      const record = simulatorRecords(service).get(key);
      if (record?.queued || exploring(service, 'ios', id) ||
          [...service.active.values(), ...service.waiting.values()].some(s => s.deviceIds?.includes(key)))
        throw Error('设备有运行或排队任务');
      if (!eligible(model, live, record, state)) throw Error('仅可操作 Test Lab 创建的空闲或已关机的 iOS 模拟器');
      if (live.state === 'Booted') await execute('shutdown', id);
      await execute(operation === 'delete' ? 'delete' : 'erase', id);
      publish(record.projects, operation);
      if (operation === 'reset') {
        try { await execute('boot', id); }
        catch { throw Error('数据已清空，重新启动失败，请手动启动模拟器'); }
        (service.simulatorStarts ??= new Map()).set(key, {since:Date.now()});
      }
    });
    return {id};
  } finally { inflight.delete(key); }
}

// Only change the registration in this project. An offline phone must be
// removable without probing the device, running adb or calling Apple tools.
export function unregisterPhone(service, {platform,id}, gesture) {
  if (gesture !== true) throw Error('请在设备页确认移除真机');
  if (!['ios','android'].includes(platform) || typeof id !== 'string' || !id.trim())
    throw Error('无效的真机标识');
  const key = platform+':'+id;
  if (inflight.has(key)) throw Error('设备操作正在执行');
  if (service.network?.key === key) throw Error('请先停止这台真机的网络采集');
  if (exploring(service,platform,id) ||
      [...service.active.values(), ...service.waiting.values()].some(s=>s.deviceIds?.includes(key)))
    throw Error('设备有运行、探索或排队任务');
  const release = lockDevice(service,platform,id);
  try {
    const result = mutation(service.db,'unregisterPhone').run(key,platform,id);
    if (result.changes !== 1) throw Error('未找到匹配的真机登记');
    service.workspaceInventory = undefined;
    return {platform,id};
  } finally { release(); }
}

export async function deleteSimulator(service, id, gesture, deps) {
  if (gesture !== true) throw Error('请在设备页确认删除模拟器');
  return changeSimulator(service, id, 'delete', deps);
}

export async function deviceAction(service, {action,id,platform,path}, gesture, deps) {
  if (action === 'reset' && platform === 'ios') return changeSimulator(service, id, 'reset', deps);
  if (action === 'delete') throw Error('请在设备页确认删除模拟器');
  if (action === 'preview') return devicePreview(service, {platform,id}, gesture);
  const key = `${platform}:${id}`;
  if (inflight.has(key)) throw Error('设备操作正在执行');
  inflight.add(key);let release;
  try {
    const save = (device,managed) => mutation(service.db, 'register').run(`${device.platform}:${device.id}`,JSON.stringify(device),managed);
    if (action === 'create' && platform === 'android') {
      const model = await createAndroid(service.dir,id);
      save(model,1);
      await startSimulator(service,platform,model.id);
      return {id:model.id};
    }
    if (action === 'register' && platform === 'ios') release = lockDevice(service, platform, id);
    const {devices,issues} = action === 'create' ? await deviceList({simulatorPlatforms:['ios']}) : await (service.inventory??inventory)();
    const found = devices.find(d=>d.id===id && d.platform===platform);
    const entry = service.db.prepare('SELECT * FROM devices WHERE key=?').get(key);
    if(entry && found && JSON.parse(entry.model).kind!==found.kind)
      throw Error('DEVICE_CHANGED · 设备类型与登记不符，请重新核对');
    if(!found && platform==='android' && issues?.some(i=>i.platform===platform))
      throw Error('DEVICE_CHECK_FAILED · 请先核对 Android 设备列表中的问题');
    if (action==='register') {
      if (!found) throw Error('设备已断开，请重新检测');
      const {serial,...model}=found;
      save(model,0); return {id};
    }
    if (action==='create' && found?.platform==='ios' && found.deviceType) {
      const name = `Test Lab · ${found.name} · ${randomUUID().slice(0,6)}`;
      const created = (await ios('create', name, found.deviceType, found.runtime)).stdout.trim();
      save({...found,name:found.name,id:created},1);
      await startSimulator(service,platform,created); return {id:created};
    }
    if(action==='start' && entry?.managed && platform==='android' && !found){await startSimulator(service,platform,id);return {id};}
    if (!entry || !found) throw Error('设备未登记或已断开');
    release=lockDevice(service,platform,found.serial??id);
    if ([...service.active.values()].some(s=>s.deviceIds?.includes(`${platform}:${found.serial??id}`))) throw Error('设备正由测试占用');
    if (action==='start' && platform==='ios' && found.kind==='simulator') await startSimulator(service,platform,id);
    else if (action==='install' && typeof path==='string' && isAbsolute(path)) {
      const file = await stat(path);
      if (platform==='ios' && found.kind==='simulator' && extname(path)==='.app' && file.isDirectory()) await ios('install',id,path);
      else if (platform==='ios' && found.kind==='device' && extname(path)==='.app' && file.isDirectory()) await run('/usr/bin/xcrun',['devicectl','device','install','app','--device',id,path],{timeout:90000});
      else if (platform==='android' && extname(path)==='.apk' && file.isFile()) await run(adb,['-s',found.serial??id,'install','-r',path],{timeout:90000});
      else throw Error('请选择适用于此设备的 .app 或 .apk 构建');
      mutation(service.db, 'install').run(basename(path),key);
    } else throw Error('设备不支持此操作');
    return {id};
  } finally {service.workspaceInventory = undefined; release?.(); inflight.delete(key); }
}
