// Hardware is local to a Dolina profile. Each project's existing writer keeps a
// small projection so runs, locks and historical reports retain their keys.
// Never copy project selection, credentials, installs, ownership or previews.
import {DatabaseSync} from 'node:sqlite';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {closeSync,lstatSync,openSync} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {mutation} from './writer.mjs';

const imported=new WeakSet();
const phoneId=/^[a-zA-Z0-9_\[][a-zA-Z0-9_.:\[\]-]{0,159}$/;
const avdName=id=>typeof id==='string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,159}$/.test(id) && !/^emulator-\d+$/.test(id);
export const hiddenKey=key=>'deviceHidden:'+key;

// Follow the emulator's configured lookup order. Custom inventories used
// for offline validation must explicitly provide their isolated AVD home.
export async function studioAvds(service) {
  const env=process.env;
  const studio=service.studioAvdHome??(!service.inventory&&!env.NODE_TEST_CONTEXT&&(
    env.ANDROID_AVD_HOME||join(env.ANDROID_EMULATOR_HOME||env.ANDROID_USER_HOME||
      join(env.ANDROID_SDK_HOME||homedir(),'.android'),'avd')));
  if(!studio||!isAbsolute(studio))return {ids:[]};
  const files=await readdir(studio,{withFileTypes:true}).catch(error=>error.code==='ENOENT'?[]:null);
  if(!files)return {ids:[]};
  const ids=files.filter(entry=>entry.isFile()&&entry.name.endsWith('.ini'))
    .map(entry=>entry.name.slice(0,-4)).filter(avdName).sort();
  return {studio,ids};
}

function modelOf(d) {
  if(!d||!['ios','android'].includes(d.platform)||typeof d.id!=='string'||!phoneId.test(d.id))return;
  if(d.kind!=='device' && d.kind!==(d.platform==='ios'?'simulator':'emulator'))return;
  if(d.kind==='emulator'&&!avdName(d.id))return;
  const model={platform:d.platform,kind:d.kind,id:d.id};
  for(const key of ['runtime','marketingName','deviceType','name']) {
    if(typeof d[key]==='string'&&d[key].length<=140&&!/[\p{C}@/\\:=]|password|token|secret|cookie|api.?key|bearer|授权码|密码|验证码|\d{11}/iu.test(d[key]))
      model[key]=d[key];
  }
  if(model.kind==='device'&&model.platform==='ios')model.name=model.marketingName||'iPhone';
  if(model.kind==='device'&&model.name===model.id)model.name='Android';
  model.name||=model.kind==='emulator'?model.id:model.platform;
  return model;
}

function catalog(service) {
  const file=join(dirname(service.dir),'device-catalog.sqlite');
  if(!lstatSync(file,{throwIfNoEntry:false})) {
    try {closeSync(openSync(file,'ax',0o600));}
    catch(error){if(error.code!=='EEXIST')throw error;}
  }
  if(!lstatSync(file).isFile())throw Error('设备清单路径无效');
  const db=new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS hardware(key TEXT PRIMARY KEY, model TEXT, owner TEXT);
      CREATE TABLE IF NOT EXISTS starting(key TEXT PRIMARY KEY, until INTEGER)`);
    return db;
  } catch(error){db.close();throw error;}
}

// Spawning an emulator returns before ADB sees the new transport. Reserve
// that stable AVD across projects until the first live scan or startup expiry.
export function reserveAvd(service,id,timeout) {
  const db=catalog(service);
  const now=Date.now(),until=now+timeout;
  try {
    const claim=db.prepare(`INSERT INTO starting(key,until) VALUES(?,?) ON CONFLICT(key)
      DO UPDATE SET until=excluded.until WHERE starting.until<=?`).run(id,until,now);
    if(!claim.changes)throw Error('模拟器正在启动');
  } finally {db.close();}
  return ()=>{
    const store=catalog(service);
    try {store.prepare('DELETE FROM starting WHERE key=? AND until=?').run(id,until);}
    finally {store.close();}
  };
}

// A simulator deletion is global. A late snapshot or a sleeping project's
// pending delete notification must not resurrect the deleted UDID.
export function retireSimulator(service,key) {
  const db=catalog(service);
  try {db.prepare('INSERT OR REPLACE INTO hardware(key) VALUES(?)').run(key);}
  finally {db.close();}
}

export function syncDevices(service,devices,issues=[],platform,{studioScanned=false}={}) {
  if(!service?.dir||!service.db||typeof service.projectDatabases!=='function')return;
  const {db}=service;
  // Xcode seeds a full set of powered-off models per installed runtime.
  // They are templates for adding a device, not project registrations.
  const virtual=new Map((devices??[]).filter(d=>d.kind==='simulator'||d.kind==='emulator')
    .map(d=>[d.platform+':'+d.id,d.state]));
  const activeIOS=key=>['Booted','Booting','Creating'].includes(virtual.get(key));
  const known=new Map();
  const remember=(row,folder,local=false)=>{
    let data;
    try {data=JSON.parse(row.model);} catch {return;}
    const model=modelOf(data);
    if(!model||row.key!==model.platform+':'+model.id)return;
    if(data.automatic&&((model.kind==='simulator'&&!activeIOS(row.key))||
        (model.kind==='emulator'&&!virtual.has(row.key)))) {
      if(local&&!row.managed)automatic.set(row.key,model);
      return;
    }
    const owner=model.kind==='simulator'&&row.managed===1?'shared-simulator':
      model.kind==='emulator' && row.managed===1 && /^TestLab_[a-f0-9]{32}$/.test(model.id)
      && /^[a-f0-9]{64}$/.test(folder) ? folder : null;
    if(!known.has(row.key)||owner)known.set(row.key,{model,owner});
  };
  const existing=new Set(),automatic=new Map();
  for(const row of db.prepare('SELECT key,model,managed FROM devices').all()){
    existing.add(row.key);
    remember(row,basename(service.dir),true);
  }
  // Read pre-upgrade device registrations once per service. Never open a
  // sibling for writes or wait on an in-flight migration in another project.
  let complete=true;
  if(!imported.has(service)) {
    try {
      service.projectDatabases((reader,_,file)=>{
        if(reader===db||!reader.prepare("SELECT 1 FROM sqlite_master WHERE name='devices' AND type='table'").get())return;
        for(const row of reader.prepare('SELECT key,model,managed FROM devices').all())remember(row,basename(dirname(file)));
      },{includeUnlisted:true,noWait:true});
    } catch(error) {
      if(![5,6].includes(error.errcode))throw error;
      complete=false;
    }
  }
  for(const d of devices??[]) {
    if(d.kind==='simulator'&&!activeIOS('ios:'+d.id))continue;
    if(platform&&d.platform!==platform)continue;
    if(d.kind==='device'&&d.state!=='device')continue;
    if(d.kind==='emulator'&&d.state==='offline'&&issues.some(i=>i.platform==='android'))continue;
    const model=modelOf(d);
    if(!model)continue;
    const key=d.platform+':'+d.id;
    if(!known.has(key))known.set(key,{model,owner:null});
  }
  let shared,published=false;
  try {
    const store=catalog(service);
    try {
      if(platform!=='ios') {
        const pending=store.prepare('SELECT key,until FROM starting').all();
        service.avdStarts=new Map();
        for(const {key,until} of pending) {
          if(until<=Date.now()||devices?.some(d=>d.kind==='emulator'&&d.id===key&&d.state==='device'))
            store.prepare('DELETE FROM starting WHERE key=? AND until=?').run(key,until);
          else service.avdStarts.set(key,until);
        }
      }
      const rows=store.prepare('SELECT key,model,owner FROM hardware').all();
      const indexed=new Map(rows.map(row=>[row.key,row]));
      const added=[...known].filter(([key,item])=>!indexed.has(key)||item.owner&&!indexed.get(key).owner&&indexed.get(key).model);
      if(added.length){
        store.exec('BEGIN IMMEDIATE');
        const add=store.prepare(`INSERT INTO hardware(key,model,owner) VALUES(?,?,?) ON CONFLICT(key)
          DO UPDATE SET owner=excluded.owner WHERE hardware.model IS NOT NULL AND hardware.owner IS NULL AND excluded.owner IS NOT NULL`);
        for(const [key,item] of added)add.run(key,JSON.stringify(item.model),item.owner);
        store.exec('COMMIT');
      }
      shared=added.length?store.prepare('SELECT key,model,owner FROM hardware').all():rows;
      published=true;
      if(complete)imported.add(service);
    } finally {store.close();}
  } catch(error) {
    if(![5,6].includes(error.errcode))throw error;
    // A refresh will retry the shared projection. Live connections remain
    // useful even if another process is momentarily publishing its inventory.
    shared=[...known].filter(([,row])=>row.model.kind!=='simulator')
      .map(([key,item])=>({key,model:JSON.stringify(item.model),owner:item.owner}));
  }
  const hidden=new Set(db.prepare("SELECT name FROM runtime_options WHERE name GLOB 'deviceHidden:*' AND value=1").all().map(row=>row.name));
  const androidOwners=new Map();
  for(const {key,model,owner} of shared) {
    if(!model||platform&&!key.startsWith(platform+':'))continue;
    const d=modelOf(JSON.parse(model));
    if(!d||key!==d.platform+':'+d.id)continue;
    if(owner&&d.kind==='emulator'&&/^[a-f0-9]{64}$/.test(owner)&&/^TestLab_[a-f0-9]{32}$/.test(d.id))
      androidOwners.set(d.id,join(dirname(service.dir),owner));
    if(d.kind==='simulator') {
      // A peer's managed simulator may be shared without transferring
      // ownership. Presence in yesterday's hardware table is not enough.
      if(!activeIOS(key)&&!(owner==='shared-simulator'&&virtual.has(key)))continue;
      automatic.delete(key);
    }
    if(d.kind==='emulator') {
      if(!owner&&!virtual.has(key))continue;
      automatic.delete(key);
    }
    if(existing.has(key)||hidden.has(hiddenKey(key)))continue;
    mutation(db,'register').run(key,JSON.stringify({...d,automatic:true}),0);
  }
  // Reconcile only automatic rows after a successful probe of their platform.
  // ADB alone cannot distinguish an offline AVD from a deleted one.
  if(devices&&complete&&published) {
    for(const [key,d] of automatic) {
      if((platform&&d.platform!==platform)||issues.some(i=>i.platform===d.platform))continue;
      if(d.platform==='android'&&(!studioScanned||service.avdStarts?.has(d.id)))continue;
      if(!service.simulatorStarts?.has(key))
        mutation(db,'unregisterSimulator').run(key,d.platform,d.id,d.kind);
    }
  }
  return androidOwners;
}
