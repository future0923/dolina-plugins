import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {mutation} from './writer.mjs';
import {basename, dirname, join} from 'node:path';

// All projects in the installation arbitrate the same device identity. SQLite
// releases this exclusive transaction when the owning process exits.
function acquire(service, platform, serial, exclusive = false) {
  const dir=join(dirname(service.dir),'device-locks');mkdirSync(dir,{recursive:true,mode:0o700});
  const key=createHash('sha256').update(`${platform}:${serial}`).digest('hex');
  const db=new DatabaseSync(join(dir, key+'.sqlite'));
  try {
    // Maintenance commits notifications before reboot. Keep the lock across
    // those commits so a queued run cannot claim a half-reset simulator.
    db.exec(exclusive ? 'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw Object.assign(Error('设备已被占用'), {code:'DEVICE_BUSY'});
    throw error;
  }
  return db;
}

export function lockDevice(service, platform, serial) {
  const db = acquire(service, platform, serial);
  return () => db.close();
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
      if (error.code !== 'DEVICE_BUSY') throw error;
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
