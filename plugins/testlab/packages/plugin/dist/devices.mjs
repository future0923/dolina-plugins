import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { homedir,tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { deviceStatus } from './agent-device.mjs';
const run = promisify(execFile);
const compat = JSON.parse(readFileSync(new URL('../compat.json', import.meta.url)));

function sdkTool(name, relative, sdk) {
  const candidates = [join(sdk, relative, name), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, name))];
  return candidates.find(file => existsSync(file)) ?? name;
}
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library', 'Android', 'sdk');
export const adb = sdkTool('adb', 'platform-tools', sdk);
const emulator = sdkTool('emulator', 'emulator', sdk);
async function command(program, args) {
  const {stdout, stderr} = await run(program, args, { timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
  return (stdout || stderr).trim();
}

export async function doctor(service) {
  const checks = [
    ['node', 'Node', async () => process.version],
    ['xcode', 'Xcode', () => command('/usr/bin/xcodebuild', ['-version'])],
    ['java', 'Java', () => command('/usr/bin/java', ['-version'])],
    ['adb', 'Android 调试桥', () => command(adb, ['version'])],
    ['emulator', 'Android 模拟器', () => command(emulator, ['-version'])],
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

export async function deviceList({simulatorPlatforms} = {}) {
  const devices = [], issues = [];
  async function ios() {
    const {devices: groups} = JSON.parse(await command('/usr/bin/xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
    for (const [runtime, entries] of Object.entries(groups)) {
      if (!runtime.includes('.iOS-')) continue;
      for (const device of entries) devices.push({platform:'ios', kind:'simulator', id:device.udid, name:device.name, deviceType:device.deviceTypeIdentifier, runtime, state:device.state});
    }
  }
  async function physicalIOS() {
    const dir = await mkdtemp(join(tmpdir(),'testlab-inventory-'));
    try {
      const file = join(dir,'devices.json');
      await command('/usr/bin/xcrun',['devicectl','list','devices','--timeout','5','--json-output',file]);
      for (const entry of JSON.parse(await readFile(file,'utf8')).result.devices) {
        const hw=entry.hardwareProperties, os=entry.deviceProperties, connection=entry.connectionProperties;
        if(hw?.reality!=='physical' || hw.platform!=='iOS' || !hw.udid) continue;
        devices.push({id:hw.udid,platform:'ios',kind:'device',name:os?.name||hw.marketingName,runtime:'iOS '+(os?.osVersionNumber||''),state:connection?.tunnelState==='connected'?'device':'offline'});
      }
    } finally {await rm(dir,{recursive:true,force:true});}
  }
  async function android() {
    const result = await command(adb, ['devices', '-l']);
    for (const line of result.split('\n').slice(1).filter(Boolean)) {
      const [id, state, ...fields] = line.trim().split(/\s+/);
      if (simulatorPlatforms && !id.startsWith('emulator-')) continue;
      const model = fields.find(field => field.startsWith('model:'))?.slice(6);
      devices.push({platform:'android', kind:id.startsWith('emulator-') ? 'emulator' : 'device', id, name:model || id, state});
    }
  }
  const scans = [['ios',ios], ['ios',physicalIOS], ['android',android]].filter(
    ([platform,scan]) => !simulatorPlatforms || (scan !== physicalIOS && simulatorPlatforms.includes(platform))
  );
  await Promise.all(scans.map(async ([platform, scan]) => {
    try { await scan(); } catch { issues.push({platform, message:'无法枚举设备，请检查 SDK 和工具。'}); }
  }));
  devices.sort((a,b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {devices, issues};
}
