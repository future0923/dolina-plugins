import {randomUUID,createHash} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createInterface} from 'node:readline';
import {setTimeout as wait} from 'node:timers/promises';
import {trackApp} from './readiness.mjs';
import {lockDevice} from './device-lock.mjs';
import {deviceList} from './devices.mjs';
import {syncDevices} from './device-catalog.mjs';
import {simulatorReady} from './fleet.mjs';
import {resolveSource} from './source-config.mjs';
import {detectXcodeTool,toolEnv} from './xcode-tools.mjs';
import {toolchain,diagnosis,verifiedTrial,knownIssue,rememberBuild,classifyBuild} from './build-history.mjs';

const run=promisify(execFile);
const command=async (bin,args,signal,timeout=15000)=>
  (await run(bin,args,{signal,timeout,env:toolEnv()})).stdout.trim();
const sim=(args,signal,timeout)=>command('/usr/bin/xcrun',['simctl',...args],signal,timeout);

export async function registeredSimulators(service) {
  const {devices,issues}=await deviceList({simulatorPlatforms:['ios']});
  syncDevices(service,devices,issues,'ios');
  const registered=new Set(service.db.prepare('SELECT * FROM devices ORDER BY rowid').all().map(row=>row.key));
  return devices.filter(item=>registered.has('ios:'+item.id));
}

export async function bootSimulator(item,signal) {
  if(item.state==='Shutdown')await sim(['boot',item.id],signal);
  await sim(['bootstatus',item.id,'-b'],signal,180000);
  for(let i=0;i<40;i++) {
    if(await simulatorReady(item))return;
    await wait(500,null,{signal});
  }
  throw Error('SIMULATOR_TIMEOUT · 系统尚未就绪，请检查模拟器后重试');
}

async function installed(device,receipt,signal) {
  try {
    const app=await sim(['get_app_container',device,receipt.appId,'app'],signal);
    const exe=await command('/usr/bin/plutil',['-extract','CFBundleExecutable','raw','-o','-',join(app,'Info.plist')],signal);
    if(!exe||basename(exe)!==exe)return false;
    const hash=createHash('sha256');
    for await(const chunk of createReadStream(join(app,exe),{signal}))hash.update(chunk);
    return hash.digest('hex')===receipt.sha256;
  } catch { return false; }
}

// One process group owns the checkout, compiler and installation. Wait for it
// to exit before releasing the same cross-project lease used by regression.
async function build(service,job,source,tool) {
  const output=await mkdtemp(join(service.dir,'prepare-'));
  const {signal}=job.controller;
  try {
    const file=join(output,'plan.json');
    await writeFile(file,JSON.stringify({source,output,prepareOnly:true,xcodeTool:tool}),{mode:0o600});
    signal.throwIfAborted();
    const child=spawn(process.execPath,[fileURLToPath(new URL('./source-run.mjs',import.meta.url)),file],{
      cwd:output,detached:true,stdio:['ignore','ignore','pipe','pipe'],
      env:{...toolEnv(),TESTLAB_IOS_UDID:job.device}
    });
    let failure='',tail='',kill;
    const terminate=()=>{
      if(!child.pid)return;
      const stop=s=>{try{process.kill(-child.pid,s);}catch{}};
      stop('SIGTERM');
      kill=setTimeout(()=>stop('SIGKILL'),4000);
    };
    signal.addEventListener('abort',terminate,{once:true});
    child.stderr.setEncoding('utf8').on('data',data=>{tail=(tail+data).slice(-1200);});
    createInterface({input:child.stdio[3]}).on('line',line=>{
      try {
        const event=JSON.parse(line);
        if(event.kind==='run.phase'){job.phase=event.phase;job.detail=event.title;}
        if(['source.plan','source.diagnosis'].includes(event.kind)) {
          job.evidence=event.evidence;
          job.appId=event.appId;
          if(service.tests===job.tests)trackApp(service,job.owner,'ios',job.device,event.appId);
        }
        if(event.kind==='runner.error')failure=event.message;
      } catch {}
    });
    try {
      const code=await new Promise((resolve,reject)=>child.once('error',reject).once('close',resolve));
      signal.throwIfAborted();
      if(code!==0)throw Error(failure||tail||'构建进程异常退出');
      return JSON.parse(await readFile(join(output,'source.json'),'utf8')).builds[0];
    } finally {clearTimeout(kill);signal.removeEventListener('abort',terminate);}
  } finally {await rm(output,{recursive:true,force:true});}
}

async function prepare(service,job,source,key) {
  const {signal}=job.controller;
  const release=lockDevice(service,'ios',job.device);
  try {
    const spec=source.platforms.ios;
    if(spec.physical) {
      const entry=service.db.prepare('SELECT model FROM devices WHERE key=?').get('ios:'+job.device);
      if(!entry||JSON.parse(entry.model).kind!=='device'||!(await deviceList({platforms:['ios']})).devices.some(d=>d.id===job.device&&d.platform==='ios'&&d.kind==='device'&&d.state==='device'))
        throw Error('IPHONE_OFFLINE · 请先连接、解锁并登记指定的 iPhone');
    } else {
      const item=(await registeredSimulators(service)).find(s=>s.id===job.device);
      if(!item)throw Error('SIMULATOR_REQUIRED · 请从已登记的 iOS 模拟器中选择');
      job.phase='booting';
      await bootSimulator(item,signal);
    }
    service.workspaceInventory=undefined;
    const cache=join(service.dir,'ios-'+key+'.json');
    let previous;
    try {previous=JSON.parse(await readFile(cache,'utf8'));} catch {}
    if(!spec.physical && previous?.commit===spec.commit && await installed(job.device,previous,signal)) {
      job.receipt=previous;
      job.reused=true;
    } else {
      job.phase='building';
      const tool=spec.autoIOS?await detectXcodeTool(service):null;
      try {
        spec.useActiveArch=verifiedTrial(service,spec,job.target,job.version);
        job.receipt=await build(service,job,source,tool);
      } catch(error) {
        const code=classifyBuild(error.message)??'build_error';
        if(code && !signal.aborted) {
          job.code=code;
          try {rememberBuild(service,spec,job.target,job.version,code,job.evidence?.scheme,job.evidence);}catch{}
        }
        throw error;
      }
      try {rememberBuild(service,spec,job.target,job.version,'installed',job.receipt.scheme,job.evidence);}catch{}
      await writeFile(cache,JSON.stringify(job.receipt),{mode:0o600});
    }
    signal.throwIfAborted();
    trackApp(service,job.owner,'ios',job.device,job.receipt.appId);
    job.phase='ready';
    job.detail=job.reused?'已核验并复用安装包':'安装校验已完成';
  } finally {release();}
}

const terminal=job=>['ready','failed','cancelled'].includes(job.phase);
function result(job) {
  const {id,phase,device,detail,receipt,reused,error}=job;
  return {id,phase,device,detail,receipt,reused,error,code:job.code,appId:job.appId,evidence:job.evidence,
    ...(job.code&&{recommendation:diagnosis(job.code,job.evidence,job.target)}),
    ...(phase==='failed'&&job.appId&&{installationProbe:{name:'app_check',arguments:{platform:'ios',app:job.appId}}}),
    ...(!terminal(job)&&{next:{name:'app_prepare_status',arguments:{id,waitMs:15000}}}),
    ...(phase==='ready'&&{next:{name:'explore_start',arguments:{platform:'ios',device,app:receipt.appId}}})};
}
export function startPreparation(service,args,owner,project) {
  const {device,scheme,app,revision}=args;
  if(typeof device!=='string'|| !/^[A-Fa-f0-9-]{20,48}$/.test(device))throw Error('请选择已登记的 iOS 设备');
  if(scheme!==undefined && (typeof scheme!=='string'|| !scheme.trim() || scheme.length>200 || /[\r\n\0]/.test(scheme)))throw Error('Scheme 无效');
  const info=service.inspect(true,project);
  const name=app??(info.sourceApps.length===1?info.sourceApps[0]:undefined);
  if(!name)throw Error('请从 project_inspect.sourceApps 选择应用');
  const source=resolveSource(service.project,{app:name,revision},['ios'],service.sourceDirectory(),info.tests,service.locatedSources(project,['ios']),service.targets());
  if(scheme && !source.platforms.ios.autoIOS)throw Error('已配置构建命令，请使用其指定的 Scheme');
  if(scheme)source.platforms.ios.scheme=scheme;
  if(args.physical===true) {
    if(!source.platforms.ios.autoIOS)throw Error('请使用设备页安装已签名的真机包');
    source.platforms.ios.physical=true;
  }
  const version=toolchain();
  const target=args.physical?'iphone':'simulator';
  const key=createHash('sha256').update(JSON.stringify([service.tests,device,source,version])).digest('hex');
  const current=service.preparation;
  if(current&&!terminal(current)) {
    if(current.key===key && current.owner===owner && current.tests===service.tests)return result(current);
    throw Error('APP_PREPARING · 此项目已有应用正在准备');
  }
  const issue=knownIssue(service,source.platforms.ios,target,version);
  if(issue && args.retry!==true) return {phase:'blocked',code:'KNOWN_SIMULATOR_CONFLICT',detail:issue,retry:'确认需要复验时传 retry:true'};
  const job={key,owner,target,version,id:randomUUID(),device,phase:'checking',controller:new AbortController(),tests:service.tests};
  service.preparation=job;
  const timer=setTimeout(()=>job.controller.abort(Error('构建超时')),20*60*1000);
  job.done=prepare(service,job,source,key).catch(error=>{
    job.phase=job.controller.signal.aborted?'cancelled':'failed';
    job.error=(job.controller.signal.reason?.message||error.message).slice(-2500);
  }).finally(()=>{clearTimeout(timer);service.changes.emit('finished');});
  return result(job);
}
export async function preparationStatus(service,{id,waitMs=0},owner,cancel=false) {
  const job=service.preparation;
  if(!job||job.id!==id||job.owner!==owner||job.tests!==service.tests)throw Error('找不到当前对话的准备任务');
  if(!Number.isInteger(waitMs)||waitMs<0||waitMs>25000)throw Error('waitMs 必须在 0 到 25000 之间');
  if(cancel&&!terminal(job))job.controller.abort(Error('用户取消了应用准备'));
  if(!terminal(job)&&waitMs)await Promise.race([job.done,wait(waitMs,null,{ref:false})]);
  return result(job);
}
export const preparing=service=>!!service.preparation&&!terminal(service.preparation);
