import {checkScope} from './network.mjs';
import { createServer } from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import {hasExploration} from './explore.mjs';
import {preparing} from './prepare.mjs';
import { Runs } from './runs.mjs';
import { serveClient } from './protocol.mjs';
import { endpoint } from './location.mjs';
import { NativeDatabase, lockLegacy, startupBusy, startupBusyExit, writerState } from './writer.mjs';

const { dir, project, socketPath } = endpoint();
mkdirSync(dir, {recursive: true, mode: 0o700});
const native = process.argv[2]==='--native-writer';
// The native owner holds the project lock. Losing it invalidates this
// executor even when all connected clients are making read-only requests.
// Exit without unlinking a socket a replacement may already have bound.
const owner = native ? process.ppid : null;
function checkOwner() {
  if (native && (owner <= 1 || process.ppid !== owner)) process.exit(1);
  // Windows keeps the original parent PID even after the writer exits.
  if (native && process.platform==='win32') {
    try {process.kill(owner,0);} catch {process.exit(1);}
  }
}
checkOwner();
let lock;
if (!native) {
  try { lock=lockLegacy(dir,project); }
  catch (error) { if (startupBusy(error)) process.exit(startupBusyExit); throw error; }
}
const runs = new Runs(project,undefined,native ? new NativeDatabase(dir,project) : undefined);
// The daemon lock is already held here, by this process or by our Rust parent.
checkOwner();
if (process.platform!=='win32') rmSync(socketPath, {force: true});
const clients=new Set();
let idleTimer, checking=0, closing=false, draining=false;
function busy() {
  return (!draining && !!runs.network) || checking || preparing(runs) || runs.team?.busy || runs.active.size || runs.waiting.size || hasExploration(runs) ||
    ['running','cancelling'].includes(runs.repair?.state);
}
function close() {
  if (closing || busy()) return;
  closing=true;
  server.close();
  for (const client of clients) client.end();
}
function idle() {
  clearTimeout(idleTimer);
  if (!busy() && (!clients.size || draining)) idleTimer=setTimeout(close,draining ? 50 : 1500);
}
function checkState() {
  if (native) return checkOwner();
  if (draining) return;
  try { draining=writerState(dir,project).phase!=='legacy'; }
  catch { draining=true; }
  if (draining) idle();
}
function admit(method,name,action) {
  checkState();
  // Finish outstanding work, including explicit release and cancellation.
  if (closing || (draining && !['jobs.cancel','jobs.lookup','jobs.status','jobs.result'].includes(method)
    && !(method==='tools/call' && (['run_cancel','run_status','run_wait_any','run_report'].includes(name) || (name==='explore_control' && action==='end')))))
    throw Error('测试库正在交接，暂停接收新任务');
  checking++;
  return () => {checking--; idle();};
}
const server=createServer(socket => {
  clients.add(socket);
  clearTimeout(idleTimer);
  socket.on('error',()=>socket.destroy());
  socket.once('close',()=>{clients.delete(socket);idle();});
  serveClient(socket,runs,admit);
});
const monitor=setInterval(()=>{checkScope(runs);checkState();if (draining && !busy()) close();},500);
monitor.unref();
runs.changes.on('finished',idle);
let retry,backoff=5000;
function syncTeam(id) {
  if (!runs.team || closing || draining) return;
  clearTimeout(retry);
  clearTimeout(idleTimer);
  runs.team.sync(runs,id).then(()=>{backoff=5000;},error=>{
    // Network and server errors back off and retry. A lost login waits for the user.
    if (error.message!=='请先登录 Test Lab' && !closing && !draining) {
      clearTimeout(retry);
      retry=setTimeout(syncTeam,backoff);
      retry.unref();
      backoff=Math.min(backoff*2,300000);
    }
  }).finally(idle);
}
runs.changes.on('team-sync',syncTeam);
server.once('close',()=>{runs.network?.child.kill();clearTimeout(retry);clearInterval(monitor);runs.team?.close();runs.db.close();lock?.close();});
server.listen(socketPath,()=>{idle();syncTeam();});
