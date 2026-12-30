import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import child from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
let command;
const original=child.execFile;
let deviceList,phoneHint,usbPhoneHints,watchAndroid,matchesUsbPhone;
try {
  child.execFile=Object.assign(()=>assert.fail('unexpected command'),{
    [promisify.custom]:(...args)=>command(...args),
  });
  syncBuiltinESMExports();
  ({deviceList,phoneHint,usbPhoneHints,watchAndroid,matchesUsbPhone}=await import(pathToFileURL(join(dist,'devices.mjs'))));
} finally {
  child.execFile=original;
  syncBuiltinESMExports();
}

const usb=(product,serial,vid=4817,iface='MTP',adb=false)=>`+-o ${product}@02240000  <class IOUSBHostDevice, id 0x1>
  |   "USB Product Name" = "${product}"
  |   "USB Serial Number" = "${serial}"
  |   "idVendor" = ${vid}
  +-o ${iface}@0  <class IOUSBHostInterface, id 0x2>
  |     "bInterfaceProtocol" = ${adb?1:0}
  |     "bInterfaceClass" = 255
  |     "bInterfaceSubClass" = ${adb?66:255}
`;
const mac=stdout=>({platform:'darwin',run:async file=>{
  assert.equal(file,'/usr/sbin/ioreg');
  return {stdout};
}});
const live=(id,state='device')=>({platform:'android',kind:'device',name:'ABC_AL00',state,id});

test('USB discovery works without the SDK and never promotes a descriptor to a target',async()=>{
  command=async ()=>{throw Object.assign(Error('missing adb'),{code:'ENOENT'});};
  const {devices,issues}=await deviceList({platforms:['android']});
  assert.deepEqual(devices,[]);
  assert.deepEqual(issues.map(i=>i.platform),['android']);
  const record=usb('ABC-AL00','private-phone');
  const scan=mac(record+record+usb('USB Hub','hub',4817,'hub')+usb('MagSafe Charging Case','case',1452,'HID')+
    usb('Keyboard','keys',1256,'Keyboard')+usb('USB drive','drive',4817,'Mass Storage'));
  const hints=await usbPhoneHints(devices,undefined,scan);
  assert.equal(hints.length,1);
  assert.deepEqual(hints.map(d=>[d.platform,d.kind,d.name,d.state]),[['android','device','华为 ABC-AL00','no-adb']]);
  assert.match(hints[0].hint,/仅充电/);
  assert.doesNotMatch(JSON.stringify(hints),/private-phone|已关闭|未开启/);
  assert.equal((await usbPhoneHints([],undefined,scan))[0].id,hints[0].id);
  const [oppo]=await usbPhoneHints([],undefined,mac(usb('PAAA00','oppo-phone',0x22d9)));
  assert.match(oppo.hint,/其他设置/);
});

test('USB evidence follows identities, even when two phones share a model or one is unauthorized',async()=>{
  const scan=mac(usb('ABC-AL00','first')+usb('ABC-AL00','second',4817,'ADB Interface',true));
  for(const state of ['device','unauthorized','offline','no permissions']) {
    const rows=[live('first',state),{...live('second'),kind:'emulator'}];
    const [hint,...extra]=await usbPhoneHints(rows,undefined,scan);
    assert.equal(extra.length,0);
    assert.match(hint.hint,/驱动/);
    assert.equal(matchesUsbPhone(hint,live('second','offline')),true);
    assert.equal(matchesUsbPhone(hint,live('first','offline')),false);
    assert.equal(matchesUsbPhone(hint,{...live('second'),kind:'emulator'}),false);
    assert.equal(matchesUsbPhone({...hint},live('second')),false);
    assert.deepEqual(await usbPhoneHints([...rows,live('SECOND')],undefined,scan),[]);
  }
});

test('Android-only and iOS-only scans do not wait for the other platform or drop blocking states',async()=>{
  const stages=[];
  const stage=async(name,run)=>{stages.push(name);if(name==='adb')await run();};
  command=async (_,args)=>{assert.deepEqual(args,['devices','-l']); return {stdout:'List of devices attached\n'+
    'one unauthorized usb:3-2 transport_id:1\n'+
    'two no permissions (missing udev rules?); see [url] usb:3-3 transport_id:2\n'+
    'three device usb:3-4 model:Phone transport_id:3\n'+
    'emulator-5554 device model:AVD transport_id:4\n'};};
  const {devices,issues}=await deviceList({platforms:['android'],stage});
  assert.deepEqual(stages,['adb']);
  assert.deepEqual(issues,[]);
  assert.equal(devices.length,4);
  assert.equal(devices.find(d=>d.id==='three').state,'device');
  assert.match(phoneHint(devices.find(d=>d.id==='one')),/解锁/);
  assert.match(phoneHint(devices.find(d=>d.id==='two')),/udev/);
  assert.equal(phoneHint(devices.find(d=>d.id==='three')),'');
  stages.length=0;
  await deviceList({platforms:['ios'],stage});
  assert.deepEqual(stages,['simctl','iosPhones']);
  stages.length=0;
  const filtered=await deviceList({platforms:['android'],simulatorPlatforms:['ios'],stage});
  assert.deepEqual(stages,[]);
  assert.deepEqual(filtered.devices,[]);
});

test('Windows PnP joins composite children by container and filters non-phone devices',async()=>{
  const rows=[
    {id:'USB\\VID_12D1&PID_1000\\a1',group:'a',label:'Mobile'},
    {id:'USB\\VID_12D1&PID_1000&MI_00\\w1',group:'a',type:'WPD MTP'},
    {id:'USB\\VID_12D1&PID_1000\\a2',group:'b',label:'Mobile'},
    {id:'USB\\VID_12D1&PID_1000&MI_02\\w2',group:'b',type:'Android ADB Interface'},
    {id:'USB\\VID_12D1&PID_1000\\a3',group:'c',label:'Huawei Adapter'},
  ];
  const opts={platform:'win32',run:async(file,args)=>{
    assert.equal(file,'powershell.exe');
    assert.match(args.at(-1),/-PresentOnly/);
    return {stdout:JSON.stringify(rows)};
  }};
  const result=await usbPhoneHints([],undefined,opts);
  assert.equal(result.length,2);
  assert.match(result[0].hint,/仅充电/);
  assert.match(result[1].hint,/驱动/);
  assert.deepEqual(await usbPhoneHints([live('a1'),live('a2')],undefined,opts),[]);
});

test('Linux sysfs only inspects device entries and handles absent nodes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tl-sysfs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [name,fields] of Object.entries({'2-1.1':{idVendor:'12d1',serial:'serial1',product:'Android'},
    '2-1.1:1.0':{modalias:'usb:v12D1p0000icFFisc42ip01in02'},'2-2':{idVendor:'12d1'},'usb2':{idVendor:'12d1',product:'Android'}})) {
    await mkdir(join(root,name));
    for(const [key,value] of Object.entries(fields))await writeFile(join(root,name,key),value+'\n');
  }
  const opts={platform:'linux',root};
  const hints=await usbPhoneHints([],undefined,opts);
  assert.equal(hints.length,1);
  assert.match(hints[0].hint,/驱动/);
  assert.deepEqual(await usbPhoneHints([live('serial1')],undefined,opts),[]);
});

test('USB probe failures are optional, cancellation is propagated',async()=>{
  const fail={platform:'darwin',run:async()=>{throw Error('unsupported')}};
  assert.deepEqual(await usbPhoneHints([],undefined,fail),[]);
  await assert.rejects(usbPhoneHints([],AbortSignal.abort(),fail),{name:'AbortError'});
  const control=new AbortController();
  await assert.rejects(usbPhoneHints([],control.signal,{platform:'darwin',run:async()=>{control.abort();return {stdout:''};}}),{name:'AbortError'});
});

async function track(t,onChange) {
  const server=createServer();
  const old=process.env.ADB_SERVER_SOCKET;
  let stop,socket;
  t.after(()=>{
    if(old===undefined)delete process.env.ADB_SERVER_SOCKET;else process.env.ADB_SERVER_SOCKET=old;
    stop?.();
    socket?.destroy();
    server.close();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  process.env.ADB_SERVER_SOCKET='tcp:127.0.0.1:'+server.address().port;
  const accepted=once(server,'connection');
  stop=watchAndroid(onChange);
  [socket]=await accepted;
  assert.equal(String((await once(socket,'data'))[0]),'0012host:track-devices');
  return {socket,stop,server};
}

test('ADB tracker suppresses first and duplicate snapshots, reads fragmented frames and closes on stop',{timeout:3000},async t=>{
  let changes=0;
  const ready=Promise.withResolvers();
  const {socket,stop}=await track(t,()=>{if(++changes===3)ready.resolve();});
  const frame=value=>value.length.toString(16).padStart(4,'0')+value;
  const online=frame('one\tdevice\n');
  socket.write('OK');
  await new Promise(resolve=>setImmediate(resolve));
  socket.write('AY0000'+frame('one\tunauthorized\n')+online.slice(0,6));
  await new Promise(resolve=>setImmediate(resolve));
  socket.write(online.slice(6)+online+'0000');
  await ready.promise;
  const closed=once(socket,'close');
  stop();stop();
  await closed;
  assert.equal(changes,3);
});

test('unsupported ADB subscription leaves polling available without triggering refresh',{timeout:3000},async t=>{
  let changes=0;
  const {socket}=await track(t,()=>changes++);
  const closed=once(socket,'close');
  socket.write('FAIL0004test');
  await closed;
  process.env.ADB_SERVER_SOCKET='tcp:example.invalid:5037';
  watchAndroid(()=>changes++)();
  assert.equal(changes,0);
});

test('serial-less USB matching uses the current port only and never links a past phone',async()=>{
  const scan=mac(usb('ABC-AL00',''));
  command=async()=>({stdout:'List of devices attached\nattached unauthorized usb:35913728 transport_id:1\n'});
  const {devices}=await deviceList({platforms:['android']});
  assert.equal(devices.length,1);
  assert.doesNotMatch(JSON.stringify(devices),/35913728/);
  assert.deepEqual(await usbPhoneHints(devices,undefined,scan),[]);
  const [hint]=await usbPhoneHints([],undefined,scan);
  assert.equal(matchesUsbPhone(hint,devices[0]),false);
});

test('a disconnected tracker resubscribes and notices changes missed while offline',{timeout:5000},async t=>{
  const ready=Promise.withResolvers();
  const {socket,stop,server}=await track(t,ready.resolve);
  const next=once(server,'connection');
  socket.end('OKAY0000');
  const [again]=await next;
  t.after(()=>again.destroy());
  assert.equal(String((await once(again,'data'))[0]),'0012host:track-devices');
  again.write('OKAY000bone\tdevice\n');
  await ready.promise;
  const closed=once(again,'close');
  stop();
  await closed;
});
