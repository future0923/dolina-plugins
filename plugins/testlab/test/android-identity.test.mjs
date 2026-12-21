import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {duplexPair} from 'node:stream';
import test from 'node:test';
import {stableAndroid} from '../packages/plugin/dist/android-fleet.mjs';
import {serveClient} from '../packages/plugin/dist/protocol.mjs';
import {Runs} from '../packages/plugin/dist/runs.mjs';

const emulator=id=>({id,platform:'android',kind:'emulator',name:'Pixel',state:'device'});
const phone={id:'attached',platform:'android',kind:'device',name:'USB',state:'device'};
const ios={id:'Pixel_API',platform:'ios',kind:'simulator',name:'iPhone',state:'Booted'};
const serial='emulator-5554', other='emulator-5556', avd='Pixel_API';

test('simulator-only discovery ignores USB transports even with emulator-like serials', {skip:process.platform==='win32'}, t=>{
  const sdk=mkdtempSync(join(tmpdir(),'testlab-adb-'));
  t.after(()=>rmSync(sdk,{recursive:true,force:true}));
  mkdirSync(join(sdk,'platform-tools'));
  writeFileSync(join(sdk,'platform-tools/adb'),`#!/bin/sh
test "$*" = 'devices -l' || exit 1
echo 'List of devices attached'
echo 'emulator-1234 device usb:5-1 model:Phone transport_id:1'
echo 'emulator-custom device model:Phone transport_id:2'
echo 'emulator-5554 device model:Pixel transport_id:3'
`,{mode:0o700});
  const module=new URL('../packages/plugin/dist/devices.mjs',import.meta.url);
  const output=execFileSync(process.execPath,['--input-type=module','-e',`
    import {deviceList} from '${module.href}';
    console.log(JSON.stringify(await deviceList({simulatorPlatforms:['android']})));
  `],{env:{...process.env,ANDROID_HOME:sdk,ANDROID_SDK_ROOT:sdk}});
  assert.deepEqual(JSON.parse(output),{devices:[emulator(serial)],issues:[]});
});

test('AVD lookup uses the emulator transport, falls back to the console and leaves physical devices alone', async()=>{
  const calls=[], issues=[];
  const run=async(_,args)=>{
    calls.push(args);
    return {stdout:args[2]==='shell'?'':'Pixel_API\r\nOK\r\n'};
  };
  const raw=[phone,emulator(serial),ios];
  assert.deepEqual(await stableAndroid(raw,issues,run),[phone,{...emulator(avd),serial},ios]);
  assert.deepEqual(calls,[
    ['-s',serial,'shell','getprop','ro.boot.qemu.avd_name'],
    ['-s',serial,'emu','avd','name'],
  ]);
  assert.deepEqual(issues,[]);
  assert.equal(raw[1].id,serial);
});

test('unresolved AVDs, duplicate names and overlapping Android identities cannot become targets',async()=>{
  for(const stdout of ['', 'OK', 'KO: unknown', '../escape', 'emulator-5558', 'first\nsecond', null]) {
    const issues=[];
    const run=async()=>{if(stdout===null)throw Error('temporary failure');return {stdout};};
    assert.deepEqual(await stableAndroid([emulator(serial),phone],issues,run),[phone]);
    assert.deepEqual(issues.map(x=>x.platform),['android']);
  }
  for(const conflict of [emulator(other),emulator(serial),{...phone,id:avd}]) {
    const issues=[];
    const result=await stableAndroid([emulator(serial),conflict,ios,phone],issues,async()=>({stdout:avd}));
    assert.deepEqual(result,[ios,phone]);
    assert.match(issues[0].message,/重复/);
  }
});

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'testlab-avd-')), project=join(root,'project');
  mkdirSync(project);
  const service=new Runs(project,join(root,'profile'));
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();service.db.close();rmSync(root,{recursive:true,force:true});});
  serveClient(socket,service);
  let id=0;
  async function rpc(method,params) {
    const reply=once(client,'data');
    client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  }
  await rpc('initialize');
  const call=async(name,args={})=>{
    const result=await rpc('tools/call',{name,arguments:args});
    if(result.isError)throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const scan=raw=>service.inventory=async()=>{
    const issues=[];
    const devices=await stableAndroid(raw,issues,async()=>({stdout:avd}));
    return {devices,issues};
  };
  scan([emulator(serial)]);
  return {call,service,scan};
}

test('MCP device IDs round trip through registration and app checks after a port change',async t=>{
  const {call,service,scan}=await fixture(t);
  const list=await call('device_list');
  assert.deepEqual(list.devices,[{...emulator(avd),serial}]);
  const {id,platform}=list.devices[0];
  assert.equal((await call('device_options')).options[0].id,avd);
  await assert.rejects(call('device_manage',{action:'register',platform,id:serial}),/断开/);
  assert.deepEqual(await call('device_manage',{action:'register',platform,id}),{id:avd});
  const row=service.db.prepare('SELECT model FROM devices').get();
  assert.equal(JSON.parse(row.model).serial,undefined);
  scan([emulator(other)]);
  const seen=[];
  service.probeInstallation=async target=>{seen.push(target);return {state:'installed'};};
  const result=await call('app_check',{platform,device:id,app:'example.app'});
  assert.equal(result.devices[0].device,avd);
  assert.deepEqual(seen,[{...emulator(avd),serial:other}]);
});

test('an ambiguous AVD or a same-name phone cannot replace an emulator registration',async t=>{
  const {call,service,scan}=await fixture(t);
  const target={id:avd,platform:'android'};
  await call('device_manage',{...target,action:'register'});
  scan([emulator(serial),emulator(other)]);
  const result=await call('device_list');
  assert.deepEqual(result.devices,[]);
  assert.equal(result.issues[0].platform,'android');
  await assert.rejects(call('device_manage',{...target,action:'register'}),/DEVICE_CHECK_FAILED/);
  scan([{...phone,id:avd}]);
  for(const action of ['register','install','start'])
    await assert.rejects(call('device_manage',{...target,action}),/DEVICE_CHANGED/);
  const check={device:avd,platform:'android',app:'example.app'};
  await assert.rejects(call('explore_start',check),/DEVICE_CHANGED/);
  const checked=await call('app_check',check);
  assert.equal(checked.devices[0].state,'offline');
  assert.equal(JSON.parse(service.db.prepare('SELECT model FROM devices').get().model).kind,'emulator');
});
