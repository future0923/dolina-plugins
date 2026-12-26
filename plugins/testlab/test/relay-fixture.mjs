import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

export function isolatedRelayEnv(root,data) {
  const env={PATH:process.env.PATH,HOME:root,TMPDIR:root,DOLINA_DATA_DIR:data,DOLINA_NO_KEYCHAIN:'1'};
  if(process.platform==='win32')Object.assign(env,{
    SystemRoot:process.env.SystemRoot,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,TEMP:root,TMP:root,
  });
  return env;
}

// The relay can exit before its detached server. A named pipe has no
// reliable filesystem entry, and connecting to poll it resets the idle
// deadline. These fresh fixture databases use the JS writer, which holds
// an immediate transaction for its entire lifetime. Never write a row.
export async function waitForRelayExit({dir,socketPath}) {
  const file=join(dir,'daemon.lock.sqlite');
  const deadline=Date.now()+10000;
  while(Date.now()<deadline){
    if(process.platform==='win32'||!existsSync(socketPath)){
      if(!existsSync(file))return;
      const db=new DatabaseSync(file);
      try{
        db.exec('BEGIN IMMEDIATE; ROLLBACK');
        return;
      }catch(error){
        if(error.errcode!==5)throw error;
      }finally{db.close();}
    }
    await delay(50);
  }
  throw Error('Test Lab fixture did not release the writer lock');
}
