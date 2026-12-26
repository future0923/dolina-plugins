// The account/data leases serialize access. One SQLite row covers both
// resources atomically, even if the service dies between dispatch and reply.
// Persist digests and disposition only. No URL, body, credential or raw id.
import {DatabaseSync} from 'node:sqlite';
import {existsSync,lstatSync} from 'node:fs';
import {httpRequest,readEnvironments} from './http.mjs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {testAccountTag} from '../templates/project/kit/device.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
const fingerprint=value=>digest(JSON.stringify(value,(_key,v)=>{
  if(v&&typeof v==='object'&&!Array.isArray(v))return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));
  return v;
}));
const file=root=>join(root,'test-data-locks','api-operations.sqlite');
export function accountStamp(path){
  const s=lstatSync(path,{bigint:true});
  return digest([s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':'));
}
const conflict=()=>Error('API_OPERATION_CONFLICT · 请核对原会话、项目、账号、环境、请求与回读规则');
const blocked=()=>Error('WRITE_RECOVERY_REQUIRED · 接口结果未确认，请在原会话用 http_request 和原 operation 回读，勿重发写入');
const validId=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{12,96}$/.test(s);
const string=s=>typeof s==='string'&&s.length>0&&s.length<=256&&s.trim()===s&&!/[\x00-\x1f]/.test(s);
const scalar=v=>typeof v==='boolean'||string(v)||Number.isSafeInteger(v);
const keys=(value,list)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===list.length&&list.every(key=>Object.hasOwn(value,key));

export function checkOperation(op){
  if(!keys(op,['id','target','readPath','before','after','previous','fields','ready','applied','rejected'])||
     !validId(op.id)||!string(op.target)||!string(op.readPath)||!op.readPath.startsWith('/')||
     !(op.previous===null||validId(op.previous)&&op.previous!==op.id)||
     !scalar(op.before)||!scalar(op.after)||op.before===op.after||
     !keys(op.fields,['owner','target','value','id','status'])||
     new Set(Object.values(op.fields)).size!==5||!Object.values(op.fields).every(p=>string(p)&&p.split('.').every(string))||
     ![op.ready,op.applied,op.rejected].every(string)||new Set([op.ready,op.applied,op.rejected]).size!==3)
    throw Error('API_OPERATION_INVALID · 需要唯一操作编号、原对象、基线、变更值及可区分的回读字段和终态');
}

// Called while holding the same account or data lease as mobile writes.
export function checkPendingApi(root,resource,allowedId){
  const path=file(root);
  if(!existsSync(path))return;
  // Opening read/write allows SQLite to recover a hot journal after SIGKILL.
  const db=new DatabaseSync(path);
  try{
    const key=digest(resource);
    const row=db.prepare("SELECT id FROM operations WHERE state='unconfirmed' AND (account=? OR dataset=?)").get(key,key);
    if(row&&(!validId(allowedId)||row.id!==digest(allowedId)))throw blocked();
  }finally{db.close();}
}

export function apiContext(service,environment,source,binding,profile,alias){
  const {baseURL,accountTag,dataTag}=profile??{};
  if(!profile?.authorization||!source||!binding||!accountTag)throw Error('API_OPERATION_SCOPE · 需要原会话、已绑定环境和已配置身份摘要的本机认证账号');
  return {accountTag,dataTag,scope:fingerprint([service.dir,service.team?.scope,source,environment,binding,baseURL,alias,accountTag,dataTag])};
}

function observe(result,context,op){
  if(result?.status!==200||result.truncated)return;
  let object;
  try{object=JSON.parse(result.body);}catch{return;}
  const field=key=>op.fields[key].split('.').reduce((v,k)=>v&&typeof v==='object'&&Object.hasOwn(v,k)?v[k]:undefined,object);
  const owner=field('owner');
  if(!string(owner)||testAccountTag(owner)!==context.accountTag||field('target')!==op.target)return;
  const id=field('id'),status=field('status'),value=field('value');
  if(value===op.before&&id===op.previous&&(id===null?status===op.ready:status===op.applied||status===op.rejected))return 'baseline';
  if(id!==op.id)return;
  if(value===op.after&&status===op.applied)return 'applied';
  if(value===op.before&&status===op.rejected)return 'rejected';
}

// A caller can present an id to read its result. It cannot supply the result,
// clear a marker or cause an old operation to be dispatched again.
export async function apiOperation(root,context,args,{read,submit,active}){
  const op=args.operation;
  checkOperation(op);
  if(!submit&&args.path!==op.readPath)throw Error('API_READ_PATH · 请沿用原 operation.readPath');
  const id=digest(op.id),scope=fingerprint([context.scope,op]);
  const request=submit?fingerprint([args.method,args.path,args.body]):null;
  const account=digest(context.accountTag),dataset=context.dataTag?digest('data:'+context.dataTag):null;
  const db=new DatabaseSync(file(root));
  try{
    db.exec("PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,scope TEXT NOT NULL,request TEXT NOT NULL,account TEXT NOT NULL,dataset TEXT,state TEXT NOT NULL,response TEXT NOT NULL,effect TEXT);"+
      "CREATE UNIQUE INDEX IF NOT EXISTS busy_account ON operations(account) WHERE state='unconfirmed';"+
      "CREATE UNIQUE INDEX IF NOT EXISTS busy_data ON operations(dataset) WHERE state='unconfirmed'");
    const select=db.prepare('SELECT scope,request,state,response FROM operations WHERE id=?');
    let row=select.get(id);
    const replayed=!!row;
    if(row&&(row.scope!==scope||submit&&row.request!==request))throw conflict();
    if(!row&&!submit)throw Error('API_OPERATION_NOT_FOUND · 未找到匹配操作，请核实原始记录');
    const receipt=()=>({state:row.state,response:row.response,replayed});
    if(row&&row.state!=='unconfirmed')return {receipt:receipt()};
    const effect=value=>fingerprint([context.scope,op.target,op.readPath,op.fields,op.ready,op.applied,op.rejected,value]);
    let result;
    if(!row){
      if(op.previous!==null){
        const prior=db.prepare('SELECT effect FROM operations WHERE id=?').get(digest(op.previous));
        if(prior?.effect!==effect(op.before))throw Error('API_BASELINE · 前序操作、对象归属或原始状态未确认');
      }
      if(observe(await read(),context,op)!=='baseline')throw Error('API_BASELINE · 账号、对象、前序回执或初始值不一致，未提交');
      let sent=false;
      const begin=()=>{
        active();
        if(sent)throw conflict();
        try{
          db.prepare("INSERT INTO operations VALUES(?,?,?,?,?,'unconfirmed','unknown',NULL)").run(id,scope,request,account,dataset);
        }catch(error){
          if(error.errcode===2067||error.errcode===1555)throw blocked();
          throw error;
        }
        sent=true;
      };
      try{
        result=await submit(begin);
        if(!sent)throw conflict();
      }catch(error){
        if(!sent)throw error;
      }
      db.prepare('UPDATE operations SET response=? WHERE id=?').run(result?String(result.status):'lost',id);
    }
    let observed;
    try{
      active();
      const current=await read();
      active();
      observed=observe(current,context,op);
      if(!submit)result=current;
    }catch{/* A failed or revoked verification cannot release pending data. */}
    if(observed==='applied'||observed==='rejected')
      db.prepare("UPDATE operations SET state=?,effect=? WHERE id=? AND state='unconfirmed'")
        .run(observed,effect(observed==='applied'?op.after:op.before),id);
    row=select.get(id);
    return {...result,receipt:receipt()};
  }finally{db.close();}
}

// Installed by the preloader only for a leased API runner. Keep credential
// selection inside the project. No plugin account token crosses this boundary.
export function installApiOperations(owner,{root,context,environment,baseURL,cwd,digest:binding,file,stamp,permit,host}){
  let busy=false;
  globalThis.__dolinaTestLabApi=async({authorization,method,path,body,operation},signal)=>{
    if(busy)throw Error('WRITE_ACCOUNT_BUSY · 等待本次接口回读完成');
    if(!['POST','PUT','PATCH','DELETE'].includes(method)||typeof authorization!=='function')
      throw Error('API_OPERATION_INVALID · 请提供项目认证方法和写入方法');
    const args=JSON.parse(JSON.stringify({method,path,body,operation}));
    if(Buffer.byteLength(JSON.stringify(args))>65536)throw Error('API_OPERATION_INVALID · 接口参数过长');
    const active=()=>{
      signal.throwIfAborted();
      process.kill(owner,0);
      if(Number.isSafeInteger(host)&&host>1)process.kill(host,0);
      if(!existsSync(permit)||accountStamp(file)!==stamp)
        throw Error('API_OPERATION_REVOKED · 原运行、账号或环境已变化');
    };
    active();
    busy=true;
    try{
      // Playwright logs request headers on a network error. Use the bounded
      // transport for both paths and never attach the returned body to a run.
      let auth;
      try{auth=await authorization();}catch{}
      if(typeof auth!=='string'||!auth.trim()||/[\r\n]/.test(auth))throw Error('AUTH_REQUIRED · 请核实项目登录状态');
      const account={environment,baseURL:new URL(baseURL).href,authorization:auth};
      const send=(input,guard)=>httpRequest(cwd,{...input,environment,authenticated:true},binding,account,guard);
      const read=async()=>{
        const result=await send({path:args.operation.readPath},{beforeSend:active});
        await readEnvironments(cwd,binding);
        return result;
      };
      const submit=begin=>send(args,{id:args.operation.id,beforeSend:begin});
      const {receipt}=await apiOperation(root,context,args,{read,submit,active});
      return receipt;
    }finally{busy=false;}
  };
}
