import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';

// All projects in the installation arbitrate the same device identity. SQLite
// releases this exclusive transaction when the owning process exits.
export function lockDevice(service, platform, serial) {
  const dir=join(dirname(service.dir),'device-locks');mkdirSync(dir,{recursive:true,mode:0o700});
  const key=createHash('sha256').update(`${platform}:${serial}`).digest('hex');
  const db=new DatabaseSync(join(dir, key+'.sqlite'));
  try {db.exec('BEGIN IMMEDIATE');} catch(e) {db.close();if(e.errcode===5)throw Object.assign(Error('设备已被占用'),{code:'DEVICE_BUSY'});throw e;}
  return ()=>db.close();
}
