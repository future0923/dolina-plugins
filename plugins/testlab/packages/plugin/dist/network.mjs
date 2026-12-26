// Local settings and one explicitly armed device per project daemon. The
// proxy has no access to the run database, project code, or user credentials.
import {execFile,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {isIPv4} from 'node:net';
import {join} from 'node:path';
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {bundledBinary} from './writer.mjs';

import {networkInterfaces,tmpdir} from 'node:os';
import {lookup} from 'node:dns/promises';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {promisify} from 'node:util';
import {adb} from './devices.mjs';
import {readEnvironments} from './http.mjs';

const run=promisify(execFile);
const privateIP=ip=>typeof ip==='string'&&isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const bits=ip=>ip.split('.').reduce((n,b)=>(n<<8)|Number(b),0);
function matches({address,netmask},peer) {
  return privateIP(peer)&&address!==peer&&((bits(address)^bits(peer))&bits(netmask))===0;
}
export function interfaces(all=networkInterfaces()){
  return Object.entries(all).flatMap(([name,list])=>(list??[])
    .filter(x=>!x.internal&&privateIP(x.address)&&isIPv4(x.netmask)&&bits(x.netmask)!==0)
    .map(({address,netmask})=>({name,address,netmask})))
    .sort((a,b)=>(bits(b.netmask)>>>0)-(bits(a.netmask)>>>0));
}
export async function projectDomain(project){
  try {
    const entries=await readEnvironments(project);
    const choices=Object.keys(entries).filter(k=>/^[\w.-]{1,64}$/.test(k)&&!/(prod|live|release)/i.test(k)).flatMap(environment=>{
      const url=URL.parse(entries[environment]?.baseURL);
      if(!url||!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||
        !url.hostname.includes('.')||isIPv4(url.hostname)||url.hostname==='check.testlab.test')return [];
      return [{environment,domains:url.hostname}];
    });
    if(choices.length===1)return choices[0];
  }catch{}
  return {};
}
async function labelCards(cards){
  if(process.platform!=='darwin'||!cards.length)return;
  try{
    const {stdout}=await run('/usr/sbin/networksetup',['-listallhardwareports'],{timeout:1000,maxBuffer:65536});
    for(const [,port,name] of stdout.matchAll(/^Hardware Port: (.+)\nDevice: (\S+)/gm)){
      for(const card of cards)if(card.name===name)card.name=port;
    }
  }catch{} // The interface name is also usable without the system label.
}
async function phoneIP({platform,id},cards) {
  const options={timeout:4000,maxBuffer:1024*1024};
  if(platform==='android'){
    const {stdout}=await run(adb,['-s',id,'shell','ip','-4','addr','show','wlan0'],options);
    const addresses=[...stdout.matchAll(/\binet\s+([\d.]+)\//g)].map(m=>m[1]).filter(privateIP);
    return addresses.length===1?addresses[0]:undefined;
  }
  const dir=await mkdtemp(join(tmpdir(),'tl-wifi-'));
  try{
    const file=join(dir,'devices.json');
    await run('/usr/bin/xcrun',['devicectl','list','devices','--timeout','3','--json-output',file],options);
    const {result}=JSON.parse(await readFile(file,'utf8'));
    const info=result.devices.find(d=>d.hardwareProperties?.udid===id&&d.hardwareProperties?.reality==='physical')?.connectionProperties;
    if(info?.pairingState!=='paired')return;
    const host=info.localHostnames?.find(h=>/^[a-z0-9-]{1,63}\.local\.?$/i.test(h));
    if(!host)return;
    let timer;
    try {
      const found=await Promise.race([lookup(host,{family:4,all:true}),new Promise(resolve=>{timer=setTimeout(()=>resolve([]),1200);})]);
      const ips=new Set(found.map(x=>x.address).filter(ip=>cards.some(c=>matches(c,ip))));
      if(ips.size===1)return [...ips][0];
    } finally {clearTimeout(timer);}
  } finally {await rm(dir,{recursive:true,force:true});}
}
export function suggestions(cards,detected,settings){
  const peer=detected||settings?.peer;
  const previous=cards.find(c=>c.address===settings?.bind);
  const bind=(previous&&matches(previous,peer)?previous:cards.find(c=>matches(c,peer))??previous??cards[0])?.address;
  const changed=!!settings&&!(settings.bind==='127.0.0.1'&&settings.peer==='127.0.0.1')&&
    (!previous||!matches(previous,peer)||peer!==settings.peer);
  return {cards,bind,peer,detected:!!detected,changed};
}
export async function discoverNetwork(s,device){
  const key=keyOf(device),scope=s.team?.scope,project=s.tests;
  const registered=()=>s.db.prepare('SELECT model FROM devices WHERE key=?').get(key);
  const row=registered();
  if(!row)throw Error('请先登记测试设备');
  const cards=interfaces();
  const [detected,domain]=await Promise.all([
    JSON.parse(row.model).kind==='device'?phoneIP(device,cards).catch(()=>undefined):undefined,
    projectDomain(project),labelCards(cards)
  ]);
  if(scope!==s.team?.scope||project!==s.tests||registered()?.model!==row.model)throw Error('设备或团队已切换');
  const state=status(s,device);
  const n=active(s,key);
  if(n&&detected)n.lastPeer=detected;
  return {...state,...suggestions(cards,detected??n?.lastPeer,state.settings),...domain};
}

export async function refreshPeer(s,args) {
  checkScope(s);
  const n=s.network;
  if(!n?.connected||args.skipCapture===true||(!args.runId&&(!Array.isArray(args.projects)||!args.projects.includes(n.platform))))return;
  const id=n.key.slice(n.platform.length+1);
  if(args[n.platform+'Device']&&args[n.platform+'Device']!==id)return;
  const row=s.db.prepare('SELECT model FROM devices WHERE key=?').get(n.key);
  if(!row||JSON.parse(row.model).kind!=='device')return;
  const detected=await phoneIP({platform:n.platform,id},interfaces()).catch(()=>undefined);
  if(s.network!==n||n.scope!==s.team?.scope)throw Error('设备或团队已切换');
  if(detected)n.lastPeer=detected;
}

// Consult the runner's resolved target. Enabling a proxy never grants permission
// to switch to a different phone, app, or project.
export function preflight(s,ids,scope){
  checkScope(s);
  const n=s.network;
  if(!n||n.scope!==scope||!ids.includes(n.platform+':'+n.serial))return;
  const device={platform:n.platform,id:n.key.slice(n.platform.length+1)};
  const state=status(s,device);
  const info=suggestions(interfaces(),n.lastPeer,state.settings);
  if(n.connected&&!info.changed&&!n.tlsFailure)return;
  const row=s.db.prepare('SELECT model FROM devices WHERE key=?').get(n.key);
  return {device,title:row?JSON.parse(row.model).name:device.id,state:{...state,...info}};
}

const name=(s,key)=>join(s.dir,'proxy-'+createHash('sha256').update(JSON.stringify([s.team?.scope,key])).digest('hex')+'.json');
function keyOf({platform,id}){
  if(!['ios','android'].includes(platform)||typeof id!=='string'||!id.trim())throw Error('请指定测试设备');
  return platform+':'+id;
}
function readConfig(file){try{return JSON.parse(readFileSync(file,'utf8'));}catch{return null;}}
const saved=(s,key)=>readConfig(name(s,key));
function writeConfig(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  }finally{rmSync(tmp,{force:true});}
}
// Local relay receipts never attest to the Wi-Fi proxy on the phone.
// Use the original scoped path even if the project has since changed teams.
const stopReasons=['manual','timeout','scope_changed','relay_exit','storage_error'];
function stopReceipt(n,reason){
  if(!n.file)return;
  const config=readConfig(n.file);
  if(config?.relay?.session!==n.session)return;
  try{writeConfig(n.file,{...config,relay:{reason,at:Date.now()}});}
  catch{} // A stale start receipt remains unverified. Always close the proxy.
}
function pacStatus(n,config){
  const receipt=config?.relay;
  const relay=n?.file?'active':receipt?.session?'no_stop_receipt':
    stopReasons.includes(receipt?.reason)?receipt.reason:'unknown';
  const address=config&&(privateIP(config.bind)||config.bind==='127.0.0.1')?
    'http://'+config.bind+':8879/proxy.pac':undefined;
  return {wifi:'unverified',relay,address,
    ...(Number.isSafeInteger(receipt?.at)&&{at:receipt.at}),
    next:relay==='active'
      ?'停采前核对本机、目标手机、当前 Wi-Fi 和完整 PAC 地址，按授权恢复并回读原代理。连接检查不能证明应用已走代理。'
      :'电脑停采不会恢复手机代理。核对目标手机当前 Wi-Fi、完整 PAC 地址和原设置。只恢复已确认属于本次采集的配置，再回读并复查只读页面。'};
}
export function checkScope(s){
  const n=s.network;
  if(n&&n.scope!==s.team?.scope)stop(s,n,'scope_changed');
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
  const config=saved(s,key);
  const settings=config?{bind:config.bind,peer:config.peer,domains:config.domains}:null;
  return {visited:!!(n?.visited||n?.connected||n?.tlsFailure),state:n?(n.connected?'connected':'waiting'):settings?'off':'unconfigured',
    port:8879,fingerprint:n?.fingerprint,tlsError:!!n?.tlsFailure,tlsFailure:n?.tlsFailure,
    recording:!!n?.run,settings,pac:pacStatus(n,config)};
}
function stop(s,n,reason='relay_exit'){
  if(s.network!==n)return;
  clearTimeout(n.timer);
  s.network=null;
  stopReceipt(n,reason);
  if(n.run) n.notify('disconnected',reason);
  n.child.stdin.end();
  n.child.kill();
  s.changes.emit('finished');
}
export async function configure(s,options,gesture){
  if(gesture!==true)throw Error('请在设备菜单确认网络采集');
  checkScope(s);
  const {action,bind,peer,domains}=options,key=keyOf(options);
  if(action==='stop'){
    const n=active(s,key);if(n)stop(s,n,'manual');
    return status(s,options);
  }
  if(action!=='start'||!s.db.prepare('SELECT 1 FROM devices WHERE key=?').get(key))throw Error('请先登记测试设备');
  if(s.network)throw Error('已有代理正在运行，请先停止原设备的采集');
  if(![bind,peer].every(ip=>typeof ip==='string'&&isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(ip)))throw Error('请填写电脑和设备的局域网 IPv4 地址');
  if(!(bind==='127.0.0.1'&&peer==='127.0.0.1')&&!interfaces().some(c=>c.address===bind&&matches(c,peer)))
    throw Error('请确认电脑和手机连接同一局域网，并选择匹配的电脑 IP');
  if(typeof domains!=='string'||domains.length>2048)throw Error('请填写测试域名');
  const hosts=[...new Set(domains.toLowerCase().split(/[,，]/).map(x=>x.trim()))];
  if(hosts.length>16||hosts.some(h=>h.length>253||!h.includes('.')||isIPv4(h)||h==='check.testlab.test'||
    h.split('.').some(x=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)))) throw Error('仅接受完整测试域名，不能包含通配符、协议或路径');
  // Pass only the OS session paths required by the credential store.
  const env={};
  if(process.env.DOLINA_NO_KEYCHAIN==='1')env.DOLINA_NO_KEYCHAIN='1';
  const names=process.platform==='linux'?['DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR','HOME']:process.platform==='win32'?['SystemRoot']:['HOME'];
  for(const name of names)if(process.env[name])env[name]=process.env[name];
  const child=spawn(bundledBinary('capture'),[],{cwd:s.dir,env,stdio:['pipe','pipe','ignore']});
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
        if(e.event==='ca_unavailable'){
          const store={darwin:'登录钥匙串',win32:'Windows 凭据管理器',linux:'Secret Service 和当前用户的 D-Bus 会话'}[process.platform]||'系统凭据存储';
          reject(Error('无法读取或保存测试证书，请检查'+store+'是否可用并允许 Test Lab 访问'));
          stop(s,n);return;
        }
        if(e.event==='ready'){
          clearTimeout(n.timer);n.fingerprint=e.fingerprint;resolve();return;
        }
        if(e.event==='visited')n.visited=true;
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
    n.file=name(s,key);
    n.session=randomUUID();
    writeConfig(n.file,{bind,peer,domains:hosts.join(','),relay:{session:n.session,at:Date.now()}});
    // No permanent listener. The relay also exits immediately on parent EOF.
    n.timer=setTimeout(()=>stop(s,n,'timeout'),2*3600000);n.timer.unref();
    return status(s,options);
  }catch(err){stop(s,n);throw err;}
}

// A capture failure must not take down the runner or change an assertion.
function record(s,n,event){
  try{s.append(n.run,event);}
  catch{n.run=null;n.notify=null;stop(s,n,'storage_error');}
}
export function beginCapture(s,run,ids,scope){
  checkScope(s);
  const n=s.network;
  if(!n||n.run||!n.fingerprint||n.scope!==scope||s.team?.scope!==scope||!ids.includes(n.platform+':'+n.serial))return;
  n.run=run;n.count=0;n.epoch++;
  n.notify=(state,reason)=>record(s,n,{kind:'network.state',state,platform:n.platform,...(reason&&{reason}),...(state==='tls_error'&&{tlsFailure:n.tlsFailure})});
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
      if(event.state==='disconnected'&&stopReasons.includes(event.reason))net.stopReason=event.reason;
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
export function reportView(report,desktop=false){
  if(!report.network)return report;
  const {requests,...summary}=report.network;
  return {...report,network:{...summary,total:requests.length,...(desktop&&{unmatched:requests.filter(x=>x.association!=='time')})}};
}
export function queryNetwork(s,{runId,id,caseId,stepId,attempt,offset=0},detail=false){
  const row=s.row(runId);
  const params=JSON.parse(row.params);
  if(params.team?.scope!==s.team?.scope)throw Error('RUN_NOT_FOUND');
  const net=s.report(runId).network;
  const rows=(net?.requests??[]).filter(x=>(caseId===undefined||x.caseId===caseId)&&(stepId===undefined||x.stepId===stepId)&&(attempt===undefined||x.attempt===attempt));
  if(detail){const row=rows.find(x=>x.id===id);if(!row)throw Error('REQUEST_NOT_FOUND');return row;}
  if(!Number.isInteger(offset)||offset<0)throw Error('无效的分页位置');
  const captureSkipped=params.skipCapture===true;
  // Historical evidence only. Never attach current settings to an older run.
  const disconnected=net?.state==='disconnected';
  const pac=disconnected||captureSkipped&&params.projects?.some(p=>['ios','android'].includes(p))?
    {wifi:'unverified',...(disconnected&&{relay:net.stopReason??'unknown'}),
     next:'跳过或中断采集不会恢复手机代理。按原设备分别查 network_status，核对当前 Wi-Fi 和原代理，不能凭空列表判断应用没有发请求。'}:undefined;
  return {state:net?.state??'off',captureSkipped,...(pac&&{pac}),lastTlsFailure:net?.lastTlsFailure,total:rows.length,truncated:net?.truncated,requests:rows.slice(offset,offset+50).map(({request,response,...x})=>x)};
}
