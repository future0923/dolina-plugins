import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {bundledWriter, startupBusy, startupBusyExit, writerState} from './writer.mjs';
import { endpoint, installation } from './location.mjs';

const { socketPath, dir, project } = endpoint();
const busy='上一版 Test Lab 服务仍在使用，请等任务结束后重试。';
function open() {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once('error', reject);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
  });
}
// Consume the probe on the very socket we will forward. Never deliver a
// caller's initialize, credentials or work to an unverified installation.
async function matches(socket) {
  const timer=setTimeout(()=>socket.destroy(),1500);
  try {
    socket.write(JSON.stringify({jsonrpc:'2.0',id:0,method:'testlab/matchesInstallation',params:{installation}})+'\n');
    let line='';
    for await (const chunk of socket.iterator({destroyOnReturn:false})) {
      line+=chunk;
      if(line.length>1024)break;
      if(line.includes('\n')) {
        const reply=JSON.parse(line);
        return reply.jsonrpc==='2.0'&&reply.id===0&&reply.result===true&&!reply.error;
      }
    }
  } catch { /* closed, malformed or unresponsive peer */ }
  finally {clearTimeout(timer);}
  return false;
}

// Even a short-lived probe resets the old server's 1.5 s idle timer.
// Other relays for this release wait passively for that socket to go away.
// A stale marker cannot hide a replacement or block future starts.
const pipe=process.platform==='win32';
const inode=()=>pipe?null:lstatSync(socketPath,{throwIfNoEntry:false})?.ino;
async function waitForIdle(ino,mark) {
  const suffix=installation.slice(0,16);
  const path=pipe?join(dir,'relay-wait-'+suffix):socketPath+'.'+ino+'.'+suffix;
  let owner=false;
  if(mark) {
    if(pipe)mkdirSync(dir,{recursive:true});
    try {mkdirSync(path,{mode:0o700});owner=true;}
    catch(error){if(error.code!=='EEXIST')throw error;}
  } else {
    const parked=lstatSync(path,{throwIfNoEntry:false});
    if(!parked||Date.now()-parked.mtimeMs>3000)return;
  }
  try {
    // A named pipe has no filesystem inode to poll. Leave the old server
    // untouched through its idle window, then re-probe once on a new pipe.
    if(pipe){await delay(1900);return;}
    const until=Date.now()+2200;
    while(inode()===ino) {
      if(Date.now()>=until)throw Error(busy);
      await delay(50);
    }
  } finally {
    if(owner)rmdirSync(path);
  }
}
function start() {
  const {phase}=writerState(dir,project);
  const native=phase==='native';
  if (!native && phase!=='legacy') throw Error('测试库正在交接或处于写入保护状态');
  const server=fileURLToPath(new URL('./server.mjs', import.meta.url));
  const child = spawn(native ? bundledWriter() : process.execPath, native ? [dir,process.execPath,server] : [server], {
    detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env,
  });
  let failed;
  child.once('error', error => { failed=error; });
  child.unref();
  return ()=>{
    if(failed)throw failed;
    return !native&&child.exitCode===startupBusyExit;
  };
}
async function attach() {
  let checkChild;
  let waitedForPipe=false;
  let backoff=40;
  const until=Date.now()+6500;
  while(Date.now()<until) {
    const lostLock=checkChild?.();
    if(lostLock)checkChild=undefined;
    const ino=inode();
    if(ino!==undefined)await waitForIdle(ino,false);
    let socket;
    try {socket=await open();} catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      // The previous socket can vanish before SQLite releases the database.
      // Retry only startup admission, before forwarding any caller input.
      if(!checkChild&&!lostLock){
        try {checkChild=start();}
        catch(error){if(!startupBusy(error))throw error;}
      }
      await delay(checkChild?40:backoff);
      if(!checkChild)backoff=Math.min(backoff*2,320);
      continue;
    }
    if(await matches(socket))return socket;
    socket.destroy();
    if(pipe&&waitedForPipe)throw Error(busy);
    if(ino!==undefined){
      await waitForIdle(ino,true);
      waitedForPipe=pipe;
    }
  }
  throw Error('Test Lab 服务启动超时');
}
try {
  const socket = await attach();
  socket.on('error', error => { console.error(error.message); process.exitCode = 1; });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.once('close', () => process.stdin.destroy());
} catch(error) {
  if(error.message!==busy)throw error;
  // Surface an actionable initialization error instead of a generic EOF.
  process.exitCode=1;
  console.error(busy);
  const input=createInterface({input:process.stdin,terminal:false});
  const timeout=setTimeout(()=>process.stdin.destroy(),500);
  input.once('line',line=>{
    clearTimeout(timeout);
    try {
      const {id}=JSON.parse(line);
      if(id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32001,message:busy}}));
    } catch { /* No valid request id to reply to. */ }
    process.stdin.destroy();
  });
}
