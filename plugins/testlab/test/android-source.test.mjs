import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';

const worker=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist/source-run.mjs');
const serial='emulator-5554', avd='Test_AVD';
const connected=serial+' device model:Pixel transport_id:17';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'testlab-source-adb-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repository=join(root,'app'), output=join(root,'out'), sdk=join(root,'sdk');
  const calls=join(sdk,'calls'),manifest=join(root,'source.json');
  const env={HOME:root,PATH:process.env.PATH,ANDROID_HOME:sdk,ANDROID_SDK_ROOT:sdk,
    ADB_SERVER_SOCKET:'localfilesystem:'+join(root,'isolated'),TESTLAB_ANDROID_SERIAL:serial,TESTLAB_ANDROID_AVD:avd};
  const git=(...args)=>execFileSync('git',['-C',repository,...args],{encoding:'utf8',env}).trim();
  for(const dir of [repository,output,join(sdk,'build-tools/37'),join(sdk,'platform-tools')])mkdirSync(dir,{recursive:true});
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','--allow-empty','-qm','fixture');
  const commit=git('rev-parse','HEAD');
  writeFileSync(join(sdk,'build-tools/37/aapt'),"#!/bin/sh\necho \"package: name='org.example.app'\"\n",{mode:0o700});
  writeFileSync(join(sdk,'platform-tools/adb'),`#!/bin/sh
set -eu
cd "$ANDROID_HOME"
test -n "$ADB_SERVER_SOCKET"
echo "$*" >> calls
case "$*" in
  'devices -l') echo 'List of devices attached'; cat devices ;;
  -s*' shell getprop ro.boot.qemu.avd_name') cat current ;;
  '-t 17 install -r '*) cp "$5" installed ;;
  '-t 17 shell pm path org.example.app') echo package:/test/base.apk ;;
  '-t 17 pull /test/base.apk '*) cp installed "$5" ;;
  '-t 17 shell dumpsys package org.example.app') printf 'versionName=1.2\\nversionCode=3\\n' ;;
  *) exit 42 ;;
esac
`,{mode:0o700});
  return ({name=avd,devices=connected,override={}}={})=>{
    writeFileSync(calls,'');
    writeFileSync(join(sdk,'devices'),devices+'\n');
    writeFileSync(join(sdk,'current'),avd);
    // Simulate a port being reassigned between preflight and build completion.
    const command=[process.execPath,'-e',`
      const fs=require('node:fs');
      fs.writeFileSync('test.apk','fixture');
      fs.writeFileSync(process.env.ANDROID_HOME+'/current',process.argv[1]);
    `,name];
    const android={directory:'.',command,artifact:'test.apk',appId:'org.example.app'};
    const source={app:'sample',commit,repository,revision:'HEAD',platforms:{android}};
    writeFileSync(manifest,JSON.stringify({source,output,prepareOnly:true}));
    const run=spawnSync(process.execPath,[worker,manifest],{cwd:root,env:{...env,...override},
      stdio:['ignore','ignore','pipe','pipe'],encoding:'utf8',timeout:10000});
    assert.ifError(run.error);
    const events=run.output[3].trim().split('\n').map(line=>JSON.parse(line));
    return {events,status:run.status,calls:readFileSync(calls,'utf8')};
  };
}

test('Android source install and verification stay on the checked transport', {skip:process.platform==='win32'}, t=>{
  const {events,status,calls}=fixture(t)();
  assert.equal(status,0,JSON.stringify(events));
  assert.match(calls,/devices -l\n-s emulator-5554 shell getprop ro.boot.qemu.avd_name\n-t 17 install -r /);
  assert.equal(calls.match(/^-t 17 /gm).length,4);
  const receipt=events.find(e=>e.kind==='source.install');
  assert.equal(receipt.device,serial);
  assert.equal(receipt.version,'1.2 (3)');
});

test('a changed or ambiguous AVD, USB transport or missing approval prevents installation', {skip:process.platform==='win32'}, t=>{
  const build=fixture(t);
  for(const options of [
    {name:'Replacement'}, {devices:connected.replace(serial,'emulator-5556')},
    {devices:connected+'\nemulator-5556 device transport_id:18'},
    {devices:connected+' usb:3-4'}, {devices:serial+' device'}, {devices:connected.replace(' device ',' offline ')},
    {override:{TESTLAB_ANDROID_AVD:undefined}}, {override:{TESTLAB_ANDROID_SERIAL:'phone'}},
  ]) {
    const {events,status,calls}=build(options);
    assert.equal(status,1,JSON.stringify(options));
    assert.match(events.find(e=>e.kind==='runner.error').message,/^DEVICE_(CHANGED|NOT_SELECTED|CHECK_FAILED)/);
    assert.ok(!events.some(e=>e.kind==='source.install'));
    assert.doesNotMatch(calls,/ install | pull | shell pm /);
    if(options.override)assert.equal(calls,'');
    if(options.devices?.includes('usb:'))assert.equal(calls,'devices -l\n');
  }
});
