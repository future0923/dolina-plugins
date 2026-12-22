// Grants live only in this runner. A durable marker can block writes, never
// authorize them. Emit it before the worker is allowed to mutate anything.
import {createServer} from 'node:net';
import {join} from 'node:path';
import {once} from 'node:events';
import {mkdirSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const ttl=5*60_000;
const issued=new WeakSet();
const devices={ios:'TESTLAB_IOS_UDID',android:'TESTLAB_ANDROID_SERIAL'};
const digest=value=>createHash('sha256').update(value).digest('hex');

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
    throw Error('WRITE_SCOPE_INVALID · 请按已选平台提供 accountTags 或一个共用 accountTag，数据摘要须覆盖所选平台');
  const accountTags=Object.freeze(Object.fromEntries(selected.map(p=>[p,scope.accountTag??scope.accountTags[p]])));
  const dataTags=Object.freeze({...scope.dataTags});
  const grant=Object.freeze({accountTags,dataTags,projects:Object.freeze([...selected]),
    original,mode:recovery?'recover':original?'verify':'write',expiresAt:Date.now()+ttl});
  issued.add(grant);
  return grant;
}

export function independentWrites(grant) {
  return grant?.projects.length===2 && grant.accountTags.ios!==grant.accountTags.android &&
    (!grant.dataTags.ios||grant.dataTags.ios!==grant.dataTags.android);
}

// A single account may be shared across devices, work copies and projects.
// Keep an exclusive SQLite lock across commits, just like device maintenance.
// A process crash releases the lock but leaves an unverified marker in place.
function reserve(root,accountTag,original,identity,allowEmpty=false) {
  const dir=join(root,'test-data-locks');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(dir,digest(accountTag)+'.sqlite'));
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS pending(run TEXT, target TEXT); COMMIT');
    const pending=db.prepare('SELECT run,target FROM pending').get();
    if(original){
      if(!(allowEmpty&&!pending)&&(pending?.run!==original||pending.target!==identity))
        throw Error('WRITE_RECOVERY_MISMATCH · 请核对原运行、平台、环境和应用');
    }else if(pending)throw Error(`WRITE_RECOVERY_REQUIRED · 原运行 ${pending.run} 尚未恢复。已授权清理时用 writeScope.recoverRunId 和 lab.recoverTestData 清理并复核；只核验用 verifyRunId。`);
    return db;
  }catch(error){
    db.close();
    if(error.errcode===5)throw Error('WRITE_ACCOUNT_BUSY · 测试账号已有任务占用');
    throw error;
  }
}

// API operations can share the same resource directory as mobile claims.
// This lease is exclusion only. It never grants a mobile write.
export function reserveApi(root,profile) {
  const locks=[];
  const release=()=>locks.splice(0).forEach(db=>db.close());
  try {
    for(const [prefix,value] of [['',profile.accountTag],['data:',profile.dataTag]]) {
      if(value===undefined)continue;
      if(!tag(value))throw Error('WRITE_SCOPE_INVALID · 请核实接口账号和数据摘要');
      locks.push(reserve(root,prefix+value));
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

export async function createWriteGuard({runId,environment,targets,dir,storageRoot,writeScope,excluded=new Set()}) {
  const {accountTags,dataTags,projects,expiresAt,original,mode}=writeScope;
  if(!runId||!environment||!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+ttl||expiresAt<=Date.now())
    throw Error('WRITE_SCOPE_EXPIRED · 本次授权已过期');
  if(!issued.delete(writeScope))throw Error('WRITE_SCOPE_REPLAY · 本次授权不存在或已使用');
  const selected=projects.filter(p=>!excluded.has(p));
  const assigned=new Map(selected.map(platform=>{
    const serial=targets[devices[platform]];
    const app=targets['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
    if(!serial||!app)throw Error('WRITE_DEVICE_MISSING · 请先选定测试设备和应用');
    const identity=[environment,platform,app];
    if(dataTags[platform])identity.push(dataTags[platform]);
    return [platform,{serial,app,identity:digest(JSON.stringify(identity))}];
  }));
  const clients=new Set();
  const path=process.platform==='win32'?'\\\\.\\pipe\\testlab-write-'+randomUUID():join(dir,'write.sock');
  // Each account has its own durable recovery marker. Platforms sharing
  // an account or a declared data set cannot enter the mutation together.
  const accounts=new Map(), resources=new Map();
  const release=()=>{
    for(const state of accounts.values())state.db?.close();
    for(const state of resources.values())state.db?.close();
  };
  try {
    for(const [platform,target] of assigned) {
      const key=accountTags[platform], data=dataTags[platform];
      if(!accounts.has(key)) {
        try {
          accounts.set(key,{db:reserve(storageRoot,key,original,target.identity),pendingRun:original});
        } catch(error) {
          if(!independentWrites(writeScope)||!/^WRITE_(ACCOUNT_BUSY|RECOVERY_REQUIRED)/.test(error.message))throw error;
          accounts.set(key,{failed:true,error:error.message});
        }
      }
      target.account=accounts.get(key);
      if(data) {
        if(!resources.has(data)) {
          try {
            resources.set(data,{db:reserve(storageRoot,'data:'+data,original,target.identity,true)});
          } catch(error) {
            if(!independentWrites(writeScope)||!/^WRITE_(ACCOUNT_BUSY|RECOVERY_REQUIRED)/.test(error.message))throw error;
            resources.set(data,{failed:true,error:error.message});
          }
        }
        target.resource=resources.get(data);
        if(target.resource.error)target.account.error=target.resource.error;
      }
    }
  } catch(error) { release(); throw error; }
  const states=[...accounts.values()];
  let closing;
  const server=createServer(socket=>{
    clients.add(socket);
    let line='',target,state,started=false;
    socket.setEncoding('utf8');
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{
      clients.delete(socket);
      if(state?.owner===socket){
        state.owner=undefined;
        state.failed=true;
        if(target.resource)target.resource.failed=true;
      }
    });
    socket.on('data',chunk=>{
      line+=chunk;
      if(line.length>2048||closing)return socket.destroy();
      if(!line.endsWith('\n'))return;
      let msg;
      try{msg=JSON.parse(line);}catch{return socket.destroy();}
      line='';
      if(state?.owner===socket){
        const {db}=state;
        // Reading a baseline can outlast the grant. Check at the mutation
        // boundary, while always allowing a started transaction to restore.
        if(!started&&msg?.op==='begin'&&Date.now()>=expiresAt){
          socket.end('expired\n');
          return;
        }
        if(!started&&msg?.op==='begin'&&Date.now()<expiresAt){
          if(!original){
            try{
              // A crash between commits leaves the account blocked. No worker
              // may write until both markers have reached durable storage.
              db.prepare('INSERT INTO pending VALUES (?,?)').run(runId,target.identity);
              state.pendingRun=runId;
              target.resource?.db.prepare('INSERT INTO pending VALUES (?,?)').run(runId,target.identity);
            }
            catch{return socket.destroy();}
          }
          started=true;
          socket.write('begin\n');
          return;
        }
        state.failed=!started||msg?.outcome!=='verified';
        if(!state.failed){
          try{
            target.resource?.db.prepare('DELETE FROM pending WHERE run=? AND target=?').run(original??runId,target.identity);
            const result=db.prepare('DELETE FROM pending WHERE run=? AND target=?').run(original??runId,target.identity);
            if(result.changes!==1)throw Error();
            state.pendingRun=undefined;
          }catch{state.failed=true;return socket.destroy();}
        }
        state.owner=undefined;
        if(target.resource) {
          target.resource.owner=undefined;
          target.resource.failed=state.failed;
        }
        socket.end('closed\n');
        return;
      }
      const device=assigned.get(msg?.platform);
      const respond=reason=>socket.end(reason+'\n');
      if(Date.now()>=expiresAt)return respond('expired');
      if(!device||msg.runId!==runId||msg.environment!==environment||msg.retry!==0||
        msg.mode!==mode||msg.serial!==device.serial||device.app!==msg.app)return respond('target');
      if(device.account.failed||device.account.owner||device.resource?.owner||device.resource?.failed)return respond('busy');
      // Never consume a grant or create a recovery marker on a probe.
      if(msg.op==='preflight')return respond('available');
      if(msg.accountTag!==accountTags[msg.platform])return respond('identity');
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
  try{server.listen(path);await once(server,'listening');}catch(error){release();throw error;}
  return {
    path,pendingRun:()=>states.find(state=>state.pendingRun)?.pendingRun,
    unavailable:selected.filter(platform=>accounts.get(accountTags[platform]).error),
    failures:()=>selected.flatMap(platform=>{
      const state=accounts.get(accountTags[platform]);
      if(state.error)return [{platform,error:state.error}];
      if(state.platform===platform&&(state.failed||state.owner))return [{platform,pending:state.pendingRun}];
      if(assigned.has(platform)&&(original||projects.length>1))
        return [{platform,pending:original}];
      return [];
    }),
    blocked:()=>states.some(state=>state.failed||!!state.owner)||!!original&&assigned.size>0,
    close(){
      return closing??=new Promise(resolve=>{
        server.close(()=>{release();resolve();});
        for(const connection of clients)connection.destroy();
      });
    }
  };
}
