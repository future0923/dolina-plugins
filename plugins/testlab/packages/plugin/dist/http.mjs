import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import {readFileSync,lstatSync} from 'node:fs';

// Keep per-user credentials and synthetic fixture inputs outside the shared suite.
// A new project, team account, or destination never inherits another grant.
export function accountFile(service) {
  const scope=createHash('sha256').update(service.team?.scope||'local').digest('hex');
  return join(service.dir,'accounts-'+scope+'.json');
}
export function accountFor(service,environment,baseURL) {
  if(!service.dir)return;
  const file=accountFile(service);
  try {
    const info=lstatSync(file);
    if(!info.isFile() || info.size>65536 || info.mode&0o077)return;
    const accounts=JSON.parse(readFileSync(file,'utf8'));
    if(!Object.hasOwn(accounts,environment))return;
    const entry=accounts[environment];
    const url=new URL(entry.baseURL);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hash||url.search)return;
    if(baseURL && url.href!==new URL(baseURL).href)return;
    if(entry.authorization && (typeof entry.authorization!=='string'||/[\r\n]/.test(entry.authorization)))return;
    return {environment,baseURL:url.href,authorization:entry.authorization,fixtures:entry.fixtures};
  } catch { return; }
}
import { createHash } from 'node:crypto';

async function readEnvironments(project,binding) {
  const file = await open(join(project, 'testlab.environments.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 65536) throw Error('环境清单必须是 64 KiB 以内的普通文件');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw Error('环境清单已发生变化');
    config = bytes.subarray(0, offset);
  } finally { await file.close(); }
  if (binding && createHash('sha256').update(config).digest('hex') !== binding) throw Error('审批后环境配置已变化');
  return JSON.parse(config);
}

export async function environmentSummary(project,service) {
  try {
    const entries=await readEnvironments(project);
    const names=Object.keys(entries).filter(key=>{
      const url=new URL(entries[key].baseURL);
      return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash;
    });
    const accounts=names.map(name=>{
      const account=service&&accountFor(service,name,entries[name].baseURL);
      return {name,authentication:account?.authorization?'configured':'none',fixtures:Object.keys(account?.fixtures??{})};
    });
    return {state:names.length?'configured':'missing',names,accounts};
  } catch(e) {return {state:e.code==='ENOENT'?'missing':'invalid',names:[]};}
}

export async function httpRequest(project, {environment, path, method = 'GET',body,authenticated=false}, binding,account) {
  if (!['GET', 'HEAD','POST','PUT','PATCH','DELETE'].includes(method)) throw Error('请求方法无效');
  const entries=await readEnvironments(project,binding);
  if (!Object.hasOwn(entries, environment)) throw Error('环境未配置');
  const base = new URL(entries[environment].baseURL);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('无效的环境地址');
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\x00-\x1f#]/.test(path)) throw Error('请提供环境内的接口路径');
  const url = new URL(base.pathname.replace(/\/$/, '') + path, base.origin);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) throw Error('接口超出环境范围');
  const headers={};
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
  const response = await fetch(url, {method,headers,body:payload,redirect:'manual', signal:AbortSignal.timeout(10000)});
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
