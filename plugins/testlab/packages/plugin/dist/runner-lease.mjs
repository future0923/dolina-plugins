// Node's --import runs before the config, and is inherited by Playwright fork().
import {pin} from './resource-lock.mjs';
const {owner,tickets,operationScope}=JSON.parse(process.env.TESTLAB_RUN_LEASE);
const locks=tickets.map(pin);
process.kill(owner,0);
process.once('exit',()=>{for(const db of locks)db.close();});

// A Playwright worker can reuse evaluated imports across multiple cases.
// Preserve that worker's module set, separately from per-case method hits.
if(process.env.PW_TEST_SOURCE_TRANSFORM){
  const modules=new Map();
  let overflow=false;
  globalThis.__dolinaTestLabLoad=(key,digest)=>{
    if(typeof key!=='string'||typeof digest!=='string'||!(/^[a-f0-9]{64}$/.test(key)&&/^[a-f0-9]{64}$/.test(digest)))return;
    if(!modules.has(key)&&modules.size>=512){overflow=true;return;}
    modules.set(key,modules.has(key)&&modules.get(key)!==digest?null:digest);
  };
  globalThis.__dolinaTestLabLoaded=()=>JSON.stringify({modules:Object.fromEntries(modules),overflow});
}

if(operationScope){
  const {installApiOperations}=await import('./api-operation.mjs');
  installApiOperations(owner,operationScope);
}
