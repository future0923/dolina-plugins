import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {mutation} from './writer.mjs';
import {basename, dirname, join} from 'node:path';

// The SQLite transaction dies with the service. Its detached driver may not.
// Only accept a late shutdown receipt after the runner drained and the original
// daemon exited. Missing evidence, PID reuse and access errors all fail closed.
function retired({pid,dir,drained}) {
  if(!drained||!Number.isSafeInteger(pid)||pid<=1)return false;
  try {process.kill(pid,0);return false;}
  catch(error){if(error.code!=='ESRCH')return false;}
  try {
    if(existsSync(join(dir,'daemon.json')))return false;
    const report=JSON.parse(readFileSync(join(dir,'daemon-shutdown.json'),'utf8'));
    const empty=list=>Array.isArray(list)&&!list.length;
    return empty(report.providerReleases?.pending)&&empty(report.claims?.orphaned)&&
      empty(report.claims?.superseded)&&empty(report.claims?.unattributable)&&
      (report.leaseCleanupFailures===undefined||empty(report.leaseCleanupFailures));
  } catch {return false;}
}

function acquire(service, platform, serial, exclusive = false) {
  const dir=join(dirname(service.dir),'device-locks');mkdirSync(dir,{recursive:true,mode:0o700});
  const key=createHash('sha256').update(`${platform}:${serial}`).digest('hex');
  const db=new DatabaseSync(join(dir, key+'.sqlite'));
  try {
    // Maintenance commits notifications before reboot. Keep the lock across
    // those commits so a queued run cannot claim a half-reset simulator.
    db.exec(exclusive ? 'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='driver'").get()){
      const previous=db.prepare('SELECT * FROM driver').get();
      if(previous){
        if(!retired(previous))throw Object.assign(Error('DEVICE_RELEASE_UNVERIFIED · 上次设备会话尚未确认释放，请核查原驱动和现场，勿重复操作'),{code:'DEVICE_RELEASE_UNVERIFIED'});
        if(exclusive)db.exec('DELETE FROM driver; COMMIT; BEGIN EXCLUSIVE');
      }
    }
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw Object.assign(Error('设备已被占用'), {code:'DEVICE_BUSY'});
    throw error;
  }
  return db;
}

export function lockDevice(service, platform, serial) {
  const db = acquire(service, platform, serial, true);
  const release=()=>db.close();
  // EXCLUSIVE holds the same device across commits, including across projects.
  // A plain release or a service crash cannot erase an outstanding driver.
  release.attach=({pid,dir})=>{
    db.exec('CREATE TABLE IF NOT EXISTS driver(id INTEGER PRIMARY KEY CHECK(id=1),pid INTEGER,dir TEXT,drained INTEGER)');
    db.prepare('INSERT INTO driver VALUES(1,?,?,0)').run(pid??null,dir);
    db.exec('COMMIT; BEGIN EXCLUSIVE');
  };
  release.drained=()=>db.exec('UPDATE driver SET drained=1; COMMIT; BEGIN EXCLUSIVE');
  release.confirm=()=>db.exec('DELETE FROM driver; COMMIT; BEGIN EXCLUSIVE');
  return release;
}

// Publish only after simctl succeeds. Each project applies its own pending
// change through its own writer, even if its daemon was offline at the time.
function applyChange(service, db, id) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending'").get()) return;
  const project = basename(service.dir);
  const change = db.prepare('SELECT op FROM pending WHERE project=?').get(project);
  if (!change) return;
  const key = 'ios:' + id;
  mutation(service.db, change.op === 'delete' ? 'removeSimulator' : 'reset').run(key);
  service.simulatorStarts?.delete(key);
  service.workspaceInventory = undefined;
  db.prepare('DELETE FROM pending WHERE project=?').run(project);
  db.exec('COMMIT; BEGIN IMMEDIATE');
}

export function syncSimulators(service) {
  const busy = new Set();
  const keys = service.db.prepare("SELECT key FROM devices WHERE key LIKE 'ios:%' AND json_extract(model,'$.kind')='simulator'").all();
  for (const {key} of keys) {
    const id = key.slice(4);
    let db;
    try {
      db = acquire(service, 'ios', id);
      applyChange(service, db, id);
    } catch (error) {
      if (!['DEVICE_BUSY','DEVICE_RELEASE_UNVERIFIED'].includes(error.code)) throw error;
      busy.add(key);
    } finally { db?.close(); }
  }
  return busy;
}

export async function maintainSimulator(service, id, work) {
  const db = acquire(service, 'ios', id, true);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS pending(project TEXT PRIMARY KEY, op TEXT NOT NULL)");
    applyChange(service, db, id);
    await work((projects, op) => {
      const save = db.prepare('INSERT OR REPLACE INTO pending VALUES(?,?)');
      for (const project of projects) save.run(project, op);
      db.exec('COMMIT; BEGIN IMMEDIATE');
      applyChange(service, db, id);
    });
  } finally { db.close(); service.workspaceInventory = undefined; }
}
