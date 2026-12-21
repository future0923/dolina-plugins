// Local settings and one explicitly armed device per project daemon. The
// proxy has no access to the run database, project code, or user credentials.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {isIPv4} from 'node:net';
import {join} from 'node:path';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {bundledBinary} from './writer.mjs';

const name=(s,key)=>join(s.dir,'proxy-'+createHash('sha256').update(JSON.stringify([s.team?.scope,key])).digest('hex')+'.json');
function keyOf({platform,id}){
  if(!['ios','android'].includes(platform)||typeof id!=='string'||!id.trim())throw Error('请指定测试设备');
  return platform+':'+id;
}
function saved(s,key){try{return JSON.parse(readFileSync(name(s,key),'utf8'));}catch{return null;}}
export function checkScope(s){
  const n=s.network;
  if(n&&n.scope!==s.team?.scope)stop(s,n);
}
function active(s,key){checkScope(s);return s.network?.key===key?s.network:null;}
export function proxyTag(s,key,serial){
  const n=active(s,key);
  if(n){
    if(serial)n.serial=serial;
    return n.connected?'connected':'waiting';
  }
  return saved(s,key)?'off':undefined;
}
export function status(s,options){
  const key=keyOf(options),n=active(s,key);
  return {state:proxyTag(s,key)??'unconfigured',port:8879,fingerprint:n?.fingerprint,
    tlsError:!!n?.tlsFailure,tlsFailure:n?.tlsFailure,recording:!!n?.run,settings:saved(s,key)};
}
function stop(s,n){
  if(s.network!==n)return;
  clearTimeout(n.timer);
  s.network=null;
  if(n.run) n.notify('disconnected');
  n.child.stdin.end();
  n.child.kill();
  s.changes.emit('finished');
}
export async function configure(s,options,gesture){
  if(gesture!==true)throw Error('请在设备菜单确认网络采集');
  checkScope(s);
  const {action,bind,peer,domains}=options,key=keyOf(options);
  if(action==='stop'){
    const n=active(s,key);if(n)stop(s,n);
    return status(s,options);
  }
  if(action!=='start'||!s.db.prepare('SELECT 1 FROM devices WHERE key=?').get(key))throw Error('请先登记测试设备');
  if(s.network)throw Error('已有代理正在运行，请先停止原设备的采集');
  if(![bind,peer].every(ip=>typeof ip==='string'&&isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip)))throw Error('请填写电脑和设备的局域网 IPv4 地址');
  if(typeof domains!=='string'||domains.length>2048)throw Error('请填写测试域名');
  const hosts=[...new Set(domains.toLowerCase().split(/[,，]/).map(x=>x.trim()))];
  if(hosts.length>16||hosts.some(h=>h.length>253||!h.includes('.')||isIPv4(h)||h==='check.testlab.test'||
    h.split('.').some(x=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)))) throw Error('仅接受完整测试域名，不能包含通配符、协议或路径');
  const child=spawn(bundledBinary('capture'),[],{cwd:s.dir,env:{},stdio:['pipe','pipe','ignore']});
  const n=s.network={key,scope:s.team?.scope,serial:options.id,platform:options.platform,child,epoch:0};
  child.stdin.on('error',()=>{});
  const lines=createInterface({input:child.stdout});
  try{
    await new Promise((resolve,reject)=>{
      const fail=()=>{reject(Error('代理启动失败，请检查电脑 IP 和端口 8879'));stop(s,n);};
      n.timer=setTimeout(fail,9000);
      child.once('error',fail);child.once('close',fail);
      lines.on('line',line=>{
        if(s.network!==n||line.length>8192)return;
        let e;try{e=JSON.parse(line);}catch{return;}
        if(e.event==='ready'){
          clearTimeout(n.timer);n.fingerprint=e.fingerprint;resolve();return;
        }
        if(e.event==='connected'&&(!n.connected||n.tlsFailure)){
          n.connected=true;n.tlsFailure=undefined;n.notify?.('connected');
        }
        // A late handshake must not blame a subsequent run. Report only a
        // bounded reason and the endpoint type, never raw TLS or request data.
        if(e.event==='tls_error'&&e.epoch===(n.run?n.epoch:0)){
          const reason=['unknown_ca','expired','certificate_rejected','timeout'].includes(e.reason)?e.reason:'handshake';
          const endpoint=e.check?'check':'app';
          if(n.tlsFailure?.reason!==reason||n.tlsFailure?.endpoint!==endpoint){
            n.tlsFailure={reason,endpoint};n.connected=false;n.notify?.('tls_error');
          }
        }
        if(e.event==='http'&&n.run&&e.epoch===n.epoch&&n.scope===s.team?.scope){
          const {epoch,event,...data}=e;
          if(n.count++<500)record(s,n,{kind:'network.request',platform:n.platform,data});
          else if(n.count===501)n.notify('truncated');
        }
      });
      child.stdin.write(JSON.stringify({bind,peer,hosts})+'\n');
    });
    if(n.scope!==s.team?.scope||n!==s.network)throw Error('设备或团队已切换');
    const file=name(s,key);
    writeFileSync(file+'.tmp',JSON.stringify({bind,peer,domains:hosts.join(',')}),{mode:0o600});
    renameSync(file+'.tmp',file);
    // No permanent listener. The relay also exits immediately on parent EOF.
    n.timer=setTimeout(()=>stop(s,n),2*3600000);n.timer.unref();
    return status(s,options);
  }catch(err){stop(s,n);throw err;}
}

// A capture failure must not take down the runner or change an assertion.
function record(s,n,event){
  try{s.append(n.run,event);}
  catch{n.run=null;n.notify=null;stop(s,n);}
}
export function beginCapture(s,run,ids,scope){
  checkScope(s);
  const n=s.network;
  if(!n||n.run||!n.fingerprint||n.scope!==scope||s.team?.scope!==scope||!ids.includes(n.platform+':'+n.serial))return;
  n.run=run;n.count=0;n.epoch++;
  n.notify=state=>record(s,n,{kind:'network.state',state,platform:n.platform,...(state==='tls_error'&&{tlsFailure:n.tlsFailure})});
  if(n.tlsFailure?.endpoint==='app')n.tlsFailure=undefined;
  n.notify(n.tlsFailure?'tls_error':n.connected?'connected':'waiting');
  if(n.run)n.child.stdin.write(n.epoch+'\n');
}
export function endCapture(s,run){
  const n=s.network;
  if(!n||n.run!==run)return;
  n.child.stdin.write('0\n');n.run=null;n.notify=null;
}

// Resolve by request START, even if the response arrived during another
// step. Ambiguous concurrent cases stay at run level, never guess a match.
export function correlate(cases,events){
  if(!events.length)return;
  const net={state:'waiting',requests:[],failures:0};
  for(const event of events){
    net.platform=event.platform;
    if(event.kind==='network.state'){
      if(event.tlsFailure)net.lastTlsFailure=event.tlsFailure;
      if(event.state==='truncated')net.truncated=true;else net.state=event.state;
      continue;
    }
    const data=event.data;
    if(net.state==='waiting')net.state='observed';
    const id=String(net.requests.length+1);
    const item={...data,id,source:'device',association:'run'};
    net.requests.push(item);
    if(!data.status||data.status>=400)net.failures++;
    const candidates=[];
    for(const c of cases.values())if(c.project===event.platform){
      for(const [attempt,a] of c.attempts.entries()){
        if(!(a.atMs<=data.at&&data.at<a.atMs+a.durationMs))continue;
        const steps=a.steps.filter(s=>s.category==='test.step'&&s.atMs<=data.at&&data.at<s.atMs+s.durationMs);
        const leaves=steps.filter(s=>!steps.some(t=>t.parentId===s.stepId));
        candidates.push({caseId:c.caseId,attempt,step:leaves.length===1?leaves[0]:null});
      }
    }
    if(candidates.length!==1)continue;
    const {caseId,attempt,step}=candidates[0];
    Object.assign(item,{caseId,attempt,association:'case'});
    if(!step)continue;
    Object.assign(item,{stepId:step.stepId,association:'time'});
    (step.evidence??=[]).push({kind:'http',data:item});
  }
  return net;
}
// Keep the per-step evidence used by the report without duplicating all
// request details in the MCP response. Unmatched traffic stays queryable.
export function reportView(report){
  if(!report.network)return report;
  const {requests,...summary}=report.network;
  return {...report,network:{...summary,total:requests.length}};
}
export function queryNetwork(s,{runId,id,caseId,stepId,attempt,offset=0},detail=false){
  const row=s.row(runId);
  if(JSON.parse(row.params).team?.scope!==s.team?.scope)throw Error('RUN_NOT_FOUND');
  const net=s.report(runId).network;
  const rows=(net?.requests??[]).filter(x=>(caseId===undefined||x.caseId===caseId)&&(stepId===undefined||x.stepId===stepId)&&(attempt===undefined||x.attempt===attempt));
  if(detail){const row=rows.find(x=>x.id===id);if(!row)throw Error('REQUEST_NOT_FOUND');return row;}
  if(!Number.isInteger(offset)||offset<0)throw Error('无效的分页位置');
  return {state:net?.state??'off',lastTlsFailure:net?.lastTlsFailure,total:rows.length,truncated:net?.truncated,requests:rows.slice(offset,offset+50).map(({request,response,...x})=>x)};
}
