import {lstatSync, readFileSync, readSync, realpathSync, writeSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

const bytes = readFileSync(new URL('./writes.json', import.meta.url));
const writesSha256 = createHash('sha256').update(bytes).digest('hex');
const writes = Object.freeze(JSON.parse(bytes.toString('utf8')));

// Only the legacy server that loses a startup lock may signal EX_TEMPFAIL.
// Never interpret a native writer exit or a later RPC error as a retry.
export const startupBusyExit=75;
export const startupBusy=error=>error.code==='ERR_SQLITE_ERROR'&&error.errcode===5;

// Always resolve against the installed relay, never a project, PATH or
// inherited executable override. The sidecar checks packaging integrity,
// not publisher identity. Trust is established by the host at installation.
export function bundledWriter() {return bundledBinary('writer');}
export function bundledBinary(kind) {
  if(!['writer','capture'].includes(kind))throw Error('无效的程序');
  const root = fileURLToPath(new URL('../',import.meta.url));
  const name = 'bin/testlab-'+kind + (process.platform === 'win32' ? '.exe' : '');
  const binary = join(root,name);
  const digest = binary+'.sha256';
  try {
    const manifest = JSON.parse(readFileSync(join(root,'dolina-plugin.json'),'utf8'));
    if (!manifest.executables?.includes(name) || !manifest.files.includes(name) ||
        !manifest.files.includes(name+'.sha256')) throw Error();
    if (realpathSync(binary)!==binary || realpathSync(digest)!==digest) throw Error();
    const info = lstatSync(binary), sidecar = lstatSync(digest);
    if (!info.isFile() || (process.platform !== 'win32' && !(info.mode & 0o100)) || !info.size || info.size>8*1024*1024 ||
        !sidecar.isFile() || sidecar.size!==65) throw Error();
    const hash = createHash('sha256').update(readFileSync(binary)).digest('hex');
    if (hash+'\n'!==readFileSync(digest,'utf8')) throw Error();
    return binary;
  } catch {
    if(kind==='capture')throw Error('请安装包含已校验网络代理的 Test Lab 服务包');
    throw Error('项目已交给原生写入程序，请安装包含匹配写入程序的 Test Lab 服务包');
  }
}

function writeFrame(frame) {
  for (let offset=0;offset<frame.length;) {
    const n = writeSync(1,frame,offset,frame.length-offset);
    if (!n) throw Error('原生写入管道已断开');
    offset+=n;
  }
}

// The existing schema has no assigned version or application id. Consult
// SQLite itself (including uncheckpointed WAL frames) before any DDL, cleanup,
// journal-mode change or attempt to create a legacy writer lock.
const probes = new WeakMap();
function supported(db) {
  let queries = probes.get(db);
  if (!queries) {
    queries = [db.prepare('PRAGMA main.user_version'), db.prepare('PRAGMA main.application_id')];
    probes.set(db,queries);
  }
  return queries[0].get().user_version === 0 && queries[1].get().application_id === 0;
}

function requireWritable(db) {
  if (!supported(db)) throw Error('测试库版本不受支持，只能查看，不能写入');
}

function canOpen(path) {
  const stat = lstatSync(path, {throwIfNoEntry:false});
  if (!stat) return true;
  if (!stat.isFile()) throw Error('无效的测试库存储状态');
  const db = new DatabaseSync(path, {readOnly:true});
  try { return supported(db); } finally { db.close(); }
}

// A missing marker denotes legacy ownership only for a supported data file.
// A partial migration must fail closed until the first COMMIT.
export function writerState(dir, project) {
  if (!canOpen(join(dir,'runs.sqlite'))) return {phase:'read_only', generation:0};
  const path = join(dir, 'writer.sqlite');
  const stat = lstatSync(path, {throwIfNoEntry:false});
  if (!stat) return {phase:'legacy', generation:0};
  if (!stat.isFile()) throw Error('无效的测试库存储状态');
  const db = new DatabaseSync(path, {readOnly:true});
  try {
    if (!supported(db)) return {phase:'read_only', generation:0};
    const state = db.prepare('SELECT phase,generation,project FROM writer WHERE id=1').get();
    if (state?.project !== project || !Number.isSafeInteger(state.generation) || state.generation < 0)
      throw Error('测试库与项目不匹配');
    return state;
  } finally { db.close(); }
}

function requireLegacy(dir, project) {
  if (writerState(dir,project).phase !== 'legacy') throw Error('测试库正在交接、只能查看或已由原生服务接管');
}

export function openLegacy(dir, project) {
  requireLegacy(dir,project);
  const db = new DatabaseSync(join(dir,'runs.sqlite'));
  try { requireWritable(db); return db; }
  catch (error) { db.close(); throw error; }
}

export function lockLegacy(dir, project) {
  requireLegacy(dir,project);
  const path = join(dir,'daemon.lock.sqlite');
  if (!canOpen(path)) throw Error('测试库锁版本不受支持');
  const lock = new DatabaseSync(path);
  try {
    requireWritable(lock);
    lock.exec('BEGIN IMMEDIATE');
    requireLegacy(dir,project);
    return lock;
  } catch (error) { lock.close(); throw error; }
}

export function mutation(db,op) {
  if (!Object.hasOwn(writes,op)) throw Error('未知的存储操作');
  if (db instanceof NativeDatabase) return {run:(...values) => db.send(op,values)};
  const statement = db.prepare(writes[op]);
  return {run(...values) {
    requireWritable(db);
    return statement.run(...values);
  }};
}

// The Rust owner launches this one private child with blocking stdin/stdout
// pipes. Only operation names and bound values cross the pipe. Queries stay
// local on a read-only connection. A missing reply must never retry a write.
export class NativeDatabase {
  isTransaction = false;
  constructor(dir,project) {
    const {phase,generation} = writerState(dir,project);
    const hello = this.receive();
    if (phase!=='native' || hello.generation!==generation || hello.protocol!==2 ||
        hello.writesSha256!==writesSha256)
      throw Error('原生写入程序与当前项目或操作版本不匹配');
    writeFrame(Buffer.from(JSON.stringify({generation,protocol:2,writesSha256})+'\n'));
    if (this.receive()?.ready!==true) throw Error('原生写入程序未就绪');
    this.generation = generation;
    this.reader = new DatabaseSync(join(dir,'runs.sqlite'), {readOnly:true});
    this.reader.exec('PRAGMA busy_timeout=5000');
  }
  close() { this.reader.close(); }
  prepare(sql) { return this.reader.prepare(sql); }
  exec(sql) {
    const op = {'BEGIN IMMEDIATE':'begin', COMMIT:'commit', ROLLBACK:'rollback'}[sql];
    if (!op) throw Error('仅允许显式事务控制');
    this.send(op,[]);
  }
  receive() {
    const buf = Buffer.allocUnsafe(4096);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(0,buf,offset,buf.length-offset);
      if (!n) throw Error('原生写入进程已断开');
      offset += n;
      if (buf[offset-1]===10) return JSON.parse(buf.toString('utf8',0,offset));
    }
    throw Error('原生写入回执过长');
  }
  send(op,args) {
    // An active transaction already holds the database write lock.
    if (!this.isTransaction && op !== 'rollback') requireWritable(this.reader);
    const values = args.map(v=>v instanceof Uint8Array ? {blob:Buffer.from(v).toString('base64')} : v);
    const frame = Buffer.from(JSON.stringify({op,generation:this.generation,values})+'\n');
    if (frame.length>8*1024*1024) throw Error('测试记录过大');
    let reply;
    try {
      writeFrame(frame);
      reply=this.receive();
    } catch (error) {
      // An unknown write outcome poisons the session. Stop serving even if a
      // caller catches this error, and release the socket before reconnecting.
      process.stderr.write(error.message+'\n');
      process.exit(1);
    }
    this.isTransaction=reply.inTransaction;
    if (reply.error) throw Error(reply.error);
    return reply;
  }
}
