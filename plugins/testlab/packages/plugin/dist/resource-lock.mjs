// A daemon can die before its detached runner and forked workers. Each process
// pins the same generation with a real SQLite read transaction. An exclusive
// takeover both proves there are no readers and invalidates late forks.
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,join,relative,isAbsolute,sep} from 'node:path';

const hash=value=>createHash('sha256').update(value).digest('hex');
const busy=()=>Error('REUSE_BUSY · 测试工程正在运行或修改，请待释放后重新核对');
const unconfirmed=()=>Error('REUSE_UNCONFIRMED · 测试工程修改中断，请核对共享文件和各调用处，保留并发修改，确认整组完成或回退后再运行');

function open(path,exclusive=false){
  const db=new DatabaseSync(path);
  try {
    if(exclusive)db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    else db.exec('PRAGMA busy_timeout=100; BEGIN');
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='lease'").get()){
      if(!exclusive)db.exec('ROLLBACK; BEGIN EXCLUSIVE');
      db.exec('CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, pending TEXT)');
      db.prepare('INSERT OR IGNORE INTO lease VALUES(1,?,NULL)').run(randomUUID());
      db.exec('COMMIT; BEGIN');
    }
    const {epoch,pending}=db.prepare('SELECT epoch,pending FROM lease WHERE id=1').get();
    return {db,epoch,pending};
  }catch(error){db.close();throw error;}
}

// Called under the existing account / data lock, before any API or mobile
// operation can claim it. The extra database is needed because mobile recovery
// markers must still be writable while the service holds the original lock.
export function advanceData(path){
  const {db}=open(path,true);
  try {
    const epoch=randomUUID();
    db.prepare('UPDATE lease SET epoch=?').run(epoch);
    db.exec('COMMIT');
    return {path,epoch};
  }finally{db.close();}
}

export function pin({path,epoch}){
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('BEGIN');
    if(db.prepare('SELECT epoch FROM lease WHERE id=1').get()?.epoch!==epoch)
      throw Error('RESOURCE_EXPIRED · 资源已交接，停止旧任务');
    return db;
  }catch(error){db.close();throw error;}
}

// A crash can release a writer between two renames. Only accept a complete
// pre-image or post-image. Never execute paths or replay edits from the record.
function verify(root,pending){
  if(pending===null)return;
  try {
    const changes=JSON.parse(pending);
    if(!Array.isArray(changes)||(changes.length!==1&&changes.length<3)||changes.length>17)throw Error();
    let before=true,after=true;
    for(const change of changes){
      const path=join(root,change.file),rel=relative(root,path);
      if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw Error();
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(stat&&(!stat.isFile()||stat.nlink!==1||stat.size>512*1024||realpathSync(path)!==path))throw Error();
      const actual=stat?hash(readFileSync(path)):null;
      before &&= actual===change.before;
      after &&= actual===change.after;
    }
    if(before||after)return;
  }catch{}
  throw unconfirmed();
}

function suite(service,tests,write){
  const root=realpathSync(tests);
  const dir=join(dirname(service.dir),'suite-locks');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const path=join(dir,hash(root)+'.sqlite');
  let lease;
  try{
    lease=open(path,write);
    if(lease.pending!==null){
      // Recheck under the writer lock and retire the journal exactly once.
      // A later unrelated edit must not invalidate an already resolved set.
      if(!write){
        lease.db.exec('ROLLBACK; BEGIN EXCLUSIVE');
        lease.pending=lease.db.prepare('SELECT pending FROM lease WHERE id=1').get().pending;
      }
      verify(root,lease.pending);
      lease.db.exec('UPDATE lease SET pending=NULL; COMMIT; BEGIN');
      const current=lease.db.prepare('SELECT epoch,pending FROM lease WHERE id=1').get();
      if(current.pending!==null)throw unconfirmed();
      lease.epoch=current.epoch;
    }
    return {...lease,path,root};
  }catch(error){
    lease?.db.close();
    if(error.errcode===5)throw busy();
    throw error;
  }
}

export function readSuiteLease(service,tests){
  const {db,path,epoch,root}=suite(service,tests,false);
  return {ticket:{path,epoch},root,close:()=>db.close()};
}

export function editSuite(service,work){
  const {db,root}=suite(service,service.tests,true);
  try{
    return work(root,changes=>{
      db.prepare('UPDATE lease SET epoch=?,pending=?').run(randomUUID(),JSON.stringify(changes));
      db.exec('COMMIT');
      const clear=()=>db.exec('UPDATE lease SET pending=NULL');
      return {rolledBack:clear,complete(){verify(root,JSON.stringify(changes));clear();}};
    });
  }finally{db.close();}
}
