import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {delimiter,dirname,isAbsolute,join} from 'node:path';
import {homedir} from 'node:os';
import {readFileSync,existsSync} from 'node:fs';
import {mkdtemp,rename,rm,writeFile} from 'node:fs/promises';

const execute = promisify(execFile);
const lock = readFileSync(new URL('./xcodebuildmcp-lock.json',import.meta.url));
const {name,dependencies} = JSON.parse(lock).packages[''];
const home = service => join(dirname(service.dir),'xcodebuildmcp-'+dependencies.xcodebuildmcp);
const privateBin = root => join(root,'node_modules','.bin','xcodebuildmcp');

export function toolEnv(env=process.env) {
  const keys=['HOME','TMPDIR','PATH','USER','LOGNAME','LANG','LC_ALL','DEVELOPER_DIR','SDKROOT'];
  return {...Object.fromEntries(keys.filter(k=>env[k]).map(k=>[k,env[k]])),
    PATH:[dirname(process.execPath),...(env.PATH||'').split(delimiter).filter(isAbsolute),'/usr/bin','/bin','/opt/homebrew/bin','/usr/local/bin'].join(delimiter),
    XCODEBUILDMCP_SENTRY_DISABLED:'true'};
}
async function version(path,cwd) {
  const {stdout}=await execute(path,['--version'],{cwd,env:toolEnv(),timeout:5000,maxBuffer:4096});
  return stdout.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
}
export async function detectXcodeTool(service, paths) {
  const privatePath=privateBin(home(service));
  const bins=paths??[...new Set([...toolEnv().PATH.split(delimiter),join(homedir(),'.local','bin'),join(homedir(),'.npm-global','bin')])]
    .map(dir=>join(dir,'xcodebuildmcp')).concat(privatePath);
  for(const path of bins) {
    if (!isAbsolute(path) || !existsSync(path)) continue;
    try {
      const found=await version(path,dirname(service.dir));
      if(found) return {path,version:found,origin:path===privatePath?'plugin':'system'};
    } catch {}
  }
  return null;
}

// Only a click in the host's Environment panel can reach the installer.
// Never accept package names, registries, or install locations from an agent.
export async function installXcodeTool(service,signal) {
  if(await detectXcodeTool(service)) return;
  const dest=home(service);
  const cwd=await mkdtemp(dest+'.stage-');
  try {
    await writeFile(join(cwd,'package.json'),JSON.stringify({name,private:true,dependencies}));
    await writeFile(join(cwd,'package-lock.json'),lock);
    await execute('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org'],
      {cwd,signal,timeout:180000,env:toolEnv()});
    if(await version(privateBin(cwd),cwd)!==dependencies.xcodebuildmcp) throw Error('安装校验失败');
    signal.throwIfAborted();
    try { await rename(cwd,dest); }
    catch(error) { if(!await detectXcodeTool(service))throw error; }
  } finally { await rm(cwd,{force:true,recursive:true}); }
}

export async function schemesFor(path,tool,run) {
  const workspace=path.endsWith('.xcworkspace');
  if(tool) {
    try {
      const result=JSON.parse(await run(tool.path,['project-discovery','list-schemes',
        workspace?'--workspace-path':'--project-path',path,'--output','json']));
      if(!result.didError && Array.isArray(result.data?.schemes) && result.data.schemes.length)
        return {schemes:result.data.schemes,provider:'XcodeBuildMCP '+tool.version};
    } catch { /* Older CLIs may not support structured output. */ }
  }
  const data=JSON.parse(await run('/usr/bin/xcodebuild',[workspace?'-workspace':'-project',path,'-list','-json']));
  return {schemes:(data.workspace??data.project)?.schemes??[],provider:'xcodebuild'};
}
