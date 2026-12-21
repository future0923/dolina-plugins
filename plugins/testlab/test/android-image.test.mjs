import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';

test('Android image repair validates sdkmanager results and only restores matching missing partitions',
  {skip:process.platform==='win32',timeout:15000},async t=>{
  const sdk=mkdtempSync(join(tmpdir(),'sdk repair-'));
  const prev=process.env.ANDROID_HOME;
  t.after(()=>{
    if(prev===undefined)delete process.env.ANDROID_HOME;else process.env.ANDROID_HOME=prev;
    rmSync(sdk,{recursive:true,force:true});
  });
  process.env.ANDROID_HOME=sdk;
  const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
  const {repair}=await import(join(dist,'environment.mjs'));
  const {imageOptions,imagePackage,imageFiles}=await import(join(dist,'android-fleet.mjs'));
  const dir=join(sdk,...imagePackage.split(';')),bin=join(sdk,'cmdline-tools/latest/bin');
  for(const path of [dir,bin,join(sdk,'licenses')])mkdirSync(path,{recursive:true});
  writeFileSync(join(dir,'source.properties'),'revision=8');
  writeFileSync(join(dir,'package.xml'),'installed');
  writeFileSync(join(dir,'vendor.img'),'keep');
  writeFileSync(join(sdk,'licenses/android-sdk-arm-dbt-license'),'fixture');
  const s={changes:new EventEmitter()};
  async function run(script,cancel=false){
    writeFileSync(join(bin,'sdkmanager'),'#!/bin/sh\nset -eu\n'+script,{mode:0o700});
    const done=once(s.changes,'finished');
    repair(s,{id:'android-image',action:'start'});
    if(cancel)repair(s,{id:'android-image',action:'cancel'});
    await done;
    assert.ok(!readdirSync(sdk).some(n=>n.startsWith('.testlab-image-')));
    assert.equal(readFileSync(join(dir,'vendor.img'),'utf8'),'keep');
    return s.repair.state;
  }
  assert.deepEqual(await imageOptions(),[]);
  assert.equal(await run('exit 0'),'error');
  assert.match(s.repair.detail,/不完整/);
  assert.equal(await run('exec sleep 4',true),'cancelled');
  const install=rev=>[
    'sdkroot="${1#--sdk_root=}"',
    'test "$2" = "'+imagePackage+'"',
    'test -f "$sdkroot/licenses/android-sdk-arm-dbt-license"',
    'folder="$sdkroot/'+imagePackage.replaceAll(';','/')+'"',
    'test ! -f "$folder/package.xml"',
    'mkdir -p "$folder"',
    'printf revision='+rev+' > "$folder/source.properties"',
    ...imageFiles.map(file=>'echo image > "$folder/'+file+'"')
  ].join('\n');
  assert.equal(await run(install(9)),'error');
  assert.match(s.repair.detail,/版本不一致/);
  assert.equal(existsSync(join(dir,'system.img')),false);
  assert.equal(await run(install(8)),'done');
  assert.deepEqual((await imageOptions()).map(o=>o.id),[imagePackage]);
  rmSync(join(dir,'ramdisk.img'));
  assert.deepEqual(await imageOptions(),[]);
});
