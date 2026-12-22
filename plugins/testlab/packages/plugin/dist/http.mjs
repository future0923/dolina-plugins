import { open } from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import { constants } from 'node:fs';
import { join } from 'node:path';
import {readFileSync,lstatSync} from 'node:fs';

// Keep per-user credentials and synthetic fixture inputs outside the shared suite.
// A new project, team account, or destination never inherits another grant.
export function accountFile(service) {
  const scope=createHash('sha256').update(service.team?.scope||'local').digest('hex');
  return join(service.dir,'accounts-'+scope+'.json');
}
const validAlias=name=>typeof name==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name);
// Windows emulates POSIX mode bits. Require a user-owned file with no
// allow entries for other principals besides SYSTEM and Administrators.
function privateFile(file,info) {
  if(process.platform!=='win32')return info.uid===process.getuid()&&!(info.mode&0o077);
  const script=`
    $ErrorActionPreference='Stop'
    $sid=[Security.Principal.SecurityIdentifier]
    $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl=Get-Acl -LiteralPath $env:TESTLAB_ACL_PATH
    if ($acl.GetOwner($sid).Value -ne $me) {exit 1}
    foreach ($entry in $acl.GetAccessRules($true,$true,$sid)) {
      if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Value -notin @($me,'S-1-5-18','S-1-5-32-544')) {exit 1}
    }
    'ok'`;
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  return execFileSync(shell,['-NoProfile','-NonInteractive','-Command',script],
    {env:{...process.env,TESTLAB_ACL_PATH:file},encoding:'utf8',windowsHide:true,timeout:5000,stdio:['ignore','pipe','ignore']}).trim()==='ok';
}

function localAccounts(service,environment,baseURL) {
  if(!service?.dir)return;
  const file=accountFile(service);
  try {
    const info=lstatSync(file);
    if(!info.isFile() || info.size>65536 || !privateFile(file,info))return;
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
    const entries=JSON.parse(readFileSync(join(service.tests,'testlab.environments.json'),'utf8'));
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
import { createHash } from 'node:crypto';

export async function readEnvironments(project,binding) {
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
    return {state:names.length?'configured':'missing',names,accounts};
  } catch(e) {return {state:e.code==='ENOENT'?'missing':'invalid',names:[]};}
}

export async function httpRequest(project, {environment, path, method = 'GET',body,authenticated=false,account:alias}, binding,account) {
  if (!['GET', 'HEAD','POST','PUT','PATCH','DELETE'].includes(method)) throw Error('请求方法无效');
  const entries=await readEnvironments(project,binding);
  if (!Object.hasOwn(entries, environment)) throw Error('环境未配置');
  const base = new URL(entries[environment].baseURL);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('无效的环境地址');
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\x00-\x1f#]/.test(path)) throw Error('请提供环境内的接口路径');
  const url = new URL(base.pathname.replace(/\/$/, '') + path, base.origin);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) throw Error('接口超出环境范围');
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
