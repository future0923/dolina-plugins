// Grants live only in this runner. A durable marker can block writes, never
// authorize them. Emit it before the worker is allowed to mutate anything.
import {beginTripCleanup,tripJournal,pendingTrip,closeTrip} from './unattended.mjs';
import {createServer} from 'node:net';
import {dirname,join} from 'node:path';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {advanceData} from './resource-lock.mjs';
import {checkPendingApi} from './api-operation.mjs';

const ttl=5*60_000;
const issued=new WeakSet();
const devices={ios:'TESTLAB_IOS_UDID',android:'TESTLAB_ANDROID_SERIAL'};
const digest=value=>createHash('sha256').update(value).digest('hex');

function targetIdentity(environment,platform,app,dataTag) {
  return digest(JSON.stringify(dataTag?[environment,platform,app,dataTag]:[environment,platform,app]));
}

const tag=value=>typeof value==='string'&&/^[a-f0-9]{16}$/.test(value);
function mapping(value,keys) {
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key)&&tag(value[key]));
}

export function validateWriteScope(scope,projects) {
  const recovery=scope?.recoverRunId!==undefined;
  const original=recovery?scope.recoverRunId:scope?.verifyRunId;
  const selected=scope?.projects;
  if(!Array.isArray(selected)||!selected.length||selected.length>2||
     new Set(selected).size!==selected.length||
     selected.some(p=>!Object.hasOwn(devices,p)||!projects.includes(p))||
     Object.keys(scope).some(key=>!['projects','accountTag','accountTags','dataTags','verifyRunId','recoverRunId'].includes(key))||
     (recovery&&scope.verifyRunId!==undefined)||
     (scope.accountTags===undefined?!tag(scope.accountTag):scope.accountTag!==undefined||!mapping(scope.accountTags,selected))||
     (scope.dataTags!==undefined&&!mapping(scope.dataTags,selected))||
     (original!==undefined&&(selected.length!==1||(recovery&&projects.length!==1)||typeof original!=='string'||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(original))))
    throw Error('WRITE_SCOPE_INVALID · 请按已选平台提供 accountTags、一个共用 accountTag 或单平台只读身份预检返回的 identityRunId，数据摘要须覆盖所选平台。没有可用的账号标识时，先按随包技能 data.md 的「只读身份预检」调试一次');
  const accountTags=Object.freeze(Object.fromEntries(selected.map(p=>[p,scope.accountTag??scope.accountTags[p]])));
  const dataTags=Object.freeze({...scope.dataTags});
  const grant=Object.freeze({accountTags,dataTags,projects:Object.freeze([...selected]),
    original,mode:recovery?'recover':original?'verify':'write',expiresAt:Date.now()+ttl});
  issued.add(grant);
  return grant;
}

// The desktop dialog can authorize the account currently on each selected
// device. Identity is supplied later by the kit, before reading the baseline.
// No parallelism is inferred from accounts whose identities are unknown.
export function currentAccountGrant(projects) {
  if(!projects.length||new Set(projects).size!==projects.length||projects.some(p=>!Object.hasOwn(devices,p)))
    throw Error('WRITE_SCOPE_INVALID · 请选择移动平台');
  const grant=Object.freeze({currentAccount:true,mode:'write',expiresAt:Date.now()+ttl,
    projects:Object.freeze([...projects]),accountTags:Object.freeze({}),dataTags:Object.freeze({})});
  issued.add(grant);
  return grant;
}

export function independentWrites(grant) {
  return grant?.projects.length===2 && grant.accountTags.ios!==grant.accountTags.android &&
    (!grant.dataTags.ios||grant.dataTags.ios!==grant.dataTags.android);
}

// Consume the parent once. A runner can access only its own target, and
// splitting cannot extend the original deadline or mint another permission.
export function splitWriteScope(grant) {
  const scopes=new Map();
  if(!grant)return scopes;
  if(!issued.delete(grant)||grant.mode!=='write'||grant.projects.length>1&&!independentWrites(grant))
    throw Error('WRITE_SCOPE_INVALID · 请核实独立的设备、账号和数据');
  for(const p of grant.projects) {
    const scope=Object.freeze({...grant,projects:Object.freeze([p]),requireStarted:true,
      accountTags:Object.freeze({[p]:grant.accountTags[p]}),
      dataTags:Object.freeze(grant.dataTags[p]?{[p]:grant.dataTags[p]}:{})});
    issued.add(scope);
    scopes.set(p,scope);
  }
  return scopes;
}

// A single account may be shared across devices, work copies and projects.
// Keep an exclusive SQLite lock across commits, just like device maintenance.
// A process crash releases the lock but leaves an unverified marker in place.
function reserve(root,accountTag,{original,identity,allowEmpty=false,tickets,operationId,connection,schema='main'}={}) {
  const dir=join(root,'test-data-locks');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=join(dir,digest(accountTag)+'.sqlite');
  const db=connection??new DatabaseSync(file);
  try {
    // Only internally assigned schema names enter SQL. Attach under the same
    // connection so SQLite can commit the two existing lock files together.
    if(connection)db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(file);
    else db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA fullfsync=ON');
    // Multi-file commits need an on-disk main database and durable rollback
    // journals on every participant. WAL cannot ensure atomicity across files.
    db.exec(`PRAGMA ${schema}.synchronous=EXTRA`);
    if(db.prepare(`PRAGMA ${schema}.journal_mode=DELETE`).get()?.journal_mode!=='delete'||
        db.prepare(`PRAGMA ${schema}.locking_mode=EXCLUSIVE`).get()?.locking_mode!=='exclusive'||
        db.prepare(`PRAGMA ${schema}.synchronous`).get()?.synchronous!==3)
      throw Error('WRITE_STORAGE_UNSAFE · 账号与共享数据需要支持独占锁和回滚日志的本地存储');
    db.exec(`BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS ${schema}.pending(run TEXT, target TEXT); COMMIT`);
    const pending=db.prepare(`SELECT run,target FROM ${schema}.pending`).get();
    if(original){
      if(!(allowEmpty&&!pending)&&(pending?.run!==original||pending.target!==identity))
        throw Error('WRITE_RECOVERY_MISMATCH · 请核对原运行、账号、平台、环境和应用。若可能已恢复，先用原运行的 run_report.recoveryProof 查历史回执，不重复清理');
    }else if(pending)throw Error(`WRITE_RECOVERY_REQUIRED · 原运行 ${pending.run} 尚未恢复。已授权清理时用 writeScope.recoverRunId 和 lab.recoverTestData 清理并复核；只核验用 verifyRunId。`);
    const path=join(dir,digest(accountTag)+'.runner.sqlite');
    if(tickets||existsSync(path)){
      const ticket=advanceData(path);
      tickets?.push(ticket);
    }
    checkPendingApi(root,accountTag,operationId);
    return db;
  }catch(error){
    if(!connection)db.close();
    if(error.errcode===5)throw Error('WRITE_ACCOUNT_BUSY · 测试账号已有任务占用');
    throw error;
  }
}

// At begin, persist both claims before acknowledging the worker. After a
// verified read-back, seal the proof and retire both claims in one commit.
// Process death at either boundary is resolved by SQLite's super-journal.
function transaction(db,work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch(error) {
    if(db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }
}

const baselineLimit=262144;

// A truncated journal can still be a valid prefix (e.g. an add without the
// subsequent remove). Bind each committed snapshot to its outstanding claim.
function journalDigest({db,schema},run) {
  const row=db.prepare(`SELECT salt,body FROM ${schema}.trip_pending WHERE run=?`).get(run);
  if(!row)throw Error('WRITE_RECOVERY_BASELINE · 原运行的操作记录缺失，保留待核实记录');
  return digest(row.salt+row.body);
}

function bindJournal(state,run) {
  const {db,schema}=state;
  if(db.prepare(`UPDATE ${schema}.recovery_context SET journal=? WHERE run=? AND journal IS NOT NULL`)
    .run(journalDigest(state,run),run).changes!==1)throw Error('ROUNDTRIP_STORAGE');
}

function markPending({db,schema},resource,runId,target,trip,baseline,device) {
  let context;
  transaction(db,()=>{
    trip?.begin();
    for(const table of resource?[schema,resource.schema]:[schema]){
      const result=db.prepare(`INSERT INTO ${table}.pending VALUES (?,?)`).run(runId,target);
      if(result.changes!==1)throw Error('WRITE_RECOVERY_UNCONFIRMED');
    }
    if(baseline!==undefined){
      db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.recovery_baseline(
        run TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run,target))`);
      if(db.prepare(`INSERT INTO ${schema}.recovery_baseline VALUES (?,?,?)`)
        .run(runId,target,baseline).changes!==1)throw Error('WRITE_RECOVERY_UNCONFIRMED');
    }
    // Distinguish legacy scopes with no stored baseline from missing evidence.
    // Store only the local binding and which material must survive a restart.
    db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.recovery_context(
      run TEXT PRIMARY KEY, device TEXT NOT NULL, journal TEXT, baseline TEXT, cleanup INTEGER NOT NULL)`);
    if(db.prepare(`INSERT INTO ${schema}.recovery_context VALUES (?,?,?,?,0)`)
      .run(runId,digest(device),trip?journalDigest({db,schema},runId):null,baseline===undefined?null:digest(baseline)).changes!==1)
      throw Error('WRITE_RECOVERY_UNCONFIRMED');
    context=recoveryContext({db,schema},runId,target,device);
  });
  return context;
}

function recoveryContext({db,schema},run,target,device) {
  if(!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='recovery_context'`).get())return;
  const context=db.prepare(`SELECT * FROM ${schema}.recovery_context WHERE run=?`).get(run);
  // An old outstanding claim cannot share this account with a newer begin.
  if(!context)throw Error('WRITE_RECOVERY_BASELINE · 原运行的恢复记录不完整，保留待核实记录');
  if(context.device!==digest(device))throw Error('WRITE_RECOVERY_MISMATCH · 请使用原运行的设备');
  if(context.baseline!==null){
    const row=db.prepare(`SELECT body FROM ${schema}.recovery_baseline WHERE run=? AND target=?`).get(run,target);
    if(typeof row?.body!=='string'||digest(row.body)!==context.baseline)
      throw Error('WRITE_RECOVERY_BASELINE · 原运行基线缺失或不一致，保留待核实记录');
  }
  if(context.journal!==null&&journalDigest({db,schema},run)!==context.journal)
    throw Error('WRITE_RECOVERY_BASELINE · 原运行的操作记录不完整，保留待核实记录');
  return context;
}

function beginCleanup(state,run,context) {
  const {db,schema}=state;
  transaction(db,()=>{
    if(context?.baseline!=null&&!context.journal){
      // A codec-backed restore may already have reached the remote system
      // when its worker disappears. Only verification can finish it now.
      if(db.prepare(`UPDATE ${schema}.recovery_context SET cleanup=1 WHERE run=? AND cleanup=0`)
        .run(run).changes!==1)throw Error('ROUNDTRIP_REPLAY');
    }
    beginTripCleanup(state,run);
    if(context?.journal)bindJournal(state,run);
  });
}

function sealRecovery({db,schema},resource,original,target,verification) {
  transaction(db,()=>{
    db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.recovery_proof(
      run TEXT NOT NULL, target TEXT NOT NULL, verification TEXT NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY(run,target))`);
    if(db.prepare(`DELETE FROM ${schema}.pending WHERE run=? AND target=?`).run(original,target).changes!==1)
      throw Error('WRITE_RECOVERY_MISMATCH');
    const saved=db.prepare(`INSERT OR REPLACE INTO ${schema}.recovery_proof VALUES (?,?,?,?)`)
      .run(original,target,verification,new Date().toISOString());
    closeTrip(db,schema,original);
    if(saved.changes!==1)throw Error('WRITE_RECOVERY_UNCONFIRMED');
    if(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='recovery_baseline'`).get())
      db.prepare(`DELETE FROM ${schema}.recovery_baseline WHERE run=? AND target=?`).run(original,target);
    if(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='recovery_context'`).get())
      db.prepare(`DELETE FROM ${schema}.recovery_context WHERE run=?`).run(original);
    // A local, bounded history. Missing receipts never count as verified.
    db.exec(`DELETE FROM ${schema}.recovery_proof WHERE rowid IN
      (SELECT rowid FROM ${schema}.recovery_proof ORDER BY rowid DESC LIMIT -1 OFFSET 256)`);
    if(resource) {
      // An interrupted legacy begin could leave only the account marker.
      const table=resource.schema+'.pending';
      const count=db.prepare(`DELETE FROM ${table} WHERE run=? AND target=?`).run(original,target).changes;
      if(count>1||db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())throw Error('WRITE_RECOVERY_MISMATCH');
    }
  });
}

// Read the original guard's decision, never a count of empty locks. Both
// ends of a later verification must still belong to the caller's scope.
export function readRecoveryProof(service,runId,query,source) {
  if(!query||typeof query!=='object'||Array.isArray(query)||typeof query.platform!=='string'||!Object.hasOwn(devices,query.platform)||
     !tag(query.accountTag)||(query.dataTag!==undefined&&!tag(query.dataTag))||
     Object.keys(query).some(k=>!['platform','accountTag','dataTag'].includes(k)))
    throw Error('WRITE_SCOPE_INVALID · 请提供原平台、账号摘要和原有的数据摘要');
  if(typeof source!=='string'||!source||typeof runId!=='string')throw Error('RUN_NOT_FOUND');
  const {platform,accountTag,dataTag}=query;
  const statement=service.db.prepare(`SELECT r.params FROM runs r JOIN run_origins o ON r.id=o.run
    WHERE r.id=? AND o.conversation=? AND NOT EXISTS
      (SELECT 1 FROM runtime_options WHERE name='archived:'||r.id AND value=1)`);
  const binding=id=>{
    const row=statement.get(id,source);
    if(!row)return;
    const params=JSON.parse(row.params),app=params.appIds?.[platform]??params.appId;
    if(params.team?.scope!==service.team?.scope||!params.writeBinding||!params.projects?.includes(platform)||
       !app||!params.environment||!params[platform+'Device'])return;
    return {identity:targetIdentity(params.environment,platform,app,dataTag),device:params[platform+'Device']};
  };
  const original=binding(runId);
  if(!original)throw Error('RUN_NOT_FOUND');
  const unknown={state:'unknown'};
  let db;
  try {
    // reserve() would create files and advance worker tickets, even for a probe.
    const file=join(dirname(service.dir),'test-data-locks',digest(accountTag)+'.sqlite');
    db=new DatabaseSync(file,{readOnly:true});
    db.exec('BEGIN');
    const pending=db.prepare('SELECT run,target FROM pending').get();
    if(pending?.run===runId&&pending.target===original.identity)return {state:'pending'};
    const proof=db.prepare('SELECT rowid,verification,at FROM recovery_proof WHERE run=? AND target=?')
      .get(runId,original.identity);
    if(!proof||!Number.isFinite(Date.parse(proof.at)))return unknown;
    const verified=binding(proof.verification);
    if(verified?.identity!==original.identity||verified.device!==original.device)return unknown;
    // Never disclose another project's or conversation's later activity.
    const later=db.prepare('SELECT run FROM recovery_proof WHERE rowid>? AND target=? UNION ALL SELECT run FROM pending WHERE target=?')
      .iterate(proof.rowid,original.identity,original.identity);
    let newerActivity=false;
    for(const {run} of later)if(binding(run)?.identity===original.identity){newerActivity=true;break;}
    return {state:'verified',verifiedAt:proof.at,verificationRunId:proof.verification,newerActivity};
  } catch {
    // Busy, old, pruned or unreadable history cannot justify repeating a write.
    return unknown;
  } finally {db?.close();}
}

// API operations can share the same resource directory as mobile claims.
// This lease is exclusion only. It never grants a mobile write.
export function reserveApi(root,profile,{runner=false,operationId}={}) {
  const locks=[];
  const tickets=runner?[]:undefined;
  const release=()=>{
    if(!locks.length)return;
    // A CLI close is not a worker drain. Revoke before dropping the parent
    // locks. If a worker still holds a ticket, the next reserve checks again.
    let drained=true;
    for(const {path} of tickets??[]){
      try{advanceData(path);}catch{drained=false;}
    }
    locks.splice(0).forEach(db=>db.close());
    return drained;
  };
  release.tickets=tickets;
  try {
    for(const [prefix,value] of [['',profile.accountTag],['data:',profile.dataTag]]) {
      if(value===undefined)continue;
      if(!tag(value))throw Error('WRITE_SCOPE_INVALID · 请核实接口账号和数据摘要');
      locks.push(reserve(root,prefix+value,{tickets,operationId}));
    }
    return release;
  } catch(error) { release(); throw error; }
}

// Probe availability without granting a write. Reservation is checked again
// under the device lease, so a race cannot assign another account silently.
export function assignAccounts(root,scope,pool,occupied=[]) {
  if(!Array.isArray(scope.projects)||!scope.projects.length||scope.projects.length>2||
     scope.projects.some(p=>!Object.hasOwn(devices,p))||
     Object.keys(scope).some(k=>!['projects','accountPool'].includes(k)))
    throw Error('WRITE_SCOPE_INVALID · 账号池仅用于新写入，恢复请指定原账号');
  const available=pool.filter(item=>{
    if(!tag(item.accountTag)||(item.dataTag!==undefined&&!tag(item.dataTag)))
      throw Error('WRITE_SCOPE_INVALID · 账号或数据摘要无效');
    if(occupied.some(g=>Object.values(g.accountTags).includes(item.accountTag)||
      item.dataTag&&Object.values(g.dataTags).includes(item.dataTag)))return false;
    try {
      reserve(root,item.accountTag).close();
      if(item.dataTag)reserve(root,'data:'+item.dataTag).close();
      return true;
    } catch(error) {
      if(/^WRITE_(ACCOUNT_BUSY|RECOVERY_REQUIRED)/.test(error.message))return false;
      throw error;
    }
  });
  const [first,second]=scope.projects;
  const candidates=p=>available.filter(item=>!item.platform||item.platform===p);
  const pairs=candidates(first).flatMap(a=>second?candidates(second)
    .filter(b=>!!a.dataTag===!!b.dataTag).map(b=>[a,b]):[[a]]);
  const chosen=pairs.find(([a,b])=>!b||a.accountTag!==b.accountTag&&(!a.dataTag||a.dataTag!==b.dataTag))??
    pairs.find(([a,b])=>a.accountTag!==b.accountTag)??pairs[0];
  if(!chosen)throw Error('WRITE_ACCOUNT_BUSY · 当前没有匹配的空闲测试账号，请检查占用和未完成的恢复');
  const map=key=>Object.fromEntries(scope.projects.map((p,i)=>[p,chosen[i][key]]));
  return {aliases:map('name'),scope:{projects:scope.projects,accountTags:map('accountTag'),
    ...(chosen.some(a=>a.dataTag)&&{dataTags:map('dataTag')})}};
}

// sockaddr_un includes a terminating NUL. Measure UTF-8 bytes, not JS
// characters. Keep all other runner files under the caller's TMPDIR.
const socketDirs=new Set();
function discardSocketDir(dir) {
  if(!socketDirs.has(dir))return;
  rmSync(dir,{recursive:true,force:true});
  socketDirs.delete(dir);
}
process.once('exit',()=>{
  for(const dir of socketDirs)try{discardSocketDir(dir);}catch{}
});

export async function createWriteGuard({runId,environment,targets,registeredDevices={},dir,storageRoot,writeScope,tripOptions,sequence,excluded=new Set()}) {
  const {accountTags,dataTags,projects,expiresAt,original,mode}=writeScope;
  if(!runId||!environment||!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+ttl||expiresAt<=Date.now())
    throw Error('WRITE_SCOPE_EXPIRED · 本次授权已过期');
  if(!issued.delete(writeScope))throw Error('WRITE_SCOPE_REPLAY · 本次授权不存在或已使用');
  const selected=projects.filter(p=>!excluded.has(p));
  const assigned=new Map(selected.map(platform=>{
    const serial=targets[devices[platform]];
    const app=targets['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
    if(!serial||!app)throw Error('WRITE_DEVICE_MISSING · 请先选定测试设备和应用');
    // An emulator can reconnect on a different port. The live socket must
    // still match its current serial, recovery is bound to the registered ID.
    return [platform,{serial,device:registeredDevices[platform]||serial,app,
      identity:targetIdentity(environment,platform,app,dataTags[platform])}];
  }));
  const clients=new Set();
  let path=process.platform==='win32'?'\\\\.\\pipe\\testlab-write-'+randomUUID():join(dir,'write.sock');
  let socketDir;
  // Each account has its own durable recovery marker. Platforms sharing
  // an account or a declared data set cannot enter the mutation together.
  const accounts=new Map(), resources=new Map();
  const release=()=>{
    // An attached data file and any second account sharing it have the
    // same connection. Independent pairs retain independent reservations.
    for(const db of new Set([...accounts.values()].map(state=>state.db)))db?.close();
  };
  try {
    for(const [platform,target] of assigned) {
      if(writeScope.currentAccount)continue;
      const key=accountTags[platform], data=dataTags[platform];
      if(!accounts.has(key)) {
        try {
          const connection=resources.get(data)?.db;
          const schema=connection?'peer':'main';
          const db=reserve(storageRoot,key,{original,identity:target.identity,connection,schema});
          accounts.set(key,{db,schema,pendingRun:original});
        } catch(error) {
          if(!independentWrites(writeScope)||!/^WRITE_(ACCOUNT_BUSY|RECOVERY_REQUIRED)/.test(error.message))throw error;
          accounts.set(key,{failed:true,error:error.message});
        }
      }
      target.account=accounts.get(key);
      if(original)target.context=recoveryContext(target.account,original,target.identity,target.device);
      if(data&&!target.account.failed) {
        if(!resources.has(data)) {
          try {
            const schema='dataset'+resources.size;
            const db=reserve(storageRoot,'data:'+data,{original,identity:target.identity,allowEmpty:true,
              connection:target.account.db,schema});
            resources.set(data,{db,schema});
          } catch(error) {
            if(!independentWrites(writeScope)||!/^WRITE_(ACCOUNT_BUSY|RECOVERY_REQUIRED)/.test(error.message))throw error;
            resources.set(data,{failed:true,error:error.message});
          }
        }
        target.resource=resources.get(data);
        if(target.resource.error)target.account.error=target.resource.error;
      }
    }
    if(sequence){
      if(!tripOptions?.strict||!tripOptions.batch||mode!=='write'||selected.length!==1||
        selected[0]!=='android'||sequence.selected.tag!==accountTags.android)throw Error('ROUNDTRIP_SCOPE');
      // A pending change on the return account must veto logout. Hold the
      // return identity until its live recheck, even during a slow sign-in.
      const home=sequence.home.tag;
      if(!accounts.has(home))accounts.set(home,{db:reserve(storageRoot,home),schema:'main'});
    }
  } catch(error) { release(); throw error; }
  const states=[...accounts.values()];
  const loginTarget=sequence&&assigned.get('android');
  let loginPhase='initial';
  // A successful sign-in does not grant future writes. The local grant may
  // be revoked while a worker is inspecting a baseline or another group.
  const currentLogin=()=>{
    if(!existsSync(targets.TESTLAB_ACTION_PERMIT))return;
    try{return sequence.current();}catch{return;}
  };
  const loginDenied=()=>sequence&&(loginPhase!=='selected'||!currentLogin());
  let closing;
  const server=createServer(socket=>{
    clients.add(socket);
    let line='',target,state,started=false,trip,account;
    socket.setEncoding('utf8');
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{
      clients.delete(socket);
      if(state?.owner===socket){
        if(trip)state.trip=trip.result(false);
        state.owner=undefined;
        state.failed=true;
        if(target.resource)target.resource.failed=true;
      }
    });
    socket.on('data',chunk=>{
      line+=chunk;
      // JSON may encode a single code unit as six characters (e.g. \u0000).
      if(line.length>(state?.owner===socket?baselineLimit*6+2048:2048)||closing)return socket.destroy();
      if(!line.endsWith('\n'))return;
      let msg;
      try{msg=JSON.parse(line);}catch{return socket.destroy();}
      line='';
      if(state?.owner===socket){
        if(msg?.op==='trip'){
          // Never return original identifiers, nor a journal from another
          // account or a different recovery claim.
          try {
            if(msg.event==='pending'&&original&&!started){
              socket.write(JSON.stringify(pendingTrip(state,original)??null)+'\n');
            }else if(!original&&msg.event==='open'&&!trip&&!started){
              trip=tripJournal(state,runId,account,tripOptions);
              // Keep partial events even if server.close wins the race with
              // the socket close notification after an interrupted worker.
              state.trip=trip.result(false);
              socket.write(JSON.stringify(trip.context)+'\n');
            }else if(trip&&typeof msg.event==='object'){
              if(msg.event?.kind==='intent'&&msg.event.phase==='business'&&loginDenied())
                throw Error('ROUNDTRIP_LOGIN');
              if(started)transaction(state.db,()=>{
                trip.record(msg.event,true);
                bindJournal(state,runId);
              });
              else trip.record(msg.event,false);
              socket.write('recorded\n');
            }else throw Error('ROUNDTRIP_SCOPE');
          }catch(error){
            socket.end((/^ROUNDTRIP_[A-Z]+$/.test(error.message)?error.message:'ROUNDTRIP_STORAGE')+'\n');
          }
          return;
        }
        if(msg?.op==='baseline'&&!started){
          if(!original)return socket.end('ROUNDTRIP_SCOPE\n');
          try{
            const table=state.db.prepare(`SELECT 1 FROM ${state.schema}.sqlite_master
              WHERE name='recovery_baseline'`).get();
            const row=table&&state.db.prepare(`SELECT body FROM ${state.schema}.recovery_baseline
              WHERE run=? AND target=?`).get(original,target.identity);
            socket.write(JSON.stringify(row?.body??null)+'\n');
          }catch{return socket.end('ROUNDTRIP_STORAGE\n');}
          return;
        }
        if(msg?.op==='cleanup'&&started&&!original&&!trip&&target.context?.baseline!=null){
          try{beginCleanup(state,runId,target.context);}
          catch(error){return socket.end(error.message==='ROUNDTRIP_REPLAY'?'ROUNDTRIP_REPLAY\n':'ROUNDTRIP_STORAGE\n');}
          socket.write('recorded\n');
          return;
        }
        // Reading a baseline can outlast the grant. Check at the mutation
        // boundary, while always allowing a started transaction to restore.
        if(!started&&msg?.op==='begin'&&Date.now()>=expiresAt){
          socket.end('expired\n');
          return;
        }
        if(!started&&msg?.op==='begin'&&Date.now()<expiresAt){
          if(loginDenied())return socket.end('ROUNDTRIP_LOGIN\n');
          if(msg.baseline!==undefined&&(original||typeof msg.baseline!=='string'||
              msg.baseline.length>baselineLimit||msg.baseline.includes('\0')||!msg.baseline.isWellFormed()))
            return socket.end('ROUNDTRIP_BASELINE\n');
          if(original&&mode==='recover'&&msg.readOnly!==true){
            try{beginCleanup(state,original,target.context);}
            catch(error){return socket.end(error.message==='ROUNDTRIP_REPLAY'?'ROUNDTRIP_REPLAY\n':'ROUNDTRIP_STORAGE\n');}
          }
          if(!original){
            try{
              if(tripOptions?.strict&&!trip)throw Error('ROUNDTRIP_REQUIRED');
              target.context=markPending(state,target.resource,runId,target.identity,trip,msg.baseline,target.device);
              state.pendingRun=runId;
            }
            catch(error){
              if(/^ROUNDTRIP_[A-Z]+$/.test(error.message))return socket.end(error.message+'\n');
              return socket.destroy();
            }
          }
          started=true;
          socket.write('begin\n');
          return;
        }
        state.failed=!started||msg?.outcome!=='verified';
        if(!state.failed){
          try{
            sealRecovery(state,target.resource,original??runId,target.identity,runId);
            state.pendingRun=undefined;
          }catch{state.failed=true;return socket.destroy();}
        }
        if(trip)state.trip=trip.result(!state.failed);
        state.owner=undefined;
        if(target.resource) {
          target.resource.owner=undefined;
          target.resource.failed=state.failed;
        }
        socket.end('closed\n');
        return;
      }
      const login=sequence&&['login','returnLogin','loginVerified'].includes(msg?.op);
      const device=login?loginTarget:assigned.get(msg?.platform);
      const respond=reason=>socket.end(reason+'\n');
      if(Date.now()>=expiresAt&&!(login&&loginPhase!=='initial'))return respond('expired');
      if(!device||msg.runId!==runId||msg.environment!==environment||msg.retry!==0||
        msg.mode!==mode||msg.serial!==device.serial||device.app!==msg.app)return respond('target');
      if(login){
        if(msg.platform!=='android'||device.account.owner||device.account.pendingRun)return respond('ROUNDTRIP_LOGIN');
        const current=currentLogin();
        if(!current)return respond('ROUNDTRIP_LOGIN');
        const {home,selected}=current;
        if(msg.op==='login'&&loginPhase==='initial'){
          loginPhase='selected';
          return respond(JSON.stringify({from:home.tag,to:selected.tag,login:selected.login}));
        }
        if(msg.op==='returnLogin'&&loginPhase==='selected'){
          loginPhase='returning';
          return respond(JSON.stringify({from:selected.tag,to:home.tag,login:home.login}));
        }
        if(msg.op==='loginVerified'&&loginPhase==='returning'&&msg.accountTag===home.tag){
          loginPhase='restored';
          return respond('verified');
        }
        return respond('ROUNDTRIP_LOGIN');
      }
      if(loginDenied())return respond('ROUNDTRIP_LOGIN');
      if(device.account?.failed||device.account?.owner||device.resource?.owner||device.resource?.failed)return respond('busy');
      // Never consume a grant or create a recovery marker on a probe.
      if(msg.op==='preflight')return respond('available');
      if(writeScope.currentAccount) {
        if(!tag(msg.accountTag))return respond('identity');
        if(!accounts.has(msg.accountTag)) {
          try {
            const account={db:reserve(storageRoot,msg.accountTag),schema:'main'};
            accounts.set(msg.accountTag,account);
            states.push(account);
          } catch(error) {
            device.account={failed:true,error:error.message};
            return respond('busy');
          }
        }
        device.account=accounts.get(msg.accountTag);
        if(device.account.failed||device.account.owner)return respond('busy');
      } else if(msg.accountTag!==accountTags[msg.platform])return respond('identity');
      account=msg.accountTag;
      target=device;
      assigned.delete(msg.platform);
      state=target.account;
      state.owner=socket;
      state.platform=msg.platform;
      if(target.resource)target.resource.owner=socket;
      socket.setTimeout(0);
      socket.write('authorized\n');
    });
  });
  const dispose=()=>{
    try{release();}finally{discardSocketDir(socketDir);}
  };
  try{
    if(process.platform!=='win32'&&Buffer.byteLength(path)>=104){
      // mkdtemp creates a unique private directory (0700) on macOS and Linux.
      socketDir=mkdtempSync('/tmp/testlab-write-');
      socketDirs.add(socketDir);
      path=join(socketDir,'write.sock');
    }
    server.listen(path);
    await once(server,'listening');
  }catch(error){dispose();throw error;}
  return {
    path,tripResult:()=>states.find(state=>state.trip)?.trip,pendingRun:()=>states.find(state=>state.pendingRun)?.pendingRun,
    loginRestored:()=>sequence?loginPhase==='restored':undefined,
    unavailable:selected.filter(platform=>accounts.get(accountTags[platform])?.error),
    failures:()=>selected.flatMap(platform=>{
      const state=assigned.get(platform)?.account??states.find(s=>s.platform===platform);
      if(state?.error)return [{platform,error:state.error}];
      if(state?.platform===platform&&(state.failed||state.owner))return [{platform,pending:state.pendingRun}];
      if(assigned.has(platform)&&(original||projects.length>1||writeScope.requireStarted))
        return [{platform,pending:original}];
      return [];
    }),
    blocked:()=>states.some(state=>state.failed||!!state.owner)||!!original&&assigned.size>0,
    close(){
      return closing??=new Promise((resolve,reject)=>{
        server.close(()=>{
          try{dispose();resolve();}catch(error){reject(error);}
        });
        for(const connection of clients)connection.destroy();
      });
    }
  };
}
