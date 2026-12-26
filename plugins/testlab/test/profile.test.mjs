import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {endpoint} from '../packages/plugin/dist/location.mjs';
import {openTeam} from '../packages/plugin/dist/team.mjs';
import {bindTeam} from './team-helper.mjs';

test('one project has independent grants, local data and sockets in different desktop profiles', t => {
  const env = {...process.env};
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'profile-test-')));
  t.after(() => {
    for (const name of ['DOLINA_DATA_DIR','TESTLAB_DATA_DIR','HOME','USERPROFILE','APPDATA','XDG_DATA_HOME']) {
      if (name in env) process.env[name] = env[name];
      else delete process.env[name];
    }
    rmSync(project,{recursive:true,force:true});
  });
  delete process.env.TESTLAB_DATA_DIR;
  delete process.env.DOLINA_DATA_DIR;
  process.env.HOME = process.env.USERPROFILE = project;
  process.env.XDG_DATA_HOME=process.env.APPDATA=join(project,'platform data');
  const legacy = join(project,'Library','Application Support','Dolina','testlab');
  const defaultDir = process.platform==='darwin' ? legacy : join(project,'platform data','Dolina','testlab');
  assert.equal(dirname(endpoint(project).dir), defaultDir);
  if(process.platform!=='darwin'){
    mkdirSync(legacy,{recursive:true});
    assert.equal(dirname(endpoint(project).dir),legacy);
    mkdirSync(defaultDir,{recursive:true});
    assert.equal(dirname(endpoint(project).dir),defaultDir);
  }
  process.env.DOLINA_DATA_DIR = join(project,'profile A');
  const a = endpoint(project);
  assert.equal(dirname(a.dir), join(project,'profile A','testlab'));
  bindTeam(a,{project:'test',actor:'editor'});
  process.env.DOLINA_DATA_DIR = join(project,'profile B');
  const b = endpoint(project);
  assert.notEqual(a.socketPath,b.socketPath);
  assert.equal(openTeam(b),null);
  process.env.TESTLAB_DATA_DIR = dirname(a.dir);
  assert.deepEqual(endpoint(project),a);
  const team = openTeam(endpoint(project));
  try { assert.equal(team.status().actor,'editor'); } finally { team.close(); }
  assert.deepEqual(endpoint(project, dirname(b.dir)),b);
});

test('Windows relay derives a stable per-profile named pipe without a Unix uid',()=>{
  const source=new URL('../packages/plugin/dist/location.mjs',import.meta.url);
  const script=[
    'import {strict as assert} from "node:assert";',
    'Object.defineProperty(process,"platform",{value:"win32"});',
    'process.getuid=undefined;',
    'const {endpoint}=await import('+JSON.stringify(source.href)+');',
    'const a=endpoint(".","profile a"), b=endpoint(".","profile b");',
    'assert.equal(a.socketPath,'+JSON.stringify('\\\\.\\pipe\\dolina-testlab-')+'+a.key);',
    'assert.equal(a.socketPath,endpoint(".","profile a").socketPath);',
    'assert.notEqual(a.socketPath,b.socketPath);'
  ].join('\n');
  execFileSync(process.execPath,['--input-type=module','-e',script],{timeout:10000});
});

test('Android service, agent-device and WebView agree on default and configured SDK paths',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'sdk fixture-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
  const url=path=>JSON.stringify(pathToFileURL(join(plugin,path)).href);
  // Exercise platform path selection only. No adb commands or driver are run.
  const script=`
    import assert from 'node:assert/strict';
    import {mkdirSync,writeFileSync} from 'node:fs';
    import {delimiter,join} from 'node:path';
    const [platform,root]=process.argv.slice(1);
    Object.defineProperty(process,'platform',{value:platform});
    const expected=platform==='win32'?join(root,'Local','Android','Sdk'):
      platform==='darwin'?join(root,'Library','Android','sdk'):join(root,'Android','Sdk');
    const tools=join(expected,'platform-tools'),path=join(tools,platform==='win32'?'adb.exe':'adb');
    mkdirSync(tools,{recursive:true});
    writeFileSync(path,'');
    const {sdk,adb}=await import(${url('dist/devices.mjs')});
    const {androidSdkRoot,androidForeground}=await import(${url('templates/project/kit/webview-android.mjs')});
    const {startRuntime}=await import(${url('templates/project/kit/device.mjs')});
    assert.equal(sdk,expected);
    assert.equal(adb,path);
    let observed;
    await androidForeground('stub','org.test',async file=>{observed=file;return {stdout:''};});
    assert.equal(observed,path);
    const driver=await startRuntime({ensureDaemon:async()=>({started:false})});
    try{assert.equal(driver.host.env.PATH.split(delimiter)[1],tools);}
    finally{await driver.stop();}
    assert.equal(androidSdkRoot({ANDROID_SDK_ROOT:'old'}),'old');
    assert.equal(androidSdkRoot({ANDROID_HOME:'new',ANDROID_SDK_ROOT:'old'}),'new');
  `;
  const env={...process.env,HOME:root,USERPROFILE:root,LOCALAPPDATA:join(root,'Local')};
  delete env.ANDROID_HOME;
  delete env.ANDROID_SDK_ROOT;
  for(const os of ['darwin','win32','linux'])
    execFileSync(process.execPath,['--input-type=module','-e',script,os,root],{env,timeout:10000,windowsHide:true});
});
