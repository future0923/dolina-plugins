import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const vendors=new Map([
  [0x12d1,'华为'],[0x339b,'荣耀'],[0x22d9,'OPPO'],[0x2a70,'OnePlus'],[0x2d95,'vivo'],
  [0x2717,'小米'],[0x04e8,'三星'],[0x18d1,'Google'],[0x22b8,'Motorola'],[0x0fce,'Sony'],
  [0x17ef,'联想'],[0x0bb4,'HTC'],[0x19d2,'ZTE'],[0x1004,'LG'],
]);

export function phoneHint(d) {
  if(d.state==='unauthorized')return '解锁手机，在「允许 USB 调试」弹窗中确认这台电脑。';
  if(['no permissions','no-permissions'].includes(d.state))return '检查本机 USB 访问权限和 Android 的 udev 规则。';
  if(d.state!=='no-adb')return '';
  if(d.hint)return d.hint;
  if(d.adb)return '已检测到调试接口，请检查电脑上的 ADB 工具、驱动和 USB 权限。';
  if(/华为|HUAWEI|荣耀|HONOR/i.test(d.name))
    return '检查 USB 调试，选择「传输文件」。仅充电时请开启「仅充电模式下允许 ADB 调试」。';
  if(/OPPO|OnePlus|realme/i.test(d.name))
    return '在「系统设置」或「其他设置」的开发者选项中开启 USB 调试，选择「传输文件」。';
  return '解锁手机，检查开发者选项中的 USB 调试和 USB 连接方式，选择「传输文件」。';
}

// Read host descriptors only. A USB device can be recognised before ADB
// sees it, but a descriptor alone must never become a runnable target.
function macDevices(text) {
  const devices=[];
  let device,record;
  for(const line of text.split('\n')) {
    const start=/^\+-o (.+?)@([0-9a-f]+)\s+<class IOUSBHostDevice,/i.exec(line);
    if(start) {
      device={product:start[1],port:start[2],interfaces:[]};
      devices.push(device);
      record=device;
    } else if(device && /\+-o .*<class IOUSBHostInterface,/.test(line)) {
      record={name:line.split('+-o ')[1].split('@')[0]};
      device.interfaces.push(record);
    } else if(record) {
      const prop=/^[\s|]*"(USB Product Name|USB Serial Number|idVendor|bInterfaceClass|bInterfaceSubClass|bInterfaceProtocol)" = (?:"([^"]*)"|(\d+))$/.exec(line);
      if(prop)record[prop[1]]=prop[3]===undefined ? prop[2] : Number(prop[3]);
    }
  }
  return devices.map(d=>({vendor:d.idVendor,product:d['USB Product Name']||d.product,
    serial:d['USB Serial Number'],port:String(parseInt(d.port,16)),
    adb:d.interfaces.some(i=>i.bInterfaceClass===255&&i.bInterfaceSubClass===66&&i.bInterfaceProtocol===1),
    media:d.interfaces.some(i=>i.bInterfaceClass===6||/MTP|PTP/i.test(i.name))}));
}

// Match composite children to their parent via the PnP container, not the
// display name. Windows assigns a different instance to each USB function.
const pnp=String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$devices = @(Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -match '^USB\\VID_(${[...vendors.keys()].map(id=>id.toString(16).padStart(4,'0')).join('|')})&' })
if ($devices.Count -eq 0) { exit 0 }
$properties = @{}
Get-PnpDeviceProperty -InstanceId $devices.InstanceId -KeyName DEVPKEY_Device_BusReportedDeviceDesc,DEVPKEY_Device_ContainerId,DEVPKEY_Device_CompatibleIds -ErrorAction SilentlyContinue | ForEach-Object {
  if (!$properties.ContainsKey($_.InstanceId)) { $properties[$_.InstanceId] = @{} }
  $properties[$_.InstanceId][$_.KeyName] = $_.Data
}
$devices | ForEach-Object {
  $p = $properties[$_.InstanceId]
  if (!$p) { $p = @{} }
  $types = @($_.Class,$_.FriendlyName) + $p['DEVPKEY_Device_CompatibleIds']
  [pscustomobject]@{ id=$_.InstanceId; label=$p['DEVPKEY_Device_BusReportedDeviceDesc']; group=[string]$p['DEVPKEY_Device_ContainerId']; type=($types -join ' ') }
} | ConvertTo-Json -Compress
`;
function windowsDevices(text) {
  const rows=[].concat(JSON.parse(text||'[]'));
  const devices=[];
  for(const row of rows) {
    const match=/^USB\\VID_([a-f0-9]{4})&PID_[a-f0-9]{4}\\([^\\]+)$/i.exec(row.id);
    if(!match)continue;
    const functions=rows.filter(f=>f===row||row.group&&row.group===f.group).map(f=>f.type).join(' ');
    devices.push({vendor:parseInt(match[1],16),serial:match[2].includes('&')?'':match[2],
      product:row.label,port:row.id,adb:/\bADB\b|Class_FF&SubClass_42&Prot_01/i.test(functions),
      media:/\b(WPD|MTP|PTP)\b|Class_06/i.test(functions)});
  }
  return devices;
}

async function linuxDevices(root,signal) {
  const entries=await readdir(root);
  const read=async (entry,prop)=>(await readFile(join(root,entry,prop),{encoding:'utf8',signal}).catch(()=>'')).trim();
  return Promise.all(entries.filter(e=>/^\d+-[\d.]+$/.test(e)).map(async port=>{
    const vendor=parseInt(await read(port,'idVendor'),16);
    if(!vendors.has(vendor))return;
    const interfaces=entries.filter(e=>e.startsWith(port+':'));
    const [product,serial,types]=await Promise.all([read(port,'product'),read(port,'serial'),
      Promise.all(interfaces.map(async e=>(await Promise.all([read(e,'interface'),read(e,'modalias')])).join(' ')))]);
    return {port,product,serial,vendor,adb:types.some(t=>/icFFisc42ip01/i.test(t)),
      media:types.some(t=>/MTP|PTP|ic06isc/i.test(t))};
  }));
}

async function scan(signal,{platform=process.platform,run=execute,root='/sys/bus/usb/devices'}) {
  const options={signal,timeout:2500,maxBuffer:4*1024*1024,windowsHide:true};
  if(platform==='darwin') {
    const args=['-p','IOService','-r','-c','IOUSBHostDevice','-l','-w0','-d','2'];
    return macDevices((await run('/usr/sbin/ioreg',args,options)).stdout);
  }
  if(platform==='win32') {
    const args=['-NoProfile','-NonInteractive','-Command',pnp];
    return windowsDevices((await run('powershell.exe',args,options)).stdout);
  }
  if(platform==='linux')return linuxDevices(root,signal);
  return [];
}

// USB serials and ports are local correlation evidence, not public IDs.
// A port can deduplicate two live scans but cannot identify a past phone.
const ports=new WeakMap(),serials=new WeakMap();
export function rememberUsbPort(phone,port) {
  if(port)ports.set(phone,port);
}
export function matchesUsbPhone(hint,phone) {
  const serial=serials.get(hint);
  return !!serial && phone.platform==='android' && phone.kind==='device' &&
    phone.id?.toLowerCase()===serial;
}
const normal=value=>String(value||'').replace(/[\W_]+/g,'').toLowerCase();
export async function usbPhoneHints(androidRows,signal,options={}) {
  signal?.throwIfAborted();
  const devices=await scan(signal,options).catch(()=>[]);
  signal?.throwIfAborted();
  const live=androidRows.filter(d=>d.platform==='android' && d.kind==='device');
  const hints=new Map();
  for(const usb of devices) {
    if(!usb || !vendors.has(usb.vendor))continue;
    const {vendor,serial,port,adb,media}=usb;
    const product=String(usb.product||'').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,64);
    // Many phone manufacturers also sell USB peripherals. VID alone, PTP
    // cameras, mass storage, USB hubs and chargers are insufficient evidence.
    if(/hub|mouse|keyboard|camera|printer|headset|watch|buds|charger|modem|router|adapter|display|monitor|storage|audio/i.test(product))continue;
    if(!adb && !media && !/android|smartphone|pixel\s?\d|galaxy|^SM-[A-Z]\d|^[A-Z]{3}-[A-Z]{1,3}\d{2}$|^P[A-Z]{3}\d{2}$/i.test(product))continue;
    if(live.some(d=>{
      if(serial && d.id.toLowerCase()===serial.toLowerCase())return true;
      if(ports.has(d) && port)return ports.get(d)===port;
      return (!serial||/^\?+$/.test(d.id)) && normal(product) && normal(d.name)===normal(product);
    }))continue;
    const brand=vendors.get(vendor);
    const safe=/^[\p{L}\p{N} .()+_-]{1,64}$/u.test(product) &&
      !/^(Android|MTP|USB Composite Device)$|password|token|secret|cookie|api.?key|bearer|授权码|密码|验证码|\d{11}/iu.test(product) &&
      (!serial||!product.toLowerCase().includes(serial.toLowerCase()));
    const name=safe?
      (product.toLowerCase().includes(brand.toLowerCase())?product:brand+' '+product):brand+' USB 设备';
    const id='usb-'+createHash('sha256').update(JSON.stringify([vendor,serial||port])).digest('hex').slice(0,24);
    const state='no-adb';
    const hint={platform:'android',kind:'device',id,name,state,hint:phoneHint({name,state,adb})};
    if(serial)serials.set(hint,serial.toLowerCase());
    hints.set(id,hint);
  }
  return [...hints.values()];
}
