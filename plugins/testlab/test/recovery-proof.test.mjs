import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {duplexPair} from 'node:stream';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {copyFileSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const load=name=>import(pathToFileURL(resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist',name+'.mjs')));
const {createWriteGuard,validateWriteScope,readRecoveryProof,reserveApi}=await load('write-guard');
const {serveClient}=await load('protocol');
const {Runs}=await load('runs');
const source='session-a', platform='android', app='org.example.app', serial='fixture-phone';
const accountTag='1234567890abcdef', dataTag='fedcba0987654321';
const environment='fixture', query={platform,accountTag,dataTag};
const projects=[platform], targets={TESTLAB_ANDROID_SERIAL:serial,TESTLAB_ANDROID_APP_ID:app};

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tl-proof-'));
  const storageRoot=join(root,'data'),locks=join(storageRoot,'test-data-locks');
  const project=join(root,'suite');
  mkdirSync(project);
  const service=new Runs(project,storageRoot);
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  const params={environment,projects,appIds:{android:app},androidDevice:serial,writeBinding:'fixture-binding'};
  const record=(runId,owner=source,overrides={})=>{
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,randomUUID(),
      JSON.stringify({...params,...overrides}),'failed',process.pid,'2026-01-01','2026-01-02');
    service.db.prepare('INSERT INTO run_origins VALUES (?,?)').run(runId,owner);
  };
  const reserve=(runId,mode,original)=>createWriteGuard({runId,environment,targets,dir:root,storageRoot,
    writeScope:validateWriteScope({projects,accountTag,dataTags:{android:dataTag},
      ...(mode==='write'?{}:{[mode+'RunId']:original})},projects)});
  const operations=[];
  async function execute({mode='write',original,outcome='verified',owner,overrides,sealError}={}) {
    const runId=randomUUID();
    record(runId,owner,overrides);
    const guard=await reserve(runId,mode,original);
    const socket=createConnection(guard.path);
    const exchange=async(message,expected)=>{
      const reply=once(socket,'data');
      socket.write(JSON.stringify(message)+'\n');
      assert.equal(String((await reply)[0]),expected+'\n');
    };
    try {
      await once(socket,'connect');
      await exchange({runId,environment,platform,accountTag,app,serial,retry:0,mode},'authorized');
      await exchange({op:'begin'},'begin');
      operations.push(mode);
      if(sealError){
        const closed=once(socket,'close');
        socket.write(JSON.stringify({outcome})+'\n');
        await closed;
        assert.equal(guard.blocked(),true);
      }else if(outcome!=='disconnect')await exchange({outcome},'closed');
    } finally {
      socket.destroy();
      await guard.close();
    }
    return runId;
  }
  const lookup=(id,q=query,s=source)=>readRecoveryProof(service,id,q,s);
  const snapshot=()=>Object.fromEntries(readdirSync(locks).sort().map(file=>[file,readFileSync(join(locks,file))]));
  return {service,execute,record,reserve,lookup,operations,snapshot,locks,storageRoot};
}

test('recovery proof survives reopening, without a second write, clearing another pending operation or relaxing the grant',async t=>{
  const {service,execute,reserve,lookup,operations,snapshot}=fixture(t);
  const original=await execute({outcome:'disconnect'});
  const recovered=await execute({mode:'recover',original});
  await assert.rejects(reserve(randomUUID(),'verify',original),/WRITE_RECOVERY_MISMATCH/);
  await assert.rejects(reserve(randomUUID(),'recover',original),/WRITE_RECOVERY_MISMATCH/);
  const saved=snapshot();
  const proof=lookup(original);
  assert.equal(proof.state,'verified');
  assert.equal(proof.verificationRunId,recovered);
  assert.equal(proof.newerActivity,false);
  assert.ok(Number.isFinite(Date.parse(proof.verifiedAt)));
  assert.doesNotMatch(JSON.stringify(proof),new RegExp([accountTag,dataTag,serial,source].join('|')));
  assert.deepEqual(lookup(original),proof);
  const reopened=new Runs(service.project,dirname(service.dir));
  try {assert.deepEqual(readRecoveryProof(reopened,original,query,source),proof);}
  finally {reopened.db.close();}
  assert.deepEqual(operations,['write','recover']);
  assert.deepEqual(saved,snapshot());
  const later=await execute({outcome:'unverified'});
  assert.equal(lookup(original).newerActivity,true);
  assert.equal(lookup(later).state,'pending');
  await assert.rejects(reserve(randomUUID(),'write'),/WRITE_RECOVERY_REQUIRED/);
  await assert.rejects(reserve(randomUUID(),'verify',original),/WRITE_RECOVERY_MISMATCH/);
  const verifier=await execute({mode:'verify',original:later,overrides:{appId:app,appIds:undefined}});
  assert.equal(lookup(later).verificationRunId,verifier);
  assert.equal(lookup(original).newerActivity,true);
  assert.deepEqual(operations,['write','recover','write','verify']);
});

test('proof never falls back to an unbound account, target, source, team or archived record',async t=>{
  const {service,execute,lookup,record,snapshot}=fixture(t);
  const original=await execute({outcome:'unverified'});
  assert.equal(lookup(original).state,'pending');
  const saved=snapshot();
  for(const q of [{...query,accountTag:'0000000000000000'}, {...query,dataTag:'0000000000000000'}, {platform,accountTag}])
    assert.deepEqual(lookup(original,q),{state:'unknown'});
  for(const q of [null,{}, {...query,platform:'__proto__'}, {...query,accountTag:'bad'}, {...query,raw:'extra'}])
    assert.throws(()=>lookup(original,q),/WRITE_SCOPE_INVALID/);
  assert.deepEqual(snapshot(),saved);
  assert.throws(()=>lookup(original,query,'foreign'),/RUN_NOT_FOUND/);
  assert.throws(()=>lookup(original,query,''),/RUN_NOT_FOUND/);
  assert.throws(()=>lookup(original,{...query,platform:'ios'}),/RUN_NOT_FOUND/);
  const foreign=randomUUID();
  record(foreign,source,{team:{scope:'elsewhere'}});
  assert.throws(()=>lookup(foreign),/RUN_NOT_FOUND/);
  const missing=randomUUID();
  record(missing);
  assert.deepEqual(lookup(missing),{state:'unknown'});
  const done=await execute({mode:'recover',original});
  assert.equal(lookup(original).state,'verified');
  service.db.prepare("UPDATE run_origins SET conversation='foreign' WHERE run=?").run(done);
  assert.deepEqual(lookup(original),{state:'unknown'});
  service.db.prepare('UPDATE run_origins SET conversation=? WHERE run=?').run(source,done);
  service.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run('archived:'+done);
  assert.deepEqual(lookup(original),{state:'unknown'});
  service.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run('archived:'+original);
  assert.throws(()=>lookup(original),/RUN_NOT_FOUND/);
});

test('a missing historical receipt is unknown even when the pending marker is empty',async t=>{
  const {execute,lookup,locks}=fixture(t);
  const original=await execute();
  assert.equal(lookup(original).state,'verified');
  for (const name of readdirSync(locks).filter(n=>n.endsWith('.sqlite'))) {
    const db=new DatabaseSync(join(locks,name));
    try {db.exec('DROP TABLE IF EXISTS recovery_proof');}finally{db.close();}
  }
  assert.deepEqual(lookup(original),{state:'unknown'});
});

for(const lock of ['account','shared data'])test('failure to seal '+lock+' keeps both markers without a false proof',async t=>{
  const {execute,lookup,reserve,locks}=fixture(t);
  const original=await execute({outcome:'unverified'});
  const path=key=>join(locks,createHash('sha256').update(key).digest('hex')+'.sqlite');
  const modify=(key,sql)=>{
    const db=new DatabaseSync(path(key));
    try {db.exec(sql);}finally {db.close();}
  };
  const resource='data:'+dataTag;
  const key=lock==='account'?accountTag:resource;
  if(key===accountTag)modify(key,'CREATE TABLE recovery_proof(broken TEXT)');
  else modify(key,"CREATE TRIGGER refuse BEFORE DELETE ON pending BEGIN SELECT RAISE(IGNORE); END");
  await execute({mode:'recover',original,sealError:true});
  assert.equal(lookup(original).state,'pending');
  for(const tag of [accountTag,resource]){
    const db=new DatabaseSync(path(tag),{readOnly:true});
    try {assert.equal(db.prepare('SELECT run FROM pending').get()?.run,original);}
    finally {db.close();}
  }
  await assert.rejects(reserve(randomUUID(),'write'),/WRITE_RECOVERY_REQUIRED/);
  modify(key,key===accountTag?'DROP TABLE recovery_proof':'DROP TRIGGER refuse');
  const verification=await execute({mode:'verify',original});
  assert.equal(lookup(original).verificationRunId,verification);
});

test('later activity and verification are bound to the same source, environment, device and app',async t=>{
  const {execute,lookup,service}=fixture(t);
  const original=await execute({outcome:'unverified'});
  const verified=await execute({mode:'recover',original});
  await execute({owner:'elsewhere'});
  assert.equal(lookup(original).newerActivity,false);
  const current=JSON.parse(service.db.prepare('SELECT params FROM runs WHERE id=?').get(verified).params);
  for(const diff of [{team:{scope:'other'}},{androidDevice:'another-phone'},{environment:'staging'},{appIds:{android:'wrong.app'}}]){
    service.db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify({...current,...diff}),verified);
    assert.deepEqual(lookup(original),{state:'unknown'});
  }
});

test('run_report validates original conversation and exposes only a read-only recovery receipt',async t=>{
  const {service,execute,snapshot}=fixture(t);
  const runId=await execute();
  const saved=snapshot();
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,service);
  let id=0;
  async function rpc(method,params={}) {
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse(String((await reply)[0])).result;
  }
  await rpc('initialize');
  const descriptor=(await rpc('tools/list')).tools.find(v=>v.name==='run_report');
  assert.equal(descriptor.annotations.readOnlyHint,true);
  assert.ok(descriptor.inputSchema.properties.recoveryProof);
  const call=(_meta,args={})=>rpc('tools/call',{name:'run_report',arguments:{runId,recoveryProof:query,...args},_meta});
  const chat={'dolina/sourceConversation':source};
  for(const _meta of [{},{'dolina/sourceConversation':'other'},{...chat,'dolina/managedRead':true},{...chat,'dolina/userGesture':true}])
    assert.equal((await call(_meta)).isError,true);
  for(const args of [{card:true},{historyOnly:true},{compareRunId:runId}])assert.equal((await call(chat,args)).isError,true);
  const reply=await call(chat);
  assert.equal(reply.isError,undefined,reply.content[0].text);
  const body=JSON.parse(reply.content[0].text);
  assert.deepEqual(Object.keys(body),['recoveryProof']);
  assert.equal(body.recoveryProof.verificationRunId,runId);
  assert.deepEqual(snapshot(),saved);
});

test('run_report follows an interrupted write to its owner, never the verification or cleanup attempt',async t=>{
  const {service,record}=fixture(t);
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,service);
  let id=0;
  const rpc=async(method,params={})=>{
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const {result}=JSON.parse(String((await reply)[0]));
    assert.ok(!result.isError,JSON.stringify(result));
    return result;
  };
  await rpc('initialize');
  const report=async(runId,owner=source,brief=true,extra={})=>{
    const response=await rpc('tools/call',{name:'run_report',arguments:{runId,brief},
      _meta:{'dolina/sourceConversation':owner,...extra}});
    return JSON.parse(response.content[0].text);
  };
  const run=(state,params={})=>{
    const runId=randomUUID();
    record(runId,source,{catalogId:'example',...params});
    service.db.prepare('UPDATE runs SET state=? WHERE id=?').run(state,runId);
    return runId;
  };
  const writeTurns={android:'opaque'};
  const original=run('failed',{writeTurns});
  service.recordEvent(original,{kind:'runner.error',message:'RESTORE_UNVERIFIED',interruptedWrite:platform});
  assert.equal((await report(original)).interruptedWrite.runId,original);
  for(const recoveryMode of ['verify','recover']){
    const attempt=run('failed',{writeOriginal:original,recoveryMode});
    service.recordEvent(attempt,{kind:'runner.error',message:'RESTORE_UNVERIFIED',pendingWriteRunId:original,pendingWritePlatform:platform});
    const full=await report(attempt,source,false);
    assert.equal(full.run.runId,attempt);
    assert.equal(full.interruptedWrite.runId,original);
    assert.equal(full.selection,undefined);
    assert.deepEqual((await report(attempt)).interruptedWrite,full.interruptedWrite);
    assert.equal((await report(attempt,'peer')).interruptedWrite,undefined);
    assert.equal((await report(attempt,source,true,{'dolina/managedRead':true})).interruptedWrite,undefined);
  }
  for(const state of ['cancelled','interrupted']){
    const active=run(state,{writeTurns});
    assert.equal((await report(active)).interruptedWrite.runId,active);
    const recovery=run(state,{writeOriginal:original});
    assert.equal((await report(recovery)).interruptedWrite.runId,original);
    assert.equal((await report(run(state,{writeBinding:undefined}))).interruptedWrite,undefined);
  }
  const queued=run('cancelled',{writeTurns});
  service.recordEvent(queued,{kind:'run.cancelledQueued'});
  assert.equal((await report(queued)).interruptedWrite,undefined);
  const forged=run('failed',{writeTurns});
  service.recordEvent(forged,{kind:'runner.error',message:'RESTORE_UNVERIFIED · '+original});
  assert.equal((await report(forged)).interruptedWrite,undefined);
  const recovery=run('interrupted',{writeOriginal:original});
  service.db.prepare('UPDATE run_origins SET conversation=? WHERE run=?').run('another',original);
  assert.equal((await report(recovery)).interruptedWrite,undefined);
  service.db.prepare('UPDATE run_origins SET conversation=? WHERE run=?').run(source,original);
  service.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run('archived:'+original);
  assert.equal((await report(recovery)).interruptedWrite,undefined);
});

// Exercise the actual socket protocol and kill an isolated process inside
// the guard callback. No crash hooks or environment switches in production.
async function worker({module,storageRoot,runId,environment,targets,accountTag,dataTag,platform,app,serial,point}) {
  const {createWriteGuard,validateWriteScope}=await import(module);
  const {DatabaseSync,StatementSync}=await import('node:sqlite');
  const {createConnection}=await import('node:net');
  const {once}=await import('node:events');
  const {join}=await import('node:path');
  const {mkdirSync}=await import('node:fs');
  const dir=join(storageRoot,'worker');
  mkdirSync(dir,{recursive:true});
  const projects=[platform];
  const scope=validateWriteScope({projects,accountTag,dataTags:{[platform]:dataTag}},projects);
  const guard=await createWriteGuard({runId,environment,targets,dir,storageRoot,writeScope:scope});
  const socket=createConnection(guard.path);
  socket.on('close',()=>{throw Error('unexpected guard disconnect')});
  const exchange=async message=>{
    const response=once(socket,'data');
    socket.write(JSON.stringify(message)+'\n');
    return String((await response)[0]).trim();
  };
  await once(socket,'connect');
  if(await exchange({runId,environment,platform,accountTag,app,serial,retry:0,mode:'write'})!=='authorized')throw Error('authorization');
  const {writeSync}=await import('node:fs');
  const crash=phase=>{
    if(phase!==point)return;
    writeSync(1,phase);
    process.kill(process.pid,'SIGKILL');
  };
  const run=StatementSync.prototype.run, exec=DatabaseSync.prototype.exec;
  let sealing=false;
  StatementSync.prototype.run=function(...args){
    const result=run.apply(this,args);
    if(/^INSERT INTO (?:main\.)?pending/.test(this.sourceSQL))crash('first-marker');
    if(/INSERT OR REPLACE INTO (?:main\.)?recovery_proof/.test(this.sourceSQL))sealing=true;
    return result;
  };
  DatabaseSync.prototype.exec=function(sql){
    if(point==='dirty-pages'&&!sealing&&sql==='BEGIN IMMEDIATE'){
      const schemas=this.prepare('PRAGMA database_list').all().filter(row=>row.name!=='temp');
      if(schemas.length!==2)throw Error('missing attached database');
      for(const {name} of schemas){
        const pragma=key=>this.prepare('PRAGMA '+name+'.'+key).get()[key];
        if(pragma('journal_mode')!=='delete'||pragma('synchronous')!==3)throw Error('unsafe journal');
        exec.call(this,'PRAGMA '+name+'.cache_size=2; PRAGMA '+name+'.cache_spill=YES; CREATE TABLE IF NOT EXISTS '+
          name+'.pressure(value BLOB)');
      }
    }
    const accountCommit=sealing&&sql==='COMMIT'&&this.prepare(
      "SELECT 1 FROM main.sqlite_master WHERE name='recovery_proof'").get();
    if(accountCommit&&point==='dirty-pages'){
      // Force rollback journals and uncommitted dirty pages onto disk in
      // both files. A process kill without spill only tests the page cache.
      for(const {name} of this.prepare('PRAGMA database_list').all()){
        if(name!=='temp')exec.call(this,'INSERT INTO '+name+'.pressure VALUES (zeroblob(200000))');
      }
      crash('dirty-pages');
    }
    if(accountCommit)crash('before-commit');
    const result=exec.call(this,sql);
    if(accountCommit)crash('after-commit');
    return result;
  };
  if(await exchange({op:'begin'})!=='begin')throw Error('begin');
  crash('after-begin');
  await exchange({outcome:'verified'});
  throw Error('fault was not reached');
}

for(const point of ['first-marker','after-begin','before-commit','dirty-pages','after-commit']){
  test('forced process exit at '+point+' leaves account and data in a single recoverable state',async t=>{
    const {storageRoot,locks,record,lookup,reserve,execute,snapshot,operations}=fixture(t);
    const runId=randomUUID();
    record(runId);
    const module=pathToFileURL(resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist/write-guard.mjs')).href;
    const payload={module,storageRoot,runId,environment,targets,accountTag,dataTag,platform,app,serial,point};
    const result=spawnSync(process.execPath,['--input-type=module','-e',
      'await ('+worker.toString()+')('+JSON.stringify(payload)+')'],{encoding:'utf8',timeout:10000});
    assert.ifError(result.error);
    assert.equal(result.stdout,point,result.stderr);
    if(process.platform==='win32')assert.notEqual(result.status,0,result.stderr);
    else assert.equal(result.signal,'SIGKILL',result.stderr);
    const pending=point==='after-begin'||point==='before-commit'||point==='dirty-pages';
    // A read-write SQLite open performs hot-journal recovery just as the next
    // lease owner would. Try the shared resource before the account.
    for(const key of ['data:'+dataTag,accountTag]){
      const file=join(locks,createHash('sha256').update(key).digest('hex')+'.sqlite');
      if(point==='dirty-pages'){
        // Only inspect a disposable copy without its journal. Seeing an empty
        // table here proves the subsequent recovery really used the journal.
        const raw=file+'.snapshot';
        copyFileSync(file,raw);
        const uncommitted=new DatabaseSync(raw,{readOnly:true});
        try {assert.equal(uncommitted.prepare('SELECT count(*) AS n FROM pending').get().n,0);}
        finally {uncommitted.close();}
      }
      const db=new DatabaseSync(file);
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(db.prepare('SELECT run FROM pending').all().map(r=>r.run),pending?[runId]:[],key);
      }finally{db.close();}
    }
    const before=snapshot();
    const state=point==='after-commit'?'verified':pending?'pending':'unknown';
    for(let i=0;i<2;i++)assert.equal(lookup(runId).state,state);
    assert.deepEqual(snapshot(),before);
    assert.deepEqual(operations,[]);
    await assert.rejects(reserve(randomUUID(),'verify',randomUUID()),/WRITE_RECOVERY_MISMATCH/);
    if(pending){
      assert.throws(()=>reserveApi(storageRoot,{accountTag:'eeeeeeeeeeeeeeee',dataTag}),/WRITE_RECOVERY_REQUIRED/);
      await assert.rejects(reserve(randomUUID(),'write'),/WRITE_RECOVERY_REQUIRED/);
      const verified=await execute({mode:'verify',original:runId});
      assert.equal(lookup(runId).verificationRunId,verified);
      assert.deepEqual(operations,['verify']);
    }
    await assert.rejects(reserve(randomUUID(),'recover',runId),/WRITE_RECOVERY_MISMATCH/);
    reserveApi(storageRoot,{accountTag,dataTag})();
  });
}

for(const share of ['account','dataset'])test('two platforms sharing one '+share+' keep separate proofs',async t=>{
  const {storageRoot,record,lookup}=fixture(t);
  const runId=randomUUID();
  const projects=['ios','android'];
  const accountTags={android:accountTag,ios:share==='account'?accountTag:'1111111111111111'};
  const dataTags={android:dataTag,ios:share==='dataset'?dataTag:'2222222222222222'};
  const bothTargets={...targets,TESTLAB_IOS_UDID:'ios-phone',TESTLAB_IOS_APP_ID:app};
  record(runId,source,{projects,appIds:{android:app,ios:app},iosDevice:bothTargets.TESTLAB_IOS_UDID});
  const guard=await createWriteGuard({runId,environment,targets:bothTargets,dir:dirname(storageRoot),storageRoot,
    writeScope:validateWriteScope({projects,accountTags,dataTags},projects)});
  const clients=[];
  try{
    for(const platform of projects){
      const socket=createConnection(guard.path);
      clients.push(socket);
      const exchange=async message=>{
        const reply=once(socket,'data');
        socket.write(JSON.stringify(message)+'\n');
        return String((await reply)[0]).trim();
      };
      await once(socket,'connect');
      assert.equal(await exchange({runId,environment,platform,accountTag:accountTags[platform],app,
        serial:bothTargets[platform==='ios'?'TESTLAB_IOS_UDID':'TESTLAB_ANDROID_SERIAL'],retry:0,mode:'write'}),'authorized');
      assert.equal(await exchange({op:'begin'}),'begin');
      for(const dataTag of new Set(Object.values(dataTags)))assert.throws(()=>reserveApi(storageRoot,{dataTag}),/WRITE_ACCOUNT_BUSY/);
      assert.equal(await exchange({outcome:'verified'}),'closed');
    }
    assert.deepEqual(guard.failures(),[]);
  }finally{for(const socket of clients)socket.destroy();await guard.close();}
  for(const platform of projects){
    const q={platform,accountTag:accountTags[platform],dataTag:dataTags[platform]};
    assert.equal(lookup(runId,q).verificationRunId,runId);
    reserveApi(storageRoot,q)();
  }
});

test('legacy account-only pending marker is recoverable with the original data binding',async t=>{
  const {execute,lookup,locks}=fixture(t);
  const original=await execute({outcome:'disconnect'});
  const file=join(locks,createHash('sha256').update('data:'+dataTag).digest('hex')+'.sqlite');
  const db=new DatabaseSync(file);
  try{db.exec('DELETE FROM pending');}finally{db.close();}
  const verification=await execute({mode:'verify',original});
  assert.equal(lookup(original).verificationRunId,verification);
});

test('lost worker after dispatch keeps opaque baseline and one recovery intent across new processes',async t=>{
  const {reserve,record,lookup}=fixture(t);
  const original=randomUUID();
  async function connect(run,mode){
    record(run);
    const guard=await reserve(run,mode,mode==='write'?undefined:original);
    const socket=createConnection(guard.path);
    await once(socket,'connect');
    const exchange=async message=>{
      const response=once(socket,'data');
      socket.write(JSON.stringify(message)+'\n');
      return (await response)[0].toString().trim();
    };
    assert.equal(await exchange({runId:run,environment,platform,accountTag,app,serial,retry:0,mode}),'authorized');
    return {exchange,close:async()=>{socket.destroy();await guard.close();}};
  }
  const one=await connect(original,'write');
  const trip=event=>({op:'trip',event});
  const {salt}=JSON.parse(await one.exchange(trip('open')));
  const group='g';
  const first='private-first',second='private-second';
  assert.equal(await one.exchange(trip({kind:'baseline',group,ids:[first],empty:false,checks:['a','b','c']})),'recorded');
  assert.equal(await one.exchange({op:'begin'}),'begin');
  const add={kind:'intent',group,action:'add',target:second,phase:'business'};
  assert.equal(await one.exchange(trip(add)),'recorded');
  await one.close();
  await assert.rejects(reserve(randomUUID(),'write'),/WRITE_RECOVERY_REQUIRED/);
  const two=await connect(randomUUID(),'recover');
  const saved=JSON.parse(await two.exchange(trip('pending')));
  assert.equal(saved.salt,salt);
  assert.doesNotMatch(JSON.stringify(saved),/private-first|private-second/);
  assert.deepEqual(saved.events.map(x=>x.kind),['baseline','intent']);
  assert.equal(await two.exchange({op:'begin'}),'begin');
  await two.close();
  const three=await connect(randomUUID(),'recover');
  const state=JSON.parse(await three.exchange(trip('pending')));
  assert.equal(state.events.at(-1).action,'remove');
  assert.equal(await three.exchange({op:'begin'}),'ROUNDTRIP_REPLAY');
  await three.close();
  const id=randomUUID();
  const last=await connect(id,'verify');
  assert.equal(await last.exchange({op:'begin',readOnly:true}),'begin');
  assert.equal(await last.exchange({outcome:'verified'}),'closed');
  await last.close();
  assert.equal(lookup(original).verificationRunId,id);
});
