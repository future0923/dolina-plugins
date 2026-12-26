import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// Only emulate daemon ownership. No device interactions are simulated here.
export function stageDeviceStub(data) {
  const lock = readFileSync(new URL('../packages/plugin/dist/agent-device-lock.json',import.meta.url));
  const marker = createHash('sha256').update(lock).digest('hex');
  const id='install-'+randomUUID();
  const dir=join(data,'agent-device');
  const pkg=join(dir,id,'node_modules','agent-device');
  const entry=join(pkg,'dist','src','index.js');
  mkdirSync(join(pkg,'dist','src'),{recursive:true});
  writeFileSync(join(pkg,'package.json'),JSON.stringify({type:'module',version:JSON.parse(lock).packages[''].dependencies['agent-device']}));
  writeFileSync(entry,`export const ensureDaemon=async()=>({started:true,daemon:{pid:process.pid}}),
    stopDaemon=async()=>({stopped:true,mode:'graceful',cleanupConfidence:'known',
      providerReleases:{status:'completed',pending:[]},claimsOrphaned:[],claimsSuperseded:[],claimsUnattributable:[]});`);
  writeFileSync(join(dir,marker),id);
  return entry;
}
