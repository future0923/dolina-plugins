import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const load=file=>import(pathToFileURL(join(plugin,'dist',file+'.mjs')));
const {accountFile,accountPool,accountSequence,environmentSummary,readEnvironments}=await load('http');
const {createWriteGuard,validateWriteScope,reserveApi}=await load('write-guard');
const {deliveryKey,reserveRound,reviewDelivery}=await load('unattended');
const {openDevice,testAccountTag,accountTransition,claimTestData,preflightTestData}=
  await import(pathToFileURL(join(plugin,'templates/project/kit/device.mjs')));

const serial='mock-android',appId='org.example.test',aliases=['mixed','empty','full'];
const checks=['added','opened','removed'],projects=['android'],environment='qa';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'tl-accounts-'));
  const service={tests:root,dir:root};
  const manifest=join(root,'testlab.environments.json');
  const entry={
    baseURL:'https://fixture.invalid/',
    mobileTarget:{device:serial,appId,testOnly:true,version:'1.2',build:'42',channel:'fixture'},
    profiles:Object.fromEntries(aliases.map(alias=>[alias,{accountTag:testAccountTag(randomUUID()),
      platform:'android',authorization:randomUUID(),mobileLogin:{user:randomUUID(),code:randomUUID(),consent:true}}]))
  };
  const save=(value=entry)=>writeFileSync(accountFile(service),JSON.stringify({qa:value}),{mode:0o600});
  const configure=(value={qa:{baseURL:entry.baseURL}})=>writeFileSync(manifest,JSON.stringify(value));
  const read=(round=2,names=aliases)=>accountSequence(service,environment,names,round,serial,appId);
  const cleanup=[];
  t.after(async()=>{
    try{for(const dispose of cleanup.reverse())await dispose();}
    finally{rmSync(root,{force:true,recursive:true});}
  });
  save();
  configure();
  return {entry,root,service,save,configure,manifest,read,cleanup};
}

test('five rounds keep the same contract and only expose non-secret aliases in discovery',async t=>{
  const {entry,root,service,read,save}=fixture(t);
  const order=[0,1,2,0,2].map((_,i)=>read(i+1));
  assert.equal(new Set(order.map(s=>s.contract)).size,1);
  assert.deepEqual(order.map(s=>s.selected.tag),[0,1,2,0,2].map(i=>entry.profiles[aliases[i]].accountTag));
  assert.ok(order.every(s=>s.home.tag===entry.profiles.mixed.accountTag));
  const summary=await environmentSummary(root,service);
  assert.deepEqual(summary.accounts[0].profiles.map(p=>p.alias),aliases);
  for(const p of Object.values(entry.profiles)){
    for(const value of [p.authorization,p.accountTag,p.mobileLogin.code,p.mobileLogin.user])
      assert.equal(JSON.stringify(summary).includes(value),false);
  }
  entry.mobileTarget.channel='other';
  save();
  assert.notEqual(read().contract,order[0].contract);
  assert.throws(()=>order[0].current(),/ROUNDTRIP_ACCOUNTS/);
});

test('the only missing environment allowed is an explicitly local-only test target with an empty manifest',t=>{
  const {manifest,read,entry,save,configure}=fixture(t);
  for(const localOnly of [false,true]){
    entry.mobileTarget.localOnly=localOnly;
    save();
    configure({});
    if(localOnly)assert.ok(read().contract);
    else assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
    for(const invalid of [null,[],{other:{baseURL:entry.baseURL}},{qa:{}},{qa:{baseURL:'https://other.invalid'}}]){
      configure(invalid);
      assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
    }
    writeFileSync(manifest,'{');
    assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
    rmSync(manifest);
    assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
  }
  configure({});
  entry.mobileTarget.device='wrong';
  save();
  assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
});

test('account binding allows the exact environment byte limit and rejects oversized or linked manifests',async t=>{
  const {entry,service,manifest,root,read}=fixture(t);
  const config={qa:{baseURL:entry.baseURL}},body=JSON.stringify(config).padEnd(65536);
  const pool=()=>accountPool(service,environment,aliases);
  writeFileSync(manifest,body);
  assert.ok(read().contract);
  assert.equal(pool().length,aliases.length);
  assert.deepEqual(await readEnvironments(root),config);
  const rejected=async()=>{
    assert.throws(read,/ROUNDTRIP_ACCOUNTS/);
    assert.throws(pool,/WRITE_SCOPE_INVALID/);
    await assert.rejects(readEnvironments(root));
  };
  writeFileSync(manifest,body+' ');
  await rejected();
  rmSync(manifest);
  mkdirSync(manifest);
  await rejected();
  if(process.platform!=='win32'){
    rmSync(manifest,{recursive:true});
    const other=join(root,'other.json');
    writeFileSync(other,body);
    symlinkSync(other,manifest);
    await rejected();
  }
});

test('a FIFO in place of the environment manifest cannot hold the guard open',
  {skip:process.platform==='win32'},t=>{
    const {service,manifest}=fixture(t);
    rmSync(manifest);
    execFileSync('mkfifo',[manifest]);
    // A regression must fail within a bounded interval instead of wedging
    // this test process on a synchronous open with no writer.
    execFileSync(process.execPath,['--input-type=module','-e',
      "import assert from 'node:assert/strict';"+
      "const {accountSequence}=await import(process.argv[1]);"+
      "assert.throws(()=>accountSequence(...JSON.parse(process.argv[2])),/ROUNDTRIP_ACCOUNTS/);",
      pathToFileURL(join(plugin,'dist/http.mjs')).href,
      JSON.stringify([service,environment,aliases,2,serial,appId])],{timeout:5000,killSignal:'SIGKILL'});
  });

test('invalid aliases, missing identities and mismatched test targets fail before a login',t=>{
  const {service,entry,read,save}=fixture(t);
  for(const names of [null,[],aliases.slice(1),[...aliases,'four'],['mixed','mixed','full'],['mixed','!','full']])
    assert.throws(()=>read(2,names),/ROUNDTRIP_ACCOUNTS/);
  for(const round of [0,6,1.5,'2'])assert.throws(()=>read(round),/ROUNDTRIP_ACCOUNTS/);
  assert.throws(()=>accountSequence({...service,team:{scope:'team'}},environment,aliases,2,serial,appId),/ROUNDTRIP_ACCOUNTS/);
  for(const change of [
    e=>delete e.profiles.full,
    e=>e.profiles.full.accountTag=e.profiles.empty.accountTag,
    e=>e.profiles.full.mobileLogin.user=e.profiles.mixed.mobileLogin.user,
    e=>e.profiles.full.platform='ios',
    e=>e.profiles.full.accountTag='invalid',
    e=>e.profiles.full.dataTag=testAccountTag('shared'),
    e=>delete e.profiles.full.mobileLogin,
    e=>e.profiles.full.mobileLogin.consent=false,
    e=>e.profiles.full.mobileLogin.user='a\nb',
    e=>e.profiles.full.mobileLogin.code='x\0y',
    e=>e.mobileTarget.channel='mock\nchannel',
    e=>e.mobileTarget.version=' ',
    e=>delete e.mobileTarget.build,
    e=>e.mobileTarget.testOnly=false,
    e=>e.mobileTarget.appId='org.example.other',
    e=>e.mobileTarget.device='other',
  ]){
    const bad=structuredClone(entry);
    change(bad);
    save(bad);
    assert.throws(read,/ROUNDTRIP_ACCOUNTS/,String(change));
  }
});

// Only the SDK is synthetic. The kit talks to a real isolated guard socket,
// including durable account reservations and unknown write outcomes.
async function session(t){
  const f=fixture(t);
  const {root,read,cleanup}=f;
  const runId=randomUUID(),sequence=read(),permit=join(root,'permit');
  const targets={TESTLAB_ANDROID_SERIAL:serial,TESTLAB_ANDROID_APP_ID:appId,TESTLAB_ACTION_PERMIT:permit};
  const guardFor=seq=>createWriteGuard({runId,environment,targets,dir:root,storageRoot:root,
    writeScope:validateWriteScope({projects,accountTag:seq.selected.tag},projects),sequence:seq,
    tripOptions:{checks,strict:true,batch:{id:randomUUID(),round:2},started:Date.now()}});
  writeFileSync(permit,'');
  const prev=process.env;
  process.env=Object.fromEntries(Object.entries(prev).filter(([k])=>!k.startsWith('TESTLAB_')));
  cleanup.push(()=>{process.env=prev;});
  Object.assign(process.env,{HOME:root,TMPDIR:root,TEMP:root,TMP:root,...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment});
  const guard=await guardFor(sequence);
  cleanup.push(()=>guard.close());
  process.env.TESTLAB_WRITE_SOCKET=guard.path;
  const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
    apps:{open:async()=>{}},sessions:{close:async()=>{}}
  })};
  const device=await openDevice({sdk,platform:'android',serial,app:appId,screenshots:false});
  cleanup.push(()=>device.close());
  const op=(name,tag)=>accountTransition(device,0,name,tag);
  return {...f,runId,guard,guardFor,device,op,permit,...sequence};
}

test('both identities stay reserved, grants only open for the selected account and return must be verified',async t=>{
  const {guard,op,device,root,home,selected}=await session(t);
  for(const accountTag of [home.tag,selected.tag])
    assert.throws(()=>reserveApi(root,{accountTag})(),/WRITE_ACCOUNT_BUSY/);
  await assert.rejects(op('returnLogin'),/ROUNDTRIP_LOGIN/);
  await assert.rejects(op('loginVerified',home.tag),/ROUNDTRIP_LOGIN/);
  await assert.rejects(preflightTestData(device,0),/ROUNDTRIP_LOGIN/);
  assert.deepEqual(await op('login'),{from:home.tag,to:selected.tag,login:selected.login});
  await assert.rejects(op('login'),/ROUNDTRIP_LOGIN/);
  await preflightTestData(device,0);
  await assert.rejects(claimTestData(device,home.tag,0),/WRITE_ACCOUNT/);
  assert.deepEqual(await op('returnLogin'),{from:selected.tag,to:home.tag,login:home.login});
  await assert.rejects(op('returnLogin'),/ROUNDTRIP_LOGIN/);
  await assert.rejects(op('loginVerified',selected.tag),/ROUNDTRIP_LOGIN/);
  assert.equal(guard.loginRestored(),false);
  await op('loginVerified',home.tag);
  assert.equal(guard.loginRestored(),true);
  await assert.rejects(op('login'),/ROUNDTRIP_LOGIN/);
  await assert.rejects(claimTestData(device,selected.tag,0),/ROUNDTRIP_LOGIN/);
});

for(const phase of ['login','returnLogin','loginVerified']){
  test(phase+' rechecks live consent, identity and action permit before changing phase',async t=>{
    const {guard,op,entry,home,save,permit}=await session(t);
    if(phase!=='login')await op('login');
    if(phase==='loginVerified')await op('returnLogin');
    const profile=phase==='login'?'empty':'mixed';
    const attempt=()=>op(phase,home.tag);
    for(const patch of [{consent:false},{user:randomUUID()}]){
      const revised=structuredClone(entry);
      Object.assign(revised.profiles[profile].mobileLogin,patch);
      save(revised);
      await assert.rejects(attempt(),/ROUNDTRIP_LOGIN/);
    }
    save();
    rmSync(permit);
    await assert.rejects(attempt(),/ROUNDTRIP_LOGIN/);
    assert.equal(guard.loginRestored(),false);
    writeFileSync(permit,'');
    await attempt();
  });
}

async function baseline(device,tag){
  const grant=await claimTestData(device,tag,0);
  await grant.trip('open');
  await grant.trip({kind:'baseline',group:'collection',ids:[],empty:true,checks});
  return grant;
}

for(const phase of ['claim','begin','intent']){
  for(const revoke of ['consent','permit']){
    test('revoked '+revoke+' blocks a new business action at '+phase,async t=>{
      const {op,guard,device,entry,save,selected,permit,runId}=await session(t);
      await op('login');
      const grant=phase!=='claim'?await baseline(device,selected.tag):undefined;
      if(phase==='intent')await grant.begin();
      if(revoke==='consent'){
        entry.profiles.empty.mobileLogin.consent=false;
        save();
      }else rmSync(permit);
      if(phase==='claim')await assert.rejects(claimTestData(device,selected.tag,0),/ROUNDTRIP_LOGIN/);
      if(phase==='begin')await assert.rejects(grant.begin(),/ROUNDTRIP_LOGIN/);
      if(phase==='intent')await assert.rejects(grant.trip({kind:'intent',group:'collection',
        action:'add',phase:'business',target:randomUUID()}),/ROUNDTRIP_LOGIN/);
      assert.equal(guard.pendingRun(),phase==='intent'?runId:undefined);
      assert.equal(guard.tripResult()?.events.some(e=>e.kind==='intent')??false,false);
    });
  }
}

test('revoking login consent does not prevent recording cleanup of an already dispatched addition',async t=>{
  const {op,guard,device,selected,entry,save}=await session(t);
  await op('login');
  const grant=await baseline(device,selected.tag);
  await grant.begin();
  const add={group:'collection',action:'add',phase:'business',target:randomUUID()};
  await grant.trip({...add,kind:'intent'});
  entry.profiles.empty.mobileLogin.consent=false;
  save();
  await grant.trip({...add,kind:'receipt',outcome:'returned'});
  const cleanup={...add,action:'remove',phase:'cleanup'};
  await grant.trip({...cleanup,kind:'intent'});
  await grant.trip({...cleanup,kind:'receipt',outcome:'returned'});
  await grant.trip({kind:'verified',group:'collection',ids:[],empty:true});
  await grant.finish(true);
  assert.equal(guard.pendingRun(),undefined);
  assert.equal(guard.tripResult().sealed,true);
  await assert.rejects(op('returnLogin'),/ROUNDTRIP_LOGIN/);
  assert.equal(guard.loginRestored(),false);
});

test('an unknown write prevents switching away or using the unresolved account as home in another batch',async t=>{
  const {op,guard,guardFor,device,root,runId,read,selected}=await session(t);
  await op('login');
  const grant=await baseline(device,selected.tag);
  await grant.begin();
  await grant.trip({kind:'intent',group:'collection',action:'add',phase:'business',target:randomUUID()});
  await assert.rejects(op('returnLogin'),/ROUNDTRIP_LOGIN/);
  await grant.finish(false);
  assert.equal(guard.pendingRun(),runId);
  await assert.rejects(op('returnLogin'),/ROUNDTRIP_LOGIN/);
  assert.equal(guard.loginRestored(),false);
  await guard.close();
  assert.throws(()=>reserveApi(root,{accountTag:selected.tag})(),/WRITE_RECOVERY_REQUIRED/);
  await assert.rejects(guardFor(read(2,['empty','mixed','full'])).then(next=>next.close()),/WRITE_RECOVERY_REQUIRED/);
});

function database(t){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runtime_options(name TEXT,value INTEGER);'+
    'CREATE TABLE runs(id TEXT,params TEXT,state TEXT);CREATE TABLE run_origins(run TEXT,conversation TEXT)');
  t.after(()=>db.close());
  return db;
}

test('a new turn, account order or conversation cannot borrow another batch prefix',t=>{
  const {read}=fixture(t);
  const db=database(t);
  const owner=randomUUID(),turn=randomUUID(),id=randomUUID(),runId=randomUUID();
  const params={catalogKey:'sample',projects,androidDevice:serial,appId,environment,
    requiredChecks:checks,unattended:true,writeBinding:randomUUID(),accountContract:read(1).contract,
    receiptKey:deliveryKey(owner,turn),stability:{id,round:1},repeat:1,retries:0};
  db.prepare('INSERT INTO runs VALUES (?,?,?)').run(runId,JSON.stringify(params),'passed');
  db.prepare('INSERT INTO run_origins VALUES (?,?)').run(runId,owner);
  const next=(change,conversation=owner)=>reserveRound(db,{...params,writeBinding:randomUUID(),
    stability:{id,round:2},...change},conversation,()=>{throw Error('review reached');},randomUUID());
  for(const change of [
    {accountContract:read(2,['mixed','full','empty']).contract},
    {accountContract:undefined},
    {receiptKey:deliveryKey(owner,randomUUID())},
    {receiptKey:undefined},
  ])assert.throws(()=>next(change),/ROUNDTRIP_PREFIX/);
  assert.throws(()=>next({},randomUUID()),/ROUNDTRIP_PREFIX/);
  assert.throws(()=>next({stability:{id:randomUUID(),round:2}}),/ROUNDTRIP_ORDER/);
  assert.throws(()=>next({accountContract:read(2).contract}),/review reached/);
});

test('host delivery needs five complete, recovered, referenced runs from one uninterrupted turn',t=>{
  const {root}=fixture(t);
  const db=database(t);
  const owner=randomUUID(),key=deliveryKey(owner,randomUUID()),foreign=deliveryKey(owner,randomUUID());
  const ids=Array.from({length:5},()=>randomUUID()),id=randomUUID();
  const params=ids.map((_,i)=>({receiptKey:key,stability:{id,round:i+1}}));
  ids.forEach((runId,i)=>db.prepare('INSERT INTO runs VALUES (?,?,?)').run(runId,JSON.stringify(params[i]),'passed'));
  const dir=join(root,'turn-receipts'),file=join(dir,key+'.json');
  mkdirSync(dir);
  const record={key,clean:true,answer:true,intervened:false,sameRoute:true,
    results:ids.map(id=>({id,reported:true,referenced:true}))};
  const facts={fullRegression:true,roundTrip:{eligible:true,hostReview:'required'},
    stability:{status:'complete',completed:5,target:5,hostReview:'required',
      rounds:ids.map((runId,i)=>({runId,round:i+1,state:'passed',verified:3,required:3,recovered:true}))}};
  const review=(acceptance=structuredClone(facts))=>{
    reviewDelivery(db,params.at(-1),ids.at(-1),acceptance,root);
    return acceptance;
  };
  assert.equal(review().delivery,undefined);
  writeFileSync(file,'{');
  assert.equal(review().delivery,undefined);
  for(const change of [
    r=>r.key=foreign,
    r=>r.clean=false,
    r=>r.intervened=true,
    r=>r.sameRoute=false,
    r=>delete r.answer,
    r=>r.results.shift(),
    r=>r.results[0].reported=false,
    r=>r.results[1].referenced=false,
    r=>r.results[4].referenced=false,
    r=>r.results.push(r.results[0]),
  ]){
    const revised=structuredClone(record);
    change(revised);
    writeFileSync(file,JSON.stringify(revised));
    const receipt=review();
    assert.notEqual(receipt.delivery?.eligible,true,String(change));
    assert.equal(receipt.roundTrip.eligible,true);
  }
  writeFileSync(file,JSON.stringify(record));
  assert.equal(review().delivery.eligible,true);
  for(const change of [
    a=>delete a.stability,
    a=>a.stability.status='stopped',
    a=>a.stability.completed=4,
    a=>a.stability.rounds[1].runId=ids[0],
    a=>a.stability.rounds[0].state='failed',
    a=>a.stability.rounds[1].verified=2,
    a=>a.stability.rounds[2].recovered=false,
    a=>a.stability.rounds[3].round=5,
    a=>a.fullRegression=false,
    a=>a.roundTrip.eligible=false,
  ]){
    const partial=structuredClone(facts);
    change(partial);
    assert.notEqual(review(partial).delivery?.eligible,true,String(change));
  }
  db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify({...params[1],receiptKey:foreign}),ids[1]);
  const receipt=review();
  assert.equal(receipt.delivery.eligible,false);
  assert.deepEqual(receipt.delivery.reasons,['batch']);
  assert.equal(receipt.roundTrip.hostReview,'verified');
  assert.equal(receipt.stability.hostReview,'incomplete');
});
