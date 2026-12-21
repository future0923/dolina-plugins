// Grants live only in this runner. A durable marker can block writes, never
// authorize them. Emit it before the worker is allowed to mutate anything.
import {createServer} from 'node:net';
import {join} from 'node:path';
import {once} from 'node:events';
import {mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const ttl=5*60_000;
const issued=new WeakSet();
const devices={ios:'TESTLAB_IOS_UDID',android:'TESTLAB_ANDROID_SERIAL'};
const digest=value=>createHash('sha256').update(value).digest('hex');

export function validateWriteScope(scope,projects) {
  if(!scope||typeof scope!=='object'||Object.keys(scope).some(key=>!['projects','accountTag','verifyRunId'].includes(key))||
     typeof scope.accountTag!=='string'||!/^[a-f0-9]{16}$/.test(scope.accountTag)||
     !Array.isArray(scope.projects)||!scope.projects.length||scope.projects.length>2||
     new Set(scope.projects).size!==scope.projects.length||
     scope.projects.some(p=>!Object.hasOwn(devices,p)||!projects.includes(p))||
     (scope.verifyRunId!==undefined&&(scope.projects.length!==1||typeof scope.verifyRunId!=='string'||
       !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scope.verifyRunId))))
    throw Error('WRITE_SCOPE_INVALID · 请明确本次授权的测试账号摘要和已选平台');
  const grant=Object.freeze({accountTag:scope.accountTag,projects:Object.freeze([...scope.projects]),
    verifyRunId:scope.verifyRunId,expiresAt:Date.now()+ttl});
  issued.add(grant);
  return grant;
}

// A single account may be shared across devices, work copies and projects.
// Keep an exclusive SQLite lock across commits, just like device maintenance.
// A process crash releases the lock but leaves an unverified marker in place.
function reserve(root,accountTag,verifyRunId,identity) {
  const dir=join(root,'test-data-locks');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(dir,digest(accountTag)+'.sqlite'));
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS pending(run TEXT, target TEXT); COMMIT');
    const pending=db.prepare('SELECT run,target FROM pending').get();
    if(verifyRunId){
      if(pending?.run!==verifyRunId||pending.target!==identity)
        throw Error('WRITE_RECOVERY_MISMATCH · 请核对原运行、平台、环境和应用');
    }else if(pending)throw Error('WRITE_RECOVERY_REQUIRED · 该测试账号尚未确认恢复，请先核验原运行的初始状态');
    return db;
  }catch(error){
    db.close();
    if(error.errcode===5)throw Error('WRITE_ACCOUNT_BUSY · 测试账号已有任务占用');
    throw error;
  }
}

export async function createWriteGuard({runId,environment,targets,dir,storageRoot,writeScope}) {
  const {accountTag,projects,expiresAt,verifyRunId}=writeScope;
  if(!runId||!environment||!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+ttl||expiresAt<=Date.now())
    throw Error('WRITE_SCOPE_EXPIRED · 本次授权已过期');
  if(!issued.delete(writeScope))throw Error('WRITE_SCOPE_REPLAY · 本次授权不存在或已使用');
  const assigned=new Map(projects.map(platform=>{
    const serial=targets[devices[platform]];
    const app=targets['TESTLAB_'+platform.toUpperCase()+'_APP_ID'];
    if(!serial||!app)throw Error('WRITE_DEVICE_MISSING · 请先选定测试设备和应用');
    return [platform,{serial,app,identity:digest(JSON.stringify([environment,platform,app]))}];
  }));
  const clients=new Set();
  const path=join(dir,'write.sock');
  const db=reserve(storageRoot,accountTag,verifyRunId,assigned.get(projects[0]).identity);
  let owner,failed=false,closing;
  const server=createServer(socket=>{
    clients.add(socket);
    let line='',target,started=false;
    socket.setEncoding('utf8');
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{
      clients.delete(socket);
      if(owner===socket){owner=undefined;failed=true;}
    });
    socket.on('data',chunk=>{
      line+=chunk;
      if(line.length>2048||closing)return socket.destroy();
      if(!line.endsWith('\n'))return;
      let msg;
      try{msg=JSON.parse(line);}catch{return socket.destroy();}
      line='';
      if(owner===socket){
        // Reading a baseline can outlast the grant. Check at the mutation
        // boundary, while always allowing a started transaction to restore.
        if(!started&&msg?.op==='begin'&&Date.now()<expiresAt){
          if(!verifyRunId){
            try{db.prepare('INSERT INTO pending VALUES (?,?)').run(runId,target.identity);}
            catch{return socket.destroy();}
          }
          started=true;
          socket.write('begin\n');
          return;
        }
        failed=!started||msg?.outcome!=='verified';
        if(!failed){
          try{
            const result=db.prepare('DELETE FROM pending WHERE run=? AND target=?').run(verifyRunId??runId,target.identity);
            if(result.changes!==1)throw Error();
          }catch{failed=true;return socket.destroy();}
        }
        owner=undefined;
        socket.end('closed\n');
        return;
      }
      const device=assigned.get(msg?.platform);
      if(failed||owner||!device||Date.now()>=expiresAt||msg.runId!==runId||
        msg.environment!==environment||msg.accountTag!==accountTag||msg.retry!==0||
        msg.mode!==(verifyRunId?'verify':'write')||msg.serial!==device.serial||device.app!==msg.app){
        socket.end('denied\n');
        return;
      }
      target=device;
      assigned.delete(msg.platform);
      owner=socket;
      socket.setTimeout(0);
      socket.write('authorized\n');
    });
  });
  try{server.listen(path);await once(server,'listening');}catch(error){db.close();throw error;}
  return {
    path,blocked:()=>failed||!!owner||!!verifyRunId&&assigned.size>0,
    close(){
      return closing??=new Promise(resolve=>{
        server.close(()=>{db.close();resolve();});
        for(const connection of clients)connection.destroy();
      });
    }
  };
}
