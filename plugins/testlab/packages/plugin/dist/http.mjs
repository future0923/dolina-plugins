import { lstat, open } from 'node:fs/promises';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {privatePath} from './location.mjs';
import {validHealthPath} from './team-files.mjs';
import { join } from 'node:path';

// Keep per-user credentials and synthetic fixture inputs outside the shared suite.
// A new project, team account, or destination never inherits another grant.
export function accountFile(service) {
  const scope=createHash('sha256').update(service.team?.scope||'local').digest('hex');
  return join(service.dir,'accounts-'+scope+'.json');
}
const validAlias=name=>typeof name==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name);

function localAccounts(service,environment,baseURL) {
  if(!service?.dir)return;
  const file=accountFile(service);
  try {
    const info=lstatSync(file);
    if(!info.isFile() || info.size>65536 || !privatePath(file,info))return;
    const accounts=JSON.parse(readFileSync(file,'utf8'));
    if(!Object.hasOwn(accounts,environment))return;
    const entry=accounts[environment];
    const url=new URL(entry.baseURL);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hash||url.search)return;
    if(baseURL && url.href!==new URL(baseURL).href)return;
    return {...entry,baseURL:url.href};
  } catch { return; }
}

function profile(entry,environment,name) {
  if(!entry)return;
  const item=name===undefined?entry:
    validAlias(name)&&entry.profiles&&Object.hasOwn(entry.profiles,name)?entry.profiles[name]:undefined;
  if(!item||typeof item!=='object'||Array.isArray(item))return;
  if(item.authorization!==undefined&&(typeof item.authorization!=='string'||/[\r\n]/.test(item.authorization)))return;
  if(item.baseURL!==undefined&&item.baseURL!==entry.baseURL)return;
  return {environment,baseURL:entry.baseURL,authorization:item.authorization,fixtures:item.fixtures,
    accountTag:item.accountTag,dataTag:item.dataTag,platform:item.platform};
}

export function accountFor(service,environment,baseURL,name) {
  return profile(localAccounts(service,environment,baseURL),environment,name);
}

// Resolve only explicitly offered, non-secret aliases from this local binding.
// Never forward their tokens or the whole account file to Playwright.
export function accountPool(service,environment,names,api=false) {
  if(!Array.isArray(names)||!names.length||names.length>32||new Set(names).size!==names.length)
    throw Error('WRITE_SCOPE_INVALID · 请提供本次可用的账号别名列表');
  let url;
  try {
    const entries=readEnvironmentsSync(service.tests);
    if(Object.hasOwn(entries,environment))url=entries[environment]?.baseURL;
  } catch {}
  const entry=url&&localAccounts(service,environment,url);
  return names.map(name=>{
    const item=profile(entry,environment,name);
    if(!validAlias(name)||!item?.accountTag||!(api?['api',undefined]:['ios','android',undefined]).includes(item.platform))
      throw Error('WRITE_SCOPE_INVALID · 请核对当前环境的账号别名、平台和身份摘要');
    return {name,accountTag:item.accountTag,dataTag:item.dataTag,platform:item.platform};
  });
}

// Strict batches use three distinct, locally provisioned mobile identities.
// No HTTP authorization, alias, phone or code goes into run params or env.
export function accountSequence(service,environment,names,round,device,appId) {
  const invalid=()=>{throw Error('ROUNDTRIP_ACCOUNTS · 请核对本机测试环境、已授权的三个独立账号、登录方式、设备和应用版本');};
  if(service.team||!Array.isArray(names)||names.length!==3||new Set(names).size!==3||
    !names.every(validAlias)||!Number.isInteger(round)||round<1||round>5||!device||!appId)invalid();
  const entry=localAccounts(service,environment);
  const target=entry?.mobileTarget;
  const field=(v,max)=>typeof v==='string'&&!!v&&v===v.trim()&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
  if(!target||target.appId!==appId||target.device!==device||target.testOnly!==true||
     ![target.version,target.build,target.channel].every(s=>field(s,120)))invalid();
  let configured;
  try{configured=readEnvironmentsSync(service.tests);}
  catch{invalid();}
  if(!configured||typeof configured!=='object'||Array.isArray(configured))invalid();
  if(Object.hasOwn(configured,environment)){
    try{if(new URL(configured[environment]?.baseURL).href!==entry.baseURL)invalid();}catch{invalid();}
  }else if(target.localOnly!==true||Object.keys(configured).length!==0)invalid();
  const entries=names.map(name=>{
    const p=profile(entry,environment,name);
    const login=entry.profiles?.[name]?.mobileLogin;
    if(!p||p.platform!=='android'||typeof p.accountTag!=='string'||!/^[a-f0-9]{16}$/.test(p.accountTag)||p.dataTag!==undefined||
       login?.consent!==true||![login.user,login.code].every(s=>field(s,256)))invalid();
    return {tag:p.accountTag,login:{user:login.user,code:login.code,channel:target.channel,consent:true}};
  });
  if(new Set(entries.map(p=>p.tag)).size!==3||new Set(entries.map(p=>p.login.user)).size!==3)invalid();
  const tags=entries.map(p=>p.tag);
  const contract=createHash('sha256').update(JSON.stringify([names,tags,target.channel,target.version,target.build,entry.baseURL])).digest('hex');
  const selected=entries[[0,1,2,0,2][round-1]];
  return {home:entries[0],selected,tags,contract,version:target.version,build:target.build,current(){
    const now=accountSequence(service,environment,names,round,device,appId);
    if(now.contract!==contract||now.home.login.user!==entries[0].login.user||now.selected.login.user!==selected.login.user)invalid();
    return now;
  }};
}

const manifestFile=project=>join(project,'testlab.environments.json');
const manifestFlags=constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
function manifestBuffer(info,before) {
  if (!info.isFile() || info.size > 65536) throw Error('环境清单必须是 64 KiB 以内的普通文件');
  // Windows lacks O_NOFOLLOW. Compare the opened handle with the entry
  // inspected before opening it, and never accept a symbolic link.
  if (before && (!before.isFile() || before.dev!==info.dev || before.ino!==info.ino))
    throw Error('环境清单已发生变化');
  return Buffer.alloc(info.size + 1);
}
function parseManifest(bytes,offset,binding) {
  if (offset !== bytes.length-1) throw Error('环境清单已发生变化');
  const config=bytes.subarray(0,offset);
  if (binding && createHash('sha256').update(config).digest('hex') !== binding) throw Error('审批后环境配置已变化');
  return JSON.parse(config);
}

// Guard decisions are synchronous. Use the same bounded descriptor read as
// the async API without yielding between the identity check and reservation.
function readEnvironmentsSync(project) {
  const path=manifestFile(project);
  const before=constants.O_NOFOLLOW?undefined:lstatSync(path);
  const file=openSync(path,manifestFlags);
  try {
    const bytes=manifestBuffer(fstatSync(file),before);
    let offset=0;
    while (offset<bytes.length) {
      const n=readSync(file,bytes,offset,bytes.length-offset,offset);
      if (!n) break;
      offset+=n;
    }
    return parseManifest(bytes,offset);
  } finally { closeSync(file); }
}

export async function readEnvironments(project,binding) {
  const path=manifestFile(project);
  const before=constants.O_NOFOLLOW?undefined:await lstat(path);
  const file = await open(path,manifestFlags);
  try {
    const bytes=manifestBuffer(await file.stat(),before);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return parseManifest(bytes,offset,binding);
  } finally { await file.close(); }
}

export async function environmentSummary(project,service) {
  try {
    const entries=await readEnvironments(project);
    const names=Object.keys(entries).filter(key=>{
      const url=new URL(entries[key].baseURL);
      return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash;
    });
    const accounts=names.map(name=>{
      const entry=localAccounts(service,name,entries[name].baseURL);
      const account=profile(entry,name);
      const profiles=Object.keys(entry?.profiles??{}).flatMap(alias=>{
        const item=profile(entry,name,alias);
        if(!item)return [];
        return [{alias,authenticated:!!item.authorization,mobile:!!item.accountTag&&item.platform!=='api',
          ...(['android','ios','api'].includes(item.platform)&&{platform:item.platform})}];
      });
      return {name,authentication:account?.authorization?'configured':'none',fixtures:Object.keys(account?.fixtures??{}),...(profiles.length&&{profiles})};
    });
    const healthChecks=names.filter(name=>validHealthPath(entries[name].healthPath))
      .map(environment=>({environment,path:entries[environment].healthPath}));
    return {state:names.length?'configured':'missing',names,accounts,...(healthChecks.length&&{healthChecks})};
  } catch(e) {return {state:e.code==='ENOENT'?'missing':'invalid',names:[]};}
}

function environmentURL(baseURL,path){
  const base = new URL(baseURL);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('无效的环境地址');
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\x00-\x1f#]/.test(path)) throw Error('请提供环境内的接口路径');
  const url = new URL(base.pathname.replace(/\/$/, '') + path, base.origin);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) throw Error('接口超出环境范围');
  return url;
}

// A host observation only. Do not read the body, follow redirects, load an
// account, or turn the result into a verdict about the app or the device.
export async function healthCheck(project,args,binding) {
  const {environment,path,method='GET',authenticated=false}=args;
  if (args.health!==true || !['GET','HEAD'].includes(method) || authenticated!==false ||
      typeof environment!=='string' || !environment || !validHealthPath(path) ||
      Object.keys(args).some(key=>!['environment','path','method','health','authenticated'].includes(key)))
    throw Error('HEALTH_CHECK_SCOPE · 仅支持已配置的匿名 GET 或 HEAD 健康检查');
  if (typeof binding!=='string' || !binding) throw Error('HEALTH_CHECK_BINDING · 需要已审批的环境配置');
  let url;
  try {
    const entries=await readEnvironments(project,binding);
    const entry=Object.hasOwn(entries,environment)&&entries[environment];
    if (entry?.healthPath!==path || typeof entry.baseURL!=='string') throw Error();
    url=environmentURL(entry.baseURL,path);
  } catch {
    throw Error('HEALTH_CHECK_CONFIG · 请核对当前环境、健康检查路径及审批时的配置');
  }
  const started=performance.now();
  const signal=AbortSignal.timeout(3000);
  let status,classification;
  try {
    const response=await fetch(url,{method,redirect:'manual',credentials:'omit',cache:'no-store',signal});
    status=response.status;
    classification=status<300?'ok':status<400?'redirect':[401,403].includes(status)?'auth_required':
      status<500?'client_error':'server_error';
    await response.body?.cancel().catch(()=>{});
  } catch {
    classification=signal.aborted?'timeout':'network_error';
  }
  return {source:'host',classification,...(status!==undefined&&{status}),elapsedMs:Math.round(performance.now()-started)};
}

export async function httpRequest(project, {environment, path, method = 'GET',body,authenticated=false,account:alias}, binding,account,guard) {
  if (!['GET', 'HEAD','POST','PUT','PATCH','DELETE'].includes(method)) throw Error('请求方法无效');
  const entries=await readEnvironments(project,binding);
  if (!Object.hasOwn(entries, environment)) throw Error('环境未配置');
  const base = new URL(entries[environment].baseURL);
  const url=environmentURL(base,path);
  const headers={};
  if(alias!==undefined&&(!validAlias(alias)||authenticated!==true))throw Error('AUTH_REQUIRED · 指定账号时请启用认证');
  if(authenticated) {
    if(!binding || !account?.authorization || account.baseURL!==base.href || account.environment!==environment)
      throw Error('AUTH_REQUIRED · 请为该环境配置本机测试账号');
    headers.authorization=account.authorization;
  }
  const payload=body===undefined?undefined:JSON.stringify(body);
  if(payload) {
    if(['GET','HEAD'].includes(method)||Buffer.byteLength(payload)>32768)throw Error('请求体不适用或超过 32 KiB');
    headers['content-type']='application/json';
  }
  if(guard?.id)headers['Idempotency-Key']=guard.id;
  if(guard&&!guard.id)headers['Cache-Control']='no-cache';
  guard?.beforeSend();
  const response = await fetch(url, {method,headers,body:payload,redirect:'manual', signal:AbortSignal.timeout(guard?7000:10000)});
  const chunks=[]; let size=0,truncated=false;
  for await (const chunk of response.body ?? []) {
    const left=65536-size; chunks.push(chunk.subarray(0,left));size+=Math.min(chunk.length,left);
    if (chunk.length>left){truncated=true;break;}
  }
  let result=Buffer.concat(chunks).toString('utf8');
  if(authenticated) {
    result=result.replaceAll(account.authorization,'[已隐藏]');
    for(const token of account.authorization.split(/\s+/).slice(1))if(token)result=result.replaceAll(token,'[已隐藏]');
  }
  if(truncated && authenticated)result='[认证响应过长，已隐藏]';
  try {result=JSON.stringify(JSON.parse(result),(k,v)=>/password|authorization|token|secret|cookie/i.test(k)?'[已隐藏]':v);}catch{}
  return {environment,method,path,status:response.status,contentType:response.headers.get('content-type'),body:result,truncated};
}
