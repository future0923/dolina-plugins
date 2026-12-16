import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {bundledWriter, writerState} from './writer.mjs';
import { endpoint } from './location.mjs';

const { socketPath, dir, project } = endpoint();
function open() {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once('error', reject);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
  });
}
async function attach() {
  try { return await open(); } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
  }
  const {phase}=writerState(dir,project);
  const native=phase==='native';
  if (!native && phase!=='legacy') throw Error('测试库正在交接或处于只读保护状态');
  const server=fileURLToPath(new URL('./server.mjs', import.meta.url));
  const child = spawn(native ? bundledWriter() : process.execPath, native ? [dir,process.execPath,server] : [server], {
    detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env,
  });
  let failed;
  child.once('error', error => { failed=error; });
  child.unref();
  for (let attempt = 0; attempt < 100; attempt++) {
    await delay(40);
    if (failed) throw failed;
    try { return await open(); } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    }
  }
  throw Error('Test Lab 服务启动超时');
}
const socket = await attach();
socket.on('error', error => { console.error(error.message); process.exitCode = 1; });
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.once('close', () => process.stdin.destroy());
