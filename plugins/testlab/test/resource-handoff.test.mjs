import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=process.env.TESTLAB_STAGED_PLUGIN||realpathSync('packages/plugin');
const moduleURL=name=>pathToFileURL(join(plugin,'dist',name+'.mjs')).href;
const {Runs}=await import(moduleURL('runs'));
const {extract,lookup}=await import(moduleURL('code-index'));
const {reserveApi,assignAccounts}=await import(moduleURL('write-guard'));
const {accountFile}=await import(moduleURL('http'));
const profile={accountTag:'abcdabcdabcdabcd',dataTag:'1234123412341234'};

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-resources-')));
  const data=join(root,'data'),project=join(root,'project'),tests=join(project,'testlab');
  mkdirSync(tests,{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  const put=(file,text)=>writeFileSync(join(tests,file),text);
  put('playwright.config.ts',"export default {projects:[{name:'api'}]}");
  const baseURL='http://localhost/';
  put('testlab.environments.json',JSON.stringify({fixture:{baseURL}}));
  const service=new Runs(project,data);
  writeFileSync(accountFile(service),JSON.stringify({fixture:{baseURL,profiles:{runner:profile}}}),{mode:0o600});
  for(const name of ['one','two'])put(name+'.spec.ts',[
    "import {test} from '@playwright/test';",
    "import fs from 'node:fs';",
    "function total(a:number){return a+1}",
    "test('"+name+"',async()=>{",
    "  total(1); if(!process.env.TESTLAB_API_ACCOUNT)return;",
    "  fs.writeFileSync('worker',String(process.pid));",
    "  const until=Date.now()+12000;",
    "  const sync=new Int32Array(new SharedArrayBuffer(4));",
    "  while(!fs.existsSync('drain')&&Date.now()<until)Atomics.wait(sync,0,0,20);",
    "  fs.appendFileSync('writes','1');",
    "});"
  ].join('\n'));
  const peer=new Runs(tests,data);
  assert.equal(service.tests,peer.tests);
  assert.notEqual(service.dir,peer.dir);
  const row=lookup(peer,{query:'total'}).matches[0];
  const plan={helper:row.helper,key:row.extract.key};
  const options={requestId:'lease',environment:'fixture',projects:['api'],apiAccount:'runner',purpose:'debug',select:{grep:'one'}};
  t.after(async()=>{
    put('drain','');
    for(const s of [service,peer]){
      for(const runId of s.active.keys())await s.status({runId,waitFor:'completion',waitMs:10000});
      s.db.close();
    }
    rmSync(root,{recursive:true,force:true});
  });
  return {project,tests,data,service,peer,plan,options,put};
}
async function until(predicate){
  for(let i=0;i<400;i++){if(predicate())return;await sleep(25);}
  assert.fail('condition timed out');
}

test('resource handoff prevents extraction through a second project while sharing the same suite',async t=>{
  const {tests,service,peer,plan,options,put}=fixture(t);
  const {runId}=service.start(options,undefined,'owner');
  await until(()=>existsSync(join(tests,'worker')));
  assert.throws(()=>extract(peer,plan),/REUSE_BUSY/);
  const independent=peer.start({...options,apiAccount:undefined},undefined,'other');
  assert.equal((await peer.status({...independent,waitFor:'completion',waitMs:10000})).state,'passed');
  assert.equal(existsSync(join(tests,'writes')),false);
  put('drain','');
  assert.equal((await service.status({runId,waitFor:'completion',waitMs:10000})).state,'passed');
  const path=join(tests,'two.spec.ts'),before=readFileSync(path,'utf8');
  put('two.spec.ts',before+'\n// concurrent edit');
  assert.throws(()=>extract(peer,plan),/REUSE_CHANGED/);
  assert.equal(readFileSync(path,'utf8'),before+'\n// concurrent edit');
  put('two.spec.ts',before);
  assert.equal(extract(peer,plan).changed.length,2);
});

test('resource handoff survives loss of both the service and Playwright parent until the worker drains',async t=>{
  const {project,tests,data,service,peer,plan,options,put}=fixture(t);
  const child=spawn(process.execPath,['--input-type=module','-e',[
    'import {Runs} from '+JSON.stringify(moduleURL('runs')),
    'import {writeFileSync} from "node:fs"',
    'const s=new Runs(...process.argv.slice(1))',
    'const {runId}=s.start('+JSON.stringify(options)+',undefined,"owner")',
    'const timer=setInterval(()=>{const pid=s.active.get(runId)?.child?.pid;if(pid){writeFileSync("runner",JSON.stringify({pid,runId}));clearInterval(timer)}},30)'
  ].join(';'),project,data],{cwd:tests,stdio:'ignore'});
  const exited=once(child,'exit');
  try{
    await until(()=>existsSync(join(tests,'worker'))&&existsSync(join(tests,'runner')));
    const {pid,runId}=JSON.parse(readFileSync(join(tests,'runner')));
    child.kill('SIGKILL');
    await exited;
    process.kill(pid,'SIGKILL');
    await sleep(150);
    assert.equal(existsSync(join(tests,'writes')),false);
    const reopened=new Runs(project,data);
    try{
      assert.equal((await reopened.status({runId})).state,'interrupted');
      assert.equal(reopened.start(options,undefined,'owner').runId,runId);
    } finally{reopened.db.close();}
    for(const scope of [{accountTag:profile.accountTag},{dataTag:profile.dataTag}]){
      assert.throws(()=>reserveApi(data,scope)(),/WRITE_ACCOUNT_BUSY/);
    }
    const free={name:'free',accountTag:'bbbbbbbbbbbbbbbb',dataTag:'cccccccccccccccc'};
    assert.equal(assignAccounts(data,{projects:['ios']},[{...profile,name:'busy'},free]).aliases.ios,'free');
    assert.throws(()=>extract(peer,plan),/REUSE_BUSY/);
  }finally{
    child.kill('SIGKILL');
    await exited;
    put('drain','');
    if(existsSync(join(tests,'worker')))await until(()=>existsSync(join(tests,'writes')));
    await until(()=>{try{reserveApi(data,profile)();return true;}catch{return false;}});
  }
  assert.equal(readFileSync(join(tests,'writes'),'utf8'),'1');
  assert.equal(extract(peer,plan).changed.length,2);
});

const {readSuiteLease,pin}=await import(moduleURL('resource-lock'));
test('resource handoff rejects stale fork tickets after either data or suite changed',t=>{
  const {data,peer,tests,plan}=fixture(t);
  const read=readSuiteLease(peer,tests);
  const release=reserveApi(data,profile,{runner:true});
  const tickets=[read.ticket,...release.tickets];
  assert.equal(tickets.length,3);
  for(const ticket of tickets)pin(ticket).close();
  read.close();assert.equal(release(),true);
  extract(peer,plan);
  for(const ticket of tickets)assert.throws(()=>pin(ticket),/RESOURCE_EXPIRED/);
  const late=spawnSync(process.execPath,['--import='+moduleURL('runner-lease'),'-e',"require('fs').writeFileSync('unexpected','')"],{
    cwd:tests,env:{...process.env,TESTLAB_RUN_LEASE:JSON.stringify({owner:process.pid,tickets})},encoding:'utf8'});
  assert.match(late.stderr,/RESOURCE_EXPIRED/);
  assert.equal(existsSync(join(tests,'unexpected')),false);
});

// Stop the actual extractor after a publication without production fault hooks.
function interrupt({peer,plan,tests},after){
  const result=spawnSync(process.execPath,['--input-type=module','-e',[
    "import fs from 'node:fs'",
    "import {syncBuiltinESMExports} from 'node:module'",
    'const unlink=fs.unlinkSync',
    'let left='+after,
    'fs.unlinkSync=path=>{unlink(path);if(path.endsWith(".previous")&&!--left)process.exit(73)}',
    'syncBuiltinESMExports()',
    'const {extract}=await import('+JSON.stringify(moduleURL('code-index'))+')',
    'extract('+JSON.stringify({tests,dir:peer.dir})+','+JSON.stringify(plan)+')'
  ].join(';')],{encoding:'utf8'});
  assert.equal(result.status,73,result.stderr);
}

test('resource handoff blocks a mixed suite after a crash and never replays over an edit',async t=>{
  const f=fixture(t);
  const {tests,peer,service,options,plan,put}=f;
  const first=join(tests,'one.spec.ts'),second=join(tests,'two.spec.ts');
  const original=readFileSync(first,'utf8'),other=readFileSync(second,'utf8');
  interrupt(f,1);
  assert.match(readFileSync(first,'utf8'),/shared\/total/);
  assert.equal(readFileSync(second,'utf8'),other);
  put('two.spec.ts',other+'\n// new work');
  assert.throws(()=>extract(peer,plan),/REUSE_UNCONFIRMED/);
  const {runId}=service.start(options,undefined,'owner');
  const state=await service.status({runId,waitFor:'completion',waitMs:10000});
  assert.equal(state.state,'error');
  assert.match(JSON.stringify(service.report(runId).errors),/REUSE_UNCONFIRMED/);
  assert.equal(existsSync(join(tests,'worker')),false);
  assert.equal(readFileSync(second,'utf8'),other+'\n// new work');
  put('one.spec.ts',original);
  rmSync(join(tests,'tests/shared/total.ts'));
  put('two.spec.ts',other);
  readSuiteLease(service,tests).close();
  put('two.spec.ts',other+'\n// new work');
  readSuiteLease(service,tests).close();
  assert.throws(()=>extract(peer,plan),/REUSE_CHANGED/);
});

test('resource handoff accepts a complete extraction after losing its acknowledgement',async t=>{
  const f=fixture(t);
  const {tests,peer,options}=f;
  interrupt(f,2);
  const {runId}=peer.start({...options,apiAccount:undefined},undefined,'other');
  const state=await peer.status({runId,waitFor:'completion',waitMs:10000});
  assert.equal(state.state,'passed',JSON.stringify(state.errors));
  assert.equal(lookup(peer,{helper:'tests/shared/total.ts#total'}).matches[0].affectedCount,2);
  writeFileSync(join(tests,'two.spec.ts'),'\n',{flag:'a'});
  readSuiteLease(peer,tests).close();
});

test('resource handoff releases queued readers on cancellation and failed launch',t=>{
  const {service,peer,options,plan,data}=fixture(t);
  service.capacity=0;
  const {runId}=service.start(options,undefined,'owner');
  assert.throws(()=>extract(peer,plan),/REUSE_BUSY/);
  assert.equal(service.cancel(runId).state,'cancelled');
  service.capacity=1;
  const release=reserveApi(data,profile);
  try{
    const failed=service.start({...options,requestId:'conflict'},undefined,'owner');
    assert.equal(failed.state,'error');
    assert.match(JSON.stringify(service.report(failed.runId).errors),/WRITE_ACCOUNT_BUSY/);
    assert.equal(extract(peer,plan).changed.length,2);
  }finally{release();}
});

test('resource handoff reports an unconfirmed API release if only the CLI exits',async t=>{
  const {service,tests,options,put,data}=fixture(t);
  const {runId}=service.start(options,undefined,'owner');
  await until(()=>existsSync(join(tests,'worker')));
  try{
    service.active.get(runId).child.kill('SIGKILL');
    const result=await service.status({runId,waitFor:'completion',waitMs:5000});
    assert.ok(['error','failed'].includes(result.state));
    assert.match(JSON.stringify(service.report(runId).errors),/WRITE_RELEASE_UNVERIFIED/);
    assert.throws(()=>reserveApi(data,profile)(),/WRITE_ACCOUNT_BUSY/);
  } finally{
    put('drain','');
    await until(()=>{try{reserveApi(data,profile)();return true;}catch{return false;}});
  }
  assert.equal(readFileSync(join(tests,'writes'),'utf8'),'1');
});

test('resource handoff preserves an editor save between the last check and replacement',t=>{
  const {tests,peer,plan}=fixture(t);
  const first=join(tests,'one.spec.ts'),second=join(tests,'two.spec.ts');
  const original=readFileSync(first,'utf8'),other=readFileSync(second,'utf8');
  const result=spawnSync(process.execPath,['--input-type=module','-e',[
    "import fs from 'node:fs'",
    "import {syncBuiltinESMExports} from 'node:module'",
    'const rename=fs.renameSync,file='+JSON.stringify(second),
    'let saved=false',
    'fs.renameSync=(a,b)=>{if(!saved&&(a===file||b===file)){saved=true;fs.appendFileSync(file,"// saved")}rename(a,b)}',
    'syncBuiltinESMExports()',
    'const {extract}=await import('+JSON.stringify(moduleURL('code-index'))+')',
    'extract('+JSON.stringify({tests,dir:peer.dir})+','+JSON.stringify(plan)+')'
  ].join(';')],{encoding:'utf8'});
  assert.equal(readFileSync(second,'utf8'),other+'// saved');
  assert.match(result.stderr,/REUSE_CHANGED/);
  assert.equal(readFileSync(first,'utf8'),original);
  assert.equal(existsSync(join(tests,'tests/shared/total.ts')),false);
  readSuiteLease(peer,tests).close();
});

test('resource handoff keeps authenticated HTTP reads and unrelated data available during drain',async t=>{
  const {createServer}=await import('node:http');
  const {createHash}=await import('node:crypto');
  const {duplexPair}=await import('node:stream');
  const {serveClient}=await import(moduleURL('protocol'));
  const {tests,service,peer,options,put}=fixture(t);
  const calls=[];
  const server=createServer((req,res)=>{
    calls.push(req.method+' '+req.url);
    res.end(JSON.stringify({written:existsSync(join(tests,'writes'))}));
  });
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();server.close();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const baseURL='http://127.0.0.1:'+server.address().port+'/';
  const config=JSON.stringify({fixture:{baseURL}});
  put('testlab.environments.json',config);
  const authorization='Bearer local-fixture';
  for(const s of [service,peer])writeFileSync(accountFile(s),JSON.stringify({fixture:{baseURL,profiles:{
    runner:{...profile,authorization},
    shared:{...profile,accountTag:'bbbbbbbbbbbbbbbb',authorization},
    free:{accountTag:'cccccccccccccccc',dataTag:'dddddddddddddddd',authorization}
  }}}),{mode:0o600});
  serveClient(socket,peer);
  let id=0;
  async function rpc(method,params={}){
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await response)[0]).result;
  }
  await rpc('initialize');
  const call=(account,method)=>rpc('tools/call',{
    name:method==='GET'?'http_request':'http_mutate',arguments:{environment:'fixture',path:'/'+account,account,authenticated:true,method},
    _meta:{'dolina/environmentDigest':createHash('sha256').update(config).digest('hex')}
  });
  const {runId}=service.start(options,undefined,'owner');
  await until(()=>existsSync(join(tests,'worker')));
  service.active.get(runId).child.kill('SIGKILL');
  try{
    await service.status({runId,waitFor:'completion',waitMs:5000});
    for(const name of ['runner','shared'])assert.match((await call(name,'POST')).content[0].text,/WRITE_ACCOUNT_BUSY/);
    assert.equal(JSON.parse((await call('runner','GET')).content[0].text).status,200);
    assert.equal(JSON.parse((await call('free','POST')).content[0].text).status,200);
  }finally{
    put('drain','');
    await until(()=>existsSync(join(tests,'writes')));
  }
  const result=JSON.parse((await call('runner','GET')).content[0].text);
  assert.deepEqual(JSON.parse(result.body),{written:true});
  assert.deepEqual(calls,['GET /runner','POST /free','GET /runner']);
  assert.equal(readFileSync(join(tests,'writes'),'utf8'),'1');
});
