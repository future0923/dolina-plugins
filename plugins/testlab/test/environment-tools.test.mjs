import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {environment,repair}=await import(pathToFileURL(join(pkg,'dist/environment.mjs')));

test('environment checks and repairs exclude retired optional tools',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'testlab-environment-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const service={dir:join(dir,'project'),background:()=>true};
  const retired=['appium','ffmpeg','gstreamer'];
  for(const id of retired)assert.throws(()=>repair(service,{id,action:'start'},true),/不支持/);
  assert.equal(service.repair,undefined);
  const items=['node','agent-device','xcode','java'].map(id=>({id,title:id,state:'ok',detail:'1.0'}));
  const env=await environment({...service,toolVersions:{items},repair:{state:'running'}});
  assert.ok(!env.items.some(item=>retired.includes(item.id)));
  assert.ok(env.items.some(item=>item.id==='agent-device'));
  assert.ok(['optional','ok'].includes(env.items.find(item=>item.id==='android-image')?.state));
  const manifest=JSON.parse(readFileSync(join(pkg,'dolina-plugin.json'),'utf8'));
  assert.ok(!manifest.files.includes('dist/media-tools.mjs'));
});
