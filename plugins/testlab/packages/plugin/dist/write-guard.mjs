// Grants live only in this runner. A durable marker can block writes, never
// authorize them. Emit it before the worker is allowed to mutate anything.
import {beginTripCleanup,tripJournal,pendingTrip,closeTrip} from './unattended.mjs';
import {createServer} from 'node:net';
import {dirname,join} from 'node:path';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync} from 'node:fs';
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
  const keep=scope?.disposition==='keep-current';
  if(scope?.disposition!==undefined&&(!keep||recovery||scope.dataTags!==undefined||
     !Array.isArray(selected)||selected.length!==projects.length))
    throw Error('WRITE_SCOPE_INVALID · 保留现状仅用于本次普通移动写入或只读核验，不能用于清理或共享数据');
  if(!Array.isArray(selected)||!selected.length||selected.length>2||
     new Set(selected).size!==selected.length||
     selected.some(p=>!Object.hasOwn(devices,p)||!projects.includes(p))||
     Object.keys(scope).some(key=>!['projects','accountTag','accountTags','dataTags','verifyRunId','recoverRunId','disposition'].includes(key))||
     (recovery&&scope.verifyRunId!==undefined)||
     (scope.accountTags===undefined?!tag(scope.accountTag):scope.accountTag!==undefined||!mapping(scope.accountTags,selected))||
     (scope.dataTags!==undefined&&!mapping(scope.dataTags,selected))||
     (original!==undefined&&(selected.length!==1||(recovery&&projects.length!==1)||typeof original!=='string'||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(original))))
    throw Error('WRITE_SCOPE_INVALID · 请按已选平台提供 accountTags、一个共用 accountTag 或单平台只读身份预检返回的 identityRunId，数据摘要须覆盖所选平台。没有可用的账号标识时，先按随包技能 data.md 的「只读身份预检」调试一次');
  const accountTags=Object.freeze(Object.fromEntries(selected.map(p=>[p,scope.accountTag??scope.accountTags[p]])));
  const dataTags=Object.freeze({...scope.dataTags});
  if(keep&&new Set(Object.values(accountTags)).size!==selected.length)
    throw Error('WRITE_SCOPE_INVALID · 保留现状需要每端独立身份');
  const grant=Object.freeze({accountTags,dataTags,projects:Object.freeze([...selected]),
    ...(keep&&{disposition:'keep-current',requireStarted:true}),
    original,mode:recovery?'recover':original?'verify':'write',expiresAt:Date.now()+ttl});
  issued.add(grant);
  return grant;
}

// The desktop dialog can authorize the account currently on each selected
// device. Identity is supplied later by the kit, before reading the baseline.
// No parallelism is inferred from accounts whose identities are unknown.
export function currentAccountGrant(projects,localCase) {
  if(!projects.length||new Set(projects).size!==projects.length||projects.some(p=>!Object.hasOwn(devices,p)))
    throw Error('WRITE_SCOPE_INVALID · 请选择移动平台');
  const grant=Object.freeze({currentAccount:true,mode:'write',expiresAt:Date.now()+ttl,
    ...(projects.length===1&&localCase&&{localCase:Object.freeze({...localCase})}),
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

// A fresh desktop run may protect today's state without settling an earlier
// incident. Match inside the actual account's exclusive lock, never by a
// remembered device selection. catalogKey binds both suite digest and case.
function sameLocalCase(localCase,runId,platform,environment,device,store,pending) {
  if(!localCase||pending.target!==device.identity||pending.run===runId||
     !/^[a-f0-9]{64}$/.test(localCase.catalogKey))return false;
  const {db,catalogKey}=localCase;
  const row=db.prepare(`SELECT params FROM runs WHERE id=? AND ended IS NOT NULL
    AND state IN ('failed','error','cancelled','interrupted')
    AND NOT EXISTS (SELECT 1 FROM runtime_options WHERE name='archived:'||runs.id AND value=1)
    AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.ended IS NULL AND json_extract(r.params,'$.writeOriginal')=?)`)
    .get(pending.run,pending.run);
  if(!row)return false;
  const p=JSON.parse(row.params);
  if(!p.writeBinding||p.catalogKey!==catalogKey||p.team||p.writeOriginal||p.previous||p.repair||
     p.source||p.catalogSpecial||p.unattended||p.stability||p.accountContract||p.disposition||
     (p.purpose??'regression')!=='regression'||p.repeat!==1||p.retries!==0||
     !Array.isArray(p.projects)||p.projects.length!==1||p.projects[0]!==platform||
     p.environment!==environment||p[platform+'Device']!==device.device||
     (p.appIds?.[platform]??p.appId)!==device.app)return false;
  const ctx=recoveryContext(store,pending.run,pending.target,device.device);
  return !!ctx?.baseline&&ctx.cleanup===0&&ctx.journal===null&&!pendingTrip(store,pending.run);
}

// A single account may be shared across devices, work copies and projects.
// Keep an exclusive SQLite lock across commits, just like device maintenance.
// A process crash releases the lock but leaves an unverified marker in place.
function reserve(root,accountTag,{original,identity,allowEmpty=false,tickets,operationId,connection,schema='main',alongside}={}) {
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
    const claims=db.prepare(`SELECT run,target FROM ${schema}.pending ORDER BY rowid LIMIT 3`).all();
    const [pending]=claims;
    if(claims.length>2||claims.length===2&&(claims[1].target!==pending.target||claims[1].run===pending.run))
      throw Error('WRITE_RECOVERY_MISMATCH · 待核实记录不一致');
    if(original){
      if(!(allowEmpty&&!pending)&&(pending?.run!==original||pending.target!==identity))
        throw Error('WRITE_RECOVERY_MISMATCH · 请核对原运行、账号、平台、环境和应用。若可能已恢复，先用原运行的 run_report.recoveryProof 查历史回执，不重复清理');
    }else if(pending&&!(claims.length===1&&alongside?.(db,pending)))throw Error(`WRITE_RECOVERY_REQUIRED · 原运行 ${pending.run} 仍有数据待核实。回到原会话，不重放。已知原会话正在处理时继续独立工作，不重复询问用户。收到核实结果并确认释放后再继续冲突操作。用户明确允许保留现状时，普通本地单端写入用 writeScope.verifyRunId 配合 disposition=keep-current 和 lab.verifyTestData 只读核实，单账号无人值守往返用 run_keep_state 核对日志。仅核验原基线用 verifyRunId。仅获准还原时用 recoverRunId 和 lab.recoverTestData。`);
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

function markPending({db,schema,prior},resource,runId,target,trip,baseline,device) {
  let context;
  transaction(db,()=>{
    trip?.begin();
    for(const table of resource?[schema,resource.schema]:[schema]){
      // Leave the first incident and its evidence intact. A second failure
      // must be resolved first, even when a previous service opens this file.
      if(prior)db.exec(`CREATE TRIGGER IF NOT EXISTS pending_order BEFORE DELETE ON pending
        WHEN EXISTS(SELECT 1 FROM pending WHERE rowid<OLD.rowid)
        BEGIN SELECT RAISE(ABORT,'WRITE_RECOVERY_MISMATCH'); END;
        CREATE TRIGGER IF NOT EXISTS cleanup_order BEFORE UPDATE OF cleanup ON recovery_context
        WHEN EXISTS(SELECT 1 FROM pending p JOIN pending newer ON newer.rowid<p.rowid WHERE p.run=OLD.run)
        BEGIN SELECT RAISE(ABORT,'WRITE_RECOVERY_MISMATCH'); END`);
      const result=prior?db.prepare(`INSERT INTO pending(rowid,run,target)
        SELECT rowid-1,?,? FROM pending WHERE run=? AND target=?`).run(runId,target,prior,target)
        :db.prepare(`INSERT INTO ${table}.pending VALUES (?,?)`).run(runId,target);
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

function sealRecovery({db,schema},resource,original,target,verification,{keep=false}={}) {
  transaction(db,()=>{
    const table=keep?'trip_kept':'recovery_proof';
    db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.${table}(
      run TEXT NOT NULL, target TEXT NOT NULL, verification TEXT NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY(run,target))`);
    if(db.prepare(`DELETE FROM ${schema}.pending WHERE run=? AND target=?`).run(original,target).changes!==1)
      throw Error('WRITE_RECOVERY_MISMATCH');
    const saved=db.prepare(`INSERT OR REPLACE INTO ${schema}.${table} VALUES (?,?,?,?)`)
      .run(original,target,verification,new Date().toISOString());
    closeTrip(db,schema,original);
    if(saved.changes!==1)throw Error('WRITE_RECOVERY_UNCONFIRMED');
    if(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='recovery_baseline'`).get())
      db.prepare(`DELETE FROM ${schema}.recovery_baseline WHERE run=? AND target=?`).run(original,target);
    if(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='recovery_context'`).get())
      db.prepare(`DELETE FROM ${schema}.recovery_context WHERE run=?`).run(original);
    // A local, bounded history. Missing receipts never count as verified.
    db.exec(`DELETE FROM ${schema}.${table} WHERE rowid IN
      (SELECT rowid FROM ${schema}.${table} ORDER BY rowid DESC LIMIT -1 OFFSET 256)`);
    if(resource) {
      // An interrupted legacy begin could leave only the account marker.
      const table=resource.schema+'.pending';
      const count=db.prepare(`DELETE FROM ${table} WHERE run=? AND target=?`).run(original,target).changes;
      if(count>1||db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())throw Error('WRITE_RECOVERY_MISMATCH');
    }
  });
}

// A normal, explicitly closed claim without even a begin request is
// different from recovery. Never infer this from an empty pending table.
function recordUnstarted({db,schema},run,target){
  transaction(db,()=>{
    const table=schema+'.write_not_started';
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
      run TEXT PRIMARY KEY, target TEXT NOT NULL, device TEXT NOT NULL, at TEXT NOT NULL)`);
    db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?)`)
      .run(run,target.identity,digest(target.device),new Date().toISOString());
    db.exec(`DELETE FROM ${table} WHERE rowid IN
      (SELECT rowid FROM ${table} ORDER BY rowid DESC LIMIT -1 OFFSET 256)`);
  });
}

function keptReceipt(db,runId,target) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trip_kept'").get())return;
  const row=db.prepare('SELECT at FROM trip_kept WHERE run=? AND target=?').get(runId,target);
  if(row)return {state:'kept',runId,keptAt:row.at,restored:false};
}

// A user decision to retain the live collection is distinct from a verified
// restoration. Never dispatch a device action or mint another write grant.
// Only single-account journals with fully acknowledged pairs qualify.
export function keepTripState(service,{runId,decision},source) {
  if(!source||typeof source!=='string'||typeof runId!=='string'||decision!=='keep-current'||service.team?.scope)
    throw Error('WRITE_KEEP_SCOPE · 仅在原会话按用户明确要求保留现状');
  const row=service.db.prepare(`SELECT r.params,r.state,r.ended FROM runs r JOIN run_origins o ON r.id=o.run
    WHERE r.id=? AND o.conversation=? AND NOT EXISTS
      (SELECT 1 FROM runtime_options WHERE name='archived:'||r.id AND value=1)`).get(runId,source);
  if(!row?.ended||!['failed','error','cancelled','interrupted'].includes(row.state))throw Error('RUN_NOT_FOUND');
  const p=JSON.parse(row.params),platform=p.projects?.[0],app=p.appIds?.[platform]??p.appId;
  if(!p.writeBinding||p.unattended!==true||p.team||p.accountContract||p.stability||p.writeOriginal||
      !Array.isArray(p.projects)||p.projects.length!==1||!Object.hasOwn(devices,platform)||
      !app||!p.environment||!p[platform+'Device'])throw Error('WRITE_KEEP_SCOPE');
  if(service.db.prepare("SELECT 1 FROM runs WHERE ended IS NULL AND json_extract(params,'$.writeOriginal')=?").get(runId))
    throw Error('WRITE_ACCOUNT_BUSY');
  // The target digest excludes shared datasets. A different binding cannot match.
  const target=targetIdentity(p.environment,platform,app);
  const dir=join(dirname(service.dir),'test-data-locks');
  const match=[];
  // Preflight handles expire and raw account identities are not retained in
  // reports. Locate only this exact run and target before acquiring its lock.
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    if(!entry.isFile()||!/^([a-f0-9]{64})\.sqlite$/.test(entry.name))continue;
    const file=join(dir,entry.name);
    let db;
    try{
      db=new DatabaseSync(file,{readOnly:true});
      const kept=keptReceipt(db,runId,target);
      if(kept)return kept;
      if(db.prepare('SELECT 1 FROM pending WHERE run=? AND target=?').get(runId,target))match.push(file);
    }catch(error){if(error.errcode!==5)throw error;}
    finally{db?.close();}
  }
  if(match.length!==1)throw Error('WRITE_KEEP_SCOPE · 未找到唯一匹配的本地集合待办，检查是否有其他任务正在占用');
  const db=new DatabaseSync(match[0]);
  try{
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA fullfsync=ON; PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE; COMMIT');
    if(db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete'||
        db.prepare('PRAGMA locking_mode').get()?.locking_mode!=='exclusive'||
        db.prepare('PRAGMA synchronous').get()?.synchronous!==3)throw Error('WRITE_STORAGE_UNSAFE');
    const kept=keptReceipt(db,runId,target);
    if(kept)return kept;
    const pending=db.prepare('SELECT run,target FROM pending').all();
    if(pending.length!==1||pending[0].run!==runId||pending[0].target!==target)throw Error('WRITE_KEEP_SCOPE');
    const store={db,schema:'main'};
    const ctx=recoveryContext(store,runId,target,p[platform+'Device']);
    if(!ctx?.journal||ctx.baseline!==null||ctx.cleanup)throw Error('WRITE_KEEP_SCOPE');
    const {events}=pendingTrip(store,runId);
    const open=new Map();
    for(const [i,e] of events.entries()){
      if(e.kind!=='intent')continue;
      const receipt=events[i+1];
      if(receipt?.kind!=='receipt'||receipt.outcome!=='returned'||receipt.group!==e.group||
          receipt.action!==e.action||receipt.target!==e.target||receipt.phase!==e.phase)
        throw Error('WRITE_KEEP_UNCERTAIN · 仍有未确认操作，保留待办');
      if(e.action==='add')open.set(e.group,e.target);
      else if(e.action==='remove'&&open.get(e.group)===e.target)open.delete(e.group);
      else throw Error('WRITE_KEEP_UNCERTAIN');
    }
    if(open.size)throw Error('WRITE_KEEP_UNCERTAIN · 存在未完成的新增，先核实归属和结果');
    const ticket=match[0].replace(/\.sqlite$/,'.runner.sqlite');
    if(existsSync(ticket))advanceData(ticket);
    sealRecovery(store,undefined,runId,target,runId,{keep:true});
    return keptReceipt(db,runId,target);
  }finally{db.close();}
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
  const statement=service.db.prepare(`SELECT r.rowid seq,r.params FROM runs r JOIN run_origins o ON r.id=o.run
    WHERE r.id=? AND o.conversation=? AND NOT EXISTS
      (SELECT 1 FROM runtime_options WHERE name='archived:'||r.id AND value=1)`);
  const binding=id=>{
    const row=statement.get(id,source);
    if(!row)return;
    const params=JSON.parse(row.params),app=params.appIds?.[platform]??params.appId;
    if(params.team?.scope!==service.team?.scope||!params.writeBinding||!params.projects?.includes(platform)||
       !app||!params.environment||!params[platform+'Device'])return;
    return {identity:targetIdentity(params.environment,platform,app,dataTag),device:params[platform+'Device'],
      seq:row.seq,daily:!!params.dailySeries};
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
    const pending=db.prepare('SELECT run,target FROM pending ORDER BY rowid').get();
    if(db.prepare('SELECT 1 FROM pending WHERE run=? AND target=?').get(runId,original.identity)){
      // A recovery worker may request either kind of evidence. Its environment
      // does not tell the caller which one the original operation recorded.
      const proof={state:'pending'};
      try{
        const context=recoveryContext({db,schema:'main'},runId,original.identity,original.device);
        if(context&&(context.baseline||context.journal))
          proof.materials={baseline:!!context.baseline,journal:!!context.journal};
      }catch{ /* Missing, stale or damaged evidence never releases a claim. */ }
      return proof;
    }
    const kept=keptReceipt(db,runId,original.identity);
    if(kept)return kept;
    const exists=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if(original.daily&&exists('write_not_started')){
      const row=db.prepare('SELECT at FROM write_not_started WHERE run=? AND target=? AND device=?')
        .get(runId,original.identity,digest(original.device));
      if(row){
        if(pending||!Number.isFinite(Date.parse(row.at))||exists('recovery_proof')&&
           db.prepare('SELECT 1 FROM recovery_proof WHERE run=?').get(runId))return unknown;
        return {state:'not-started',at:row.at};
      }
    }
    const proof=db.prepare('SELECT rowid,verification,at FROM recovery_proof WHERE run=? AND target=?')
      .get(runId,original.identity);
    if(!proof||!Number.isFinite(Date.parse(proof.at)))return unknown;
    const verified=binding(proof.verification);
    if(verified?.identity!==original.identity||verified.device!==original.device)return unknown;
    // Never disclose another project's or conversation's later activity.
    const later=db.prepare('SELECT run,0 open FROM recovery_proof WHERE rowid>? AND target=? UNION ALL SELECT run,1 open FROM pending WHERE target=?')
      .iterate(proof.rowid,original.identity,original.identity);
    let newerActivity=false;
    for(const {run,open} of later){
      const entry=binding(run);
      if(entry?.identity===original.identity&&(!open||entry.seq>verified.seq)){newerActivity=true;break;}
    }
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

export async function createWriteGuard({runId,environment,targets,registeredDevices={},dir,storageRoot,writeScope,dailySeries=false,tripOptions,sequence,excluded=new Set()}) {
  const {accountTags,dataTags,projects,expiresAt,original,mode}=writeScope;
  if(!runId||!environment||!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+ttl||expiresAt<=Date.now())
    throw Error('WRITE_SCOPE_EXPIRED · 本次授权已过期');
  if(!issued.delete(writeScope))throw Error('WRITE_SCOPE_REPLAY · 本次授权不存在或已使用');
  const keep=writeScope.disposition==='keep-current';
  if(keep&&(tripOptions?.strict||tripOptions?.batch||sequence||mode==='recover'))
    throw Error('WRITE_SCOPE_INVALID · 保留现状不能用于专项往返、换号或恢复');
  const permitted=()=>!targets.TESTLAB_ACTION_PERMIT||existsSync(targets.TESTLAB_ACTION_PERMIT);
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
      if(original){
        target.context=recoveryContext(target.account,original,target.identity,target.device);
        if(keep&&(target.context?.journal||pendingTrip(target.account,original)))
          throw Error('WRITE_KEEP_SCOPE · 集合往返必须核对原操作回执');
      }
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
    let line='',target,state,started=false,beginRequested=false,trip,account;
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
        if(msg?.op==='begin')beginRequested=true;
        if(state.prior&&msg?.op==='trip')return socket.end('ROUNDTRIP_SCOPE\n');
        if(keep&&(msg?.op==='trip'||msg?.op==='cleanup'||!permitted()))
          return socket.end('disposition\n');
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
            }else if(trip&&msg.event==='canAdd'&&started){
              socket.write(JSON.stringify(trip.canAdd())+'\n');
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
            // A late add is rejected before any intent is recorded. The
            // owner still needs the connection for independent readback.
            if(error.message==='ROUNDTRIP_BUDGET')return socket.write('ROUNDTRIP_BUDGET\n');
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
          if(state.prior){
            // A codec may encode an empty collection as the empty string.
            if(msg.readOnly===true||typeof msg.baseline!=='string')return socket.end('ROUNDTRIP_BASELINE\n');
            if(!permitted()||!state.recheck())return socket.end('target\n');
          }
          if(keep&&((mode==='verify')!==(msg.readOnly===true)))return socket.end('disposition\n');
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
        // Keep and restore are distinct receipts. Neither can be upgraded from a
        // failed work callback or an inconclusive observation by changing a label.
        const retained=keep&&started&&msg?.outcome==='kept'&&msg.confirmed===true;
        const incompatible=msg?.outcome==='kept'&&!retained||keep&&msg?.outcome==='verified';
        state.failed=!started||(keep?!retained:msg?.outcome!=='verified');
        if(dailySeries===true&&projects.length===1&&mode==='write'&&!original&&!keep&&!sequence&&
           !tripOptions?.strict&&!trip&&!writeScope.currentAccount&&!beginRequested&&!started&&
           !state.pendingRun&&msg?.outcome==='unverified'&&Object.keys(msg).length===1){
          try{recordUnstarted(state,runId,target);}
          catch{return socket.destroy();}
        }
        if(!state.failed){
          try{
            sealRecovery(state,target.resource,original??runId,target.identity,runId,{keep:retained});
            if(retained)state.retained=true;
            state.pendingRun=undefined;
          }catch{state.failed=true;return socket.destroy();}
        }
        if(trip)state.trip=trip.result(!state.failed);
        state.owner=undefined;
        if(target.resource) {
          target.resource.owner=undefined;
          target.resource.failed=state.failed;
        }
        socket.end(incompatible?'disposition\n':retained?'closed-kept\n':'closed\n');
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
      // Negotiate before prepare AND before granting writes. A previous kit
      // would otherwise auto-restore a change the user explicitly wants to keep.
      if((msg.supportsKeepCurrent===true)!==keep||keep&&!permitted())return respond('disposition');
      if(msg.op==='preflight')return respond(keep?'available-keep-current':'available');
      if(writeScope.currentAccount) {
        if(!tag(msg.accountTag))return respond('identity');
        if(!accounts.has(msg.accountTag)) {
          try {
            const account={schema:'main'};
            account.db=reserve(storageRoot,msg.accountTag,{alongside:(db,pending)=>{
              if(!writeScope.localCase||!permitted()||sequence||tripOptions?.strict||tripOptions?.batch)return false;
              const recheck=()=>{
                try{
                  return sameLocalCase(writeScope.localCase,runId,msg.platform,environment,device,
                    {db,schema:'main'},pending);
                }catch{return false;}
              };
              if(!recheck())return false;
              account.prior=pending.run;
              account.recheck=recheck;
              return true;
            }});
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
      socket.write(keep?'authorized-keep-current\n':'authorized\n');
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
    retained:()=>states.filter(state=>state.retained).map(state=>state.platform),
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
