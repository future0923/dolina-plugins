import { execFile } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { deviceStatus } from './agent-device.mjs';
import { androidSdkRoot } from '../templates/project/kit/webview-android.mjs';
import {rememberUsbPort} from './usb-phones.mjs';
export {usbPhoneHints,phoneHint,matchesUsbPhone} from './usb-phones.mjs';
const run = promisify(execFile);
const compat = JSON.parse(readFileSync(new URL('../compat.json', import.meta.url)));

function sdkTool(name, relative, sdk) {
  if (process.platform === 'win32') name += '.exe';
  const candidates = [join(sdk, relative, name), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, name))];
  return candidates.find(file => existsSync(file)) ?? name;
}
export const sdk = androidSdkRoot();
export const adb = sdkTool('adb', 'platform-tools', sdk);
const emulator = sdkTool('emulator', 'emulator', sdk);
async function command(program, args, signal) {
  signal?.throwIfAborted();
  const {stdout, stderr} = await run(program, args, { signal, timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
  return (stdout || stderr).trim();
}

export async function doctor(service) {
  const checks = [
    ['node', 'Node', async () => process.version],
    ['xcode', 'Xcode', () => command('/usr/bin/xcodebuild', ['-version'])],
    ['java', 'Java', () => command('/usr/bin/java', ['-version'])],
    ['adb', 'Android 调试桥', () => command(adb, ['version'])],
    ['emulator', 'Android 模拟器', async () => {
      if(!existsSync(emulator))throw Object.assign(Error(),{code:'ENOENT'});
      return readFileSync(join(sdk,'emulator','source.properties'),'utf8').match(/^Pkg.Revision\s*=\s*(.+)$/m)?.[1]||'已安装';
    }],
  ];
  const check = async ([id, title, read]) => {
    try { const detail = (await read()).split('\n')[0]; return {id, title, state: 'ok', detail}; }
    catch (error) { return {id, title, state: error.code === 'ENOENT' ? 'missing' : 'unknown', detail: '无法读取工具版本'}; }
  };
  const [items,device] = await Promise.all([Promise.all(checks.map(check)), deviceStatus(service)]);
  items.push({id:'agent-device',title:'agent-device',state:device.version?'ok':device.state==='missing'?'missing':'unknown',
    detail:device.version || device.detail});
  return {items, device, verifiedVersions: compat.runtime};

}

// CoreDevice can close its idle tunnel while the paired phone is still
// available to Xcode. Pairing and a remembered device alone are not proof.
const xcodeDevices=async signal=>JSON.parse(await command('/usr/bin/xcrun', ['xcdevice', 'list', '--timeout', '1'],signal));
export async function physicalPhones(entries, readXcode = xcodeDevices) {
  const phones = entries.filter(({hardwareProperties: hw}) =>
    hw?.reality === 'physical' && hw.platform === 'iOS' && hw.udid);
  const pending = ({connectionProperties: c}) => c?.pairingState === 'paired' && c.tunnelState !== 'connected';
  const available = new Set();
  if (phones.some(pending)) {
    try {
      for (const item of await readXcode()) {
        if (item.platform === 'com.apple.platform.iphoneos' && item.simulator === false &&
            item.available === true && !item.error) available.add(item.identifier);
      }
    } catch { /* Keep the CoreDevice result if the secondary check fails. */ }
  }
  return phones.map(entry => {
    const {hardwareProperties: hw, deviceProperties: os, connectionProperties: c} = entry;
    const online = c?.tunnelState === 'connected' || (pending(entry) && available.has(hw.udid));
    return {id:hw.udid, platform:'ios', kind:'device', name:os?.name || hw.marketingName,
      ...(hw.marketingName && {marketingName:hw.marketingName}),
      runtime:'iOS '+(os?.osVersionNumber || ''), state:online ? 'device' : 'offline'};
  });
}

export async function deviceList({platforms,physicalOnly=false,simulatorPlatforms,includeTransport=false,stage} = {}) {
  const devices = [], issues = [];
  async function ios(rows,signal) {
    const {devices: groups} = JSON.parse(await command('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available', '-j'],signal));
    for (const [runtime, entries] of Object.entries(groups)) {
      if (!runtime.includes('.iOS-')) continue;
      for (const device of entries) rows.push({platform:'ios', kind:'simulator', id:device.udid, name:device.name, deviceType:device.deviceTypeIdentifier, runtime, state:device.state});
    }
  }
  async function physicalIOS(rows,signal) {
    const dir = await mkdtemp(join(tmpdir(),'testlab-inventory-'));
    try {
      const file = join(dir,'devices.json');
      await command('/usr/bin/xcrun',['devicectl','list','devices','--timeout','5','--json-output',file],signal);
      const inventory = JSON.parse(await readFile(file,'utf8'));
      rows.push(...await physicalPhones(inventory.result.devices,()=>xcodeDevices(signal)));
    } finally {await rm(dir,{recursive:true,force:true});}
  }
  async function android(rows,signal) {
    const result = await command(adb, ['devices', '-l'],signal);
    for (const line of result.split('\n').slice(1).filter(Boolean)) {
      const [id, status, ...fields] = line.trim().split(/\s+/);
      if (!status) continue;
      const state = status==='no' && fields[0]==='permissions' ? 'no permissions' : status;
      const emulator = /^emulator-\d+$/.test(id) && !fields.some(field=>field.startsWith('usb:'));
      if (simulatorPlatforms && !emulator) continue;
      if(physicalOnly&&(emulator||!fields.some(f=>f.startsWith('usb:'))))continue;
      const model = fields.find(field => field.startsWith('model:'))?.slice(6);
      const transport = includeTransport && emulator && fields.find(f=>/^transport_id:[1-9]\d*$/.test(f))?.split(':')[1];
      const row={platform:'android', kind:emulator ? 'emulator' : 'device', id, name:model || id, state, ...(transport&&{transport})};
      if(!emulator)rememberUsbPort(row,fields.find(field=>field.startsWith('usb:'))?.slice(4));
      rows.push(row);
    }
  }
  const scans = [['ios',ios,'simctl'], ['ios',physicalIOS,'iosPhones'], ['android',android,'adb']].filter(
    ([platform,scan]) => (!physicalOnly || scan!==ios) && (!platforms || platforms.includes(platform)) &&
      (!simulatorPlatforms || (scan !== physicalIOS && simulatorPlatforms.includes(platform)))
  );
  await Promise.all(scans.map(async ([platform, scan, name]) => {
    // Each probe owns its rows. A delayed response cannot mutate a published list.
    const rows=[];
    try {
      if(stage)await stage(name,signal=>scan(rows,signal),scan===physicalIOS?6500:3500);
      else await scan(rows);
      devices.push(...rows);
    } catch { issues.push({platform, message:'无法枚举设备，请检查 SDK 和工具。'}); }
  }));
  devices.sort((a,b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {devices, issues};
}

// ADB's read-only smart socket sends a complete, length-prefixed device list
// for every change. Never launch a daemon to watch it. A missing server,
// non-local configuration or unsupported stream still leaves polling available.
export function watchAndroid(onChange) {
  const {ADB_SERVER_SOCKET,ANDROID_ADB_SERVER_PORT,ANDROID_ADB_SERVER_ADDRESS}=process.env;
  const address=ADB_SERVER_SOCKET ?? 'tcp:'+(ANDROID_ADB_SERVER_ADDRESS||'127.0.0.1')+':'+(ANDROID_ADB_SERVER_PORT||5037);
  const match=/^tcp:(?:(?:127\.0\.0\.1|localhost):)?(\d{1,5})$/.exec(address);
  if(!match || +match[1]<1 || +match[1]>65535)return ()=>{};
  let socket,stopped=false,retry,backoff=1000,previous;
  const stop=()=>{
    stopped=true;
    clearTimeout(retry);
    socket?.destroy();
  };
  function subscribe() {
    socket=createConnection({host:'127.0.0.1',port:+match[1]});
    socket.unref();
    socket.setTimeout(3000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{
      if(stopped)return;
      retry=setTimeout(subscribe,backoff);
      retry.unref?.();
      backoff=Math.min(backoff*2,8000);
    });
    socket.once('connect',()=>socket.write('0012host:track-devices'));
    let opened=false, pending=Buffer.alloc(0);
    socket.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      while(!socket.destroyed && pending.length>=4) {
        const header=pending.toString('latin1',0,4);
        if(!opened) {
          if(header!=='OKAY')return stop();
          opened=true;
          pending=pending.subarray(4);
          continue;
        }
        if(!/^[a-f0-9]{4}$/i.test(header))return stop();
        const length=parseInt(header,16);
        if(pending.length<4+length)break;
        const frame=pending.toString('utf8',4,4+length);
        pending=pending.subarray(4+length);
        socket.setTimeout(0);
        backoff=1000;
        if(previous!==undefined&&previous!==frame)onChange();
        previous=frame;
      }
    });
  }
  subscribe();
  return stop;
}
