import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {testAccountTag} from '../packages/plugin/templates/project/kit/device.mjs';

test('identity preflight keeps the tag private and rejects repeated, failed and unsupported attempts',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'testlab-identity-kit-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
  cpSync(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),process.platform==='win32'?'junction':'dir');
  writeFileSync(join(dir,'package.json'),'{"type":"module"}');
  writeFileSync(join(dir,'playwright.config.ts'),"export default {projects:[{name:'android'}],workers:1}");
  const modes=['pass','repeat','failed','mismatch','unsupported'];
  for(const mode of modes)mkdirSync(join(dir,mode));
  writeFileSync(join(dir,'identity.spec.ts'),`
    import {test,expect} from './kit/index';
    import {join} from 'node:path';
    for(const mode of ${JSON.stringify(modes)})test(mode,async({lab})=>{
      process.env.TESTLAB_INPUT_DIR=join(process.cwd(),mode);
      process.env.TESTLAB_IDENTITY_PLATFORM=mode==='mismatch'?'ios':'android';
      if(mode==='unsupported')delete process.env.TESTLAB_IDENTITY_PLATFORM;
      const bind=()=>lab.bindTestIdentity('fixture-user');
      if(mode==='unsupported'||mode==='mismatch'){
        expect(bind).toThrow(/IDENTITY_UNAVAILABLE/);
        return;
      }
      bind();
      if(mode==='repeat')try{bind()}catch{}
      await lab.check({label:'identity verified',actual:mode!=='failed',expected:true});
    });
  `);
  const result=spawnSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=json'],{
    cwd:dir,encoding:'utf8',env:{...process.env,TESTLAB_RUN_ID:'fixture'},timeout:45000
  });
  assert.equal(result.status,1,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.suites[0].specs.filter(s=>!s.ok).map(s=>s.title),['repeat','failed']);
  const tag=testAccountTag('fixture-user');
  assert.ok(!result.stdout.includes(tag)&&!result.stderr.includes(tag));
  const file=mode=>join(dir,mode,'identity-android.tag');
  assert.equal(readFileSync(file('pass'),'utf8'),tag);
  if(process.platform!=='win32')assert.equal(statSync(file('pass')).mode&0o077,0);
  for(const mode of modes.slice(1))assert.ok(!existsSync(file(mode)),mode);
  assert.ok(existsSync(join(dir,'repeat','identity-android.invalid')));
});

test('a Playwright worker reports only fixed wait facts, suppressing sensitive waits and their tails',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'testlab-wait-worker-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
  cpSync(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),process.platform==='win32'?'junction':'dir');
  writeFileSync(join(dir,'package.json'),'{"type":"module"}');
  writeFileSync(join(dir,'wait.spec.ts'),`
    import {test,expect} from './kit/index';
    import {openDevice} from './kit/device.mjs';
    test('waits',async({lab})=>{
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}},
        capture:{snapshot:async()=>({nodes:[{type:'Button',label:'never-report-me',index:1,ref:'@x'}]})}
      })};
      const d=await openDevice({sdk,app:'sample.app',platform:'android',serial:'fixture',screenshots:false});
      const wait=async()=>{await expect(d.waitPage(()=>false,{timeoutMs:350,intervalMs:25})).rejects.toMatchObject({code:'WAIT_TIMEOUT'})};
      try {
        await lab.step('ordinary',wait);
        await lab.step('private',async()=>{await lab.sensitive(wait);await wait()});
      }finally{await d.close()}
    });
  `);
  const result=spawnSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=json'],{
    cwd:dir,encoding:'utf8',timeout:45000
  });
  assert.equal(result.status,0,result.stderr+result.stdout.slice(-2200));
  const {attachments}=JSON.parse(result.stdout).suites[0].specs[0].tests[0].results[0];
  const facts=attachments.filter(a=>a.name==='observe').map(a=>JSON.parse(Buffer.from(a.body,'base64').toString()));
  const waits=facts.filter(f=>f.kind==='pageWait');
  assert.deepEqual(waits.map(f=>[f.route,f.phase]),[['native','sampling'],['native','timeout']]);
  assert.doesNotMatch(JSON.stringify(facts),/never-report-me|@x/);
});
