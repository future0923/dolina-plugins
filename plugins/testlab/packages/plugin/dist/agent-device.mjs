import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const lock = readFileSync(new URL('./agent-device-lock.json', import.meta.url));
const rootPackage = JSON.parse(lock).packages[''];
export const version = rootPackage.dependencies['agent-device'];
const versionKey = createHash('sha256').update(lock).digest('hex');
const bin = dirname(process.execPath);
const hint = '请在环境检查中安装 agent-device 或调用 agent_device_prepare';
const directory = service => join(dirname(service.dir),'agent-device');

function entry(home) {
  const root = join(home,'node_modules','agent-device');
  const pkg = join(root,'package.json'), file = join(root,'dist','src','index.js');
  if (realpathSync(pkg)!==pkg || JSON.parse(readFileSync(pkg)).version!==version ||
      realpathSync(file)!==file || !lstatSync(file).isFile()) throw Error(hint);
  return pathToFileURL(file).href;
}
export function deviceModule(service) {
  const root = directory(service);
  try {
    const marker = join(root,versionKey);
    if (!lstatSync(root).isDirectory() || !lstatSync(marker).isFile()) throw Error(hint);
    const id = readFileSync(marker,'utf8');
    if (!/^install-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id)) throw Error(hint);
    return entry(join(realpathSync(root),id));
  } catch { throw Error(hint); }
}
export function deviceVersion(service) {
  try { deviceModule(service); return version; } catch { return null; }
}
async function probe(url) {
  const sdk = await import(url);
  if (['ensureDaemon','createAgentDeviceClient','stopDaemon'].some(k=>typeof sdk[k]!=='function')) {
    throw Error('agent-device SDK 校验失败');
  }
  return {state:'ready',version};
}
export async function deviceStatus(service) {
  const task=service.repair;
  if(task?.id==='agent-device' && ['running','cancelling'].includes(task.state)) {
    return {state:task.state,detail:task.detail};
  }
  if (!deviceVersion(service)) {
    if (task?.id==='agent-device' && task.state==='error') return {state:'error',detail:task.detail};
    return {state:'missing',detail:hint};
  }
  try { return await probe(deviceModule(service)); }
  catch { return {state:'error',detail:'agent-device 校验失败，请重新安装'}; }
}

async function install(service, signal) {
  // A published generation is immutable. Readers need no install lock.
  if (deviceVersion(service)) {
    try {
      const result = await probe(deviceModule(service));
      signal.throwIfAborted();
      return {...result,cached:true};
    } catch { signal.throwIfAborted(); }
  }
  const root = directory(service);
  mkdirSync(root,{recursive:true,mode:0o700});
  if (!lstatSync(root).isDirectory()) throw Error('agent-device 安装目录无效');
  // Project services are separate processes. Hold a crash-released lock while
  // preparing, never during normal device use.
  const db = new DatabaseSync(join(root,'prepare.sqlite'));
  const id = 'install-'+randomUUID();
  const marker = join(root,versionKey);
  const pending = join(root,id+'.tmp');
  const home = join(realpathSync(root),id);
  let created = false;
  try {
    try { db.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if (error.errcode===5) throw Error('另一个项目正在安装 agent-device，稍后用 doctor 检查');
      throw error;
    }
    if (deviceVersion(service)) {
      try { return {...await probe(deviceModule(service)),cached:true}; }
      catch { signal.throwIfAborted(); }
    }
    mkdirSync(home,{mode:0o700});
    created = true;
    writeFileSync(join(home,'package.json'),JSON.stringify({...rootPackage,private:true}));
    writeFileSync(join(home,'package-lock.json'),lock);
    const flags = ['ci','--ignore-scripts','--no-fund','--no-audit','--no-update-notifier','--prefer-offline',
      '--registry=https://registry.npmjs.org/','--workspaces=false','--prefix='+home,
      '--userconfig='+join(home,'user.rc'),'--globalconfig='+join(home,'global.rc'),
      '--cache='+join(root,'npm-cache')];
    if (process.env.npm_config_offline==='true' || process.env.NPM_CONFIG_OFFLINE==='true') flags.push('--offline');
    try {
      await execute(join(bin,'npm'), flags, {cwd:home, env:{HOME:home, TMPDIR:home, PATH:bin+':/usr/bin:/bin'},
        timeout:120000, signal});
    } catch {
      throw Error('agent-device 依赖安装失败，请检查 Dolina 的 npm、网络或离线缓存后重试');
    }
    const result = await probe(entry(home));
    signal.throwIfAborted();
    writeFileSync(pending,id,{flag:'wx',mode:0o600});
    renameSync(pending,marker);
    return {...result,cached:false};
  } catch (error) {
    if (created) {
      await rm(pending,{force:true});
      await rm(home,{recursive:true,force:true,maxRetries:2});
    }
    throw error;
  } finally { db.close(); }
}

export async function prepareDevice(service) {
  if (['running','cancelling'].includes(service.repair?.state)) {
    if (service.repair.id!=='agent-device') throw Error('另一个修复正在执行');
    return {state:service.repair.state, next:'doctor'};
  }
  const controller = new AbortController();
  const job = {id:'agent-device',state:'running',detail:'正在安装 agent-device',controller};
  service.repair = job;
  let timer;
  const completion = install(service,controller.signal).then(result=>{
    job.state='done'; job.detail='agent-device 已就绪';
    return result;
  },error=>{
    const cancelled = controller.signal.aborted;
    job.state=cancelled?'cancelled':'error';
    job.detail=cancelled?'已取消':error.message;
    if (cancelled) return {state:'cancelled'};
    throw error;
  }).finally(()=>{
    service.workspaceInventory = service.toolVersions = undefined;
    service.changes?.emit('finished');
  });
  // Stay within the host tool deadline on slow first downloads. The daemon
  // retains the repair job until completion, including across MCP reconnects.
  try {
    return await Promise.race([completion, new Promise(ok=>{
      timer=setTimeout(()=>ok({state:'running',next:'doctor'}),35000);
    })]);
  } finally { clearTimeout(timer); }
}
