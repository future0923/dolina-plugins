import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {appendFileSync,cpSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const digest=dir=>Object.fromEntries(readdirSync(dir).map(name=>[name,
  createHash('sha256').update(readFileSync(join(dir,name))).digest('hex')]));
test('the staged template is registered for the next update',()=>{
  const rows=JSON.parse(readFileSync(join(pkg,'dist/kit-baselines.json')));
  const kit=digest(join(pkg,'templates/project/kit'));
  assert.equal(rows.filter(row=>Object.keys(row).length===Object.keys(kit).length&&
    Object.entries(kit).every(([name,sha])=>row[name]===sha)).length,1);
});

async function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-preflight-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const name of ['dist','templates','compat.json','dolina-plugin.json'])cpSync(join(pkg,name),join(root,name),{recursive:true});
  const project=join(root,'project'),tests=join(project,'testlab');
  cpSync(join(root,'templates/project'),tests,{recursive:true});
  const kit=join(tests,'kit'),file=join(kit,'device.mjs');
  appendFileSync(file,'\n// simulated old template');
  writeFileSync(join(root,'dist/kit-baselines.json'),JSON.stringify([digest(kit)]));
  const load=name=>import(pathToFileURL(join(root,'dist',name+'.mjs')));
  const {serveClient}=await load('protocol'),{Runs}=await load('runs');
  const service=new Runs(project,join(root,'data'));
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  t.after(()=>{client.destroy();socket.destroy();clearTimeout(service.queueTimer);service.db.close();});
  assert.equal(realpathSync(service.tests),tests);
  let id=0,starts=0;
  service.start=()=>({forwarded:++starts});
  async function rpc(method,params={}){
    const pending=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',method,id:++id,params})+'\n');
    const {result}=JSON.parse((await pending)[0]);
    if(result.isError)throw Error(result.content[0].text);
    return result.content?JSON.parse(result.content[0].text):result;
  }
  await rpc('initialize');
  const owner={'dolina/sourceConversation':'local'};
  const call=(name,args,meta=owner)=>rpc('tools/call',{name,arguments:args,_meta:meta});
  const start=(extra={},meta)=>call('run_start',{projects:['android'],environment:'test',requestId:'new',...extra},meta);
  const inspect=async()=>(await call('project_inspect',{draft:true})).preflight.kitReview;
  const sync=(digest,meta)=>call('project_init',{upgradeKit:true,digest},meta);
  return {start,inspect,sync,service,owner,file,tests};
}

test('MCP stops before allocation, accepts only scoped maintenance and rechecks after publishing',async t=>{
  const {start,inspect,sync,owner,file,tests}=await fixture(t);
  const plan=await inspect();
  assert.equal(plan.state,'upgrade');
  const blocked=await start();
  assert.equal(blocked.started,false);
  assert.deepEqual(blocked.kitReview,plan);
  for(const meta of [{},{...owner,'dolina/userGesture':true},{...owner,'dolina/managedRead':true}])
    await assert.rejects(sync(plan.digest,meta),/KIT_SCOPE/);
  await assert.rejects(sync('stale'),/KIT_CHANGED/);
  const extra=join(tests,'local.spec.ts');
  writeFileSync(extra,'// local change');
  await assert.rejects(sync(plan.digest),/KIT_CHANGED/);
  assert.equal((await sync((await inspect()).digest)).updated,true);
  assert.equal(readFileSync(extra,'utf8'),'// local change');
  assert.deepEqual(readFileSync(file),readFileSync(join(pkg,'templates/project/kit/device.mjs')));
  assert.equal(await inspect(),undefined);
  assert.equal((await start()).forwarded,1);
});

test('local differences invalidate a previous review without blocking replay and recovery',async t=>{
  const {start,inspect,sync,service,file}=await fixture(t);
  appendFileSync(file,'\n// customized');
  const plan=await inspect();
  assert.equal(plan.state,'review');
  await assert.rejects(sync(plan.digest),/KIT_REVIEW/);
  assert.equal((await start({projects:['ios']})).started,false);
  assert.equal((await start({reviewedKit:plan.digest})).forwarded,1);
  appendFileSync(file,'\n// changed again');
  assert.equal((await start({reviewedKit:plan.digest})).started,false);
  assert.equal((await start({writeScope:{projects:['android'],recoverRunId:'old'}})).forwarded,2);
  assert.equal((await start({writeScope:{projects:['android'],verifyRunId:'old'}})).forwarded,3);
  service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run('id','old','{}','failed',1,'a','b');
  assert.equal((await start({requestId:'old'})).forwarded,4);
  assert.equal((await start({projects:['api']})).forwarded,5);
  assert.match(readFileSync(file,'utf8'),/changed again$/);
});

test('installation check reports a current plugin separately from an old project dependency',async t=>{
  if(!process.env.TESTLAB_STAGED_PLUGIN)return t.skip('requires a packaged plugin');
  const {spawnSync}=await import('node:child_process');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-install-check-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const install=join(root,'install'),suite=join(root,'suite'),dep=join(suite,'node_modules/@dolina/testlab');
  cpSync(pkg,install,{recursive:true});
  cpSync(join(pkg,'templates/project'),suite,{recursive:true});
  function check(status){
    const result=spawnSync(process.execPath,['script/check-installed.mjs',pkg,install,'--project',suite],{encoding:'utf8'});
    assert.equal(result.status,status,result.stderr||result.stdout);
    return JSON.parse(result.stdout);
  }
  assert.equal(check(2).dependencyPresent,false);
  cpSync(join(suite,'kit'),dep,{recursive:true});
  assert.equal(check(0).kit.state,'current');
  appendFileSync(join(dep,'index.ts'),'\n// local');
  assert.deepEqual(check(2).kit,{state:'review',files:['node_modules/@dolina/testlab/index.ts']});
  appendFileSync(join(install,'dist/kit-update.mjs'),'\n// stale');
  assert.deepEqual(check(1).changed,['dist/kit-update.mjs']);
});
