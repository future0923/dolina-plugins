import {createHash} from 'node:crypto';
import {lstatSync,opendirSync,readdirSync,realpathSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {mutation} from './writer.mjs';
import {runTitle} from './workflow.mjs';

const DAY=86400000;
const defaults={debug:7,regression:90,files:14};
const scoped=s=>'retention:'+JSON.stringify(s.team?.scope??null)+':';
const value=(db,key)=>db.prepare('SELECT value FROM runtime_options WHERE name=?').get(key)?.value;
const put=(db,key,v)=>mutation(db,'retentionOption').run(key,v);
const valid=n=>Number.isInteger(n)&&n>=1&&n<=3650;
export function policy(s) {
  const days={...defaults};
  for (const key of Object.keys(days)) {
    const v=value(s.db,scoped(s)+key);
    if(valid(v))days[key]=v;
  }
  return days;
}
function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try {const result=fn();db.exec('COMMIT');return result;}
  catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
}
// Limit filesystem work to generated Playwright output. Never traverse links or
// accept a path from the UI, a report event, or a previous project import.
function outputs(s,id,remove=false) {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))return 0;
  const base=join(realpathSync(s.dir),id);
  const info=lstatSync(base,{throwIfNoEntry:false});
  if(!info?.isDirectory()||info.isSymbolicLink()||realpathSync(base)!==base)return 0;
  function size(path) {
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat||stat.isSymbolicLink())return 0;
    return stat.isDirectory()?readdirSync(path).reduce((n,name)=>n+size(join(path,name)),0):stat.size;
  }
  let bytes=0;
  for(const name of ['artifacts','html']) {
    const path=join(base,name);
    if(remove)rmSync(path,{recursive:true,force:true});
    else bytes+=size(path);
  }
  return bytes;
}
export const archived=(db,id)=>value(db,'archived:'+id)===1;
export const kept=(db,id)=>value(db,'keep:'+id)===1;
// A worker can die after marking the account but before emitting any event.
// Read the guard's durable claims once per sweep, including shared data files.
// Never reserve a lock or infer release from a missing report or busy database.
function pendingWrites(s) {
  const root=join(dirname(s.dir),'test-data-locks');
  const pending=new Set();
  const deadline=performance.now()+100;
  try {
    if(!lstatSync(root).isDirectory())return null;
    const dir=opendirSync(root);
    try {
      for(let entry; (entry=dir.readSync());) {
        if(performance.now()>=deadline)return null;
        if(!/^[0-9a-f]{64}\.sqlite$/.test(entry.name))continue;
        if(!entry.isFile())return null;
        const db=new DatabaseSync(join(root,entry.name),{readOnly:true,timeout:0});
        try {
          const claims=db.prepare('SELECT run FROM pending LIMIT 3').all();
          if(claims.length>2)return null;
          for(const {run} of claims){
            if(typeof run!=='string'||!run)return null;
            pending.add(run);
          }
        } finally {db.close();}
      }
    } finally {dir.closeSync();}
    return pending;
  } catch {
    // Defer only write-bound reports until the next clean snapshot.
    return null;
  }
}
// SQLite can sort the original BLOBs for GROUP BY before evaluating length().
// Materialize just the run key and byte count. NULL means purged, not zero bytes.
function artifactSizes(db) {
  const rows=db.prepare(`WITH sizes AS MATERIALIZED (
    SELECT run,length(bytes) AS size FROM artifacts
  ) SELECT run,coalesce(sum(size),0) n,count(size)<count(*) purged FROM sizes GROUP BY run`).all();
  return new Map(rows.map(row=>[row.run,row]));
}
function rows(s,now,days,scan,artifacts) {
  const db=s.db;
  const queue=s.team?.reportQueue?.(s);
  const items=db.prepare(`SELECT r.id,r.params,r.ended,r.state,coalesce(k.value,0) AS keep
    FROM runs r LEFT JOIN runtime_options k ON k.name='keep:'||r.id
    WHERE json_valid(params) AND json_extract(params,'$.team.scope') IS ?
    AND NOT EXISTS (SELECT 1 FROM runtime_options WHERE name='archived:'||r.id)
    ORDER BY r.rowid DESC`).all(s.team?.scope??null);
  const sizes=db.prepare(`SELECT
    coalesce(sum(CASE WHEN json_extract(body,'$.kind')='build.log' THEN length(CAST(body AS BLOB)) ELSE 0 END),0) logs,
    coalesce(sum(CASE WHEN json_extract(body,'$.kind')!='build.log' THEN length(CAST(body AS BLOB)) ELSE 0 END),0)
    + (SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM diagnoses WHERE run=:id)
    + (SELECT coalesce(sum(length(CAST(source AS BLOB))),0) FROM rule_snapshots WHERE run=:id) details
    FROM events WHERE run=:id`);
  let claims;
  return items.flatMap(r=>{
    const params=JSON.parse(r.params);
    if(!Array.isArray(params?.projects))return [];
    const type=params.purpose==='debug'?'debug':'regression';
    const ended=Date.parse(r.ended);
    const busy=!Number.isFinite(ended)||!['passed','failed','error','interrupted','cancelled'].includes(r.state)||s.active.has(r.id);
    const age=busy?0:Math.max(0,Math.floor((now-ended)/DAY));
    // The run is also the durable upload queue. An offline team must not lose
    // the last unsent report or a diagnosis added since the previous receipt.
    const upload=!!queue&&!busy&&type==='regression'&&
      (queue.seen.get(r.id)?.revision??0)<queue.local.get(r.id)?.revision;
    let recoveryPending=false;
    if(params.writeBinding&&!upload&&!busy&&!r.keep&&age>=Math.min(days[type],days.files)) {
      if(claims===undefined)claims=pendingWrites(s);
      recoveryPending=claims===null||claims.has(r.id)||claims.has(params.writeOriginal);
    }
    const pending=upload||recoveryPending;
    const expired=!pending&&!busy&&!r.keep&&age>=days[type];
    const due=!pending&&!busy&&!r.keep&&(expired||age>=days.files);
    if(!scan&&!due)return [];
    const {logs,details}=sizes.get({id:r.id});
    const stored=artifacts(r.id);
    const files=(stored?.n||0)+logs+outputs(s,r.id);
    const purged=!!stored?.purged;
    return [{id:r.id,name:runTitle(params),type,busy,pending,...(recoveryPending&&{recoveryPending}),purged,age,keep:!!r.keep,expired,details,files,
      release:(expired?details:0)+(due?files:0),purge:due&&files>0}];
  });
}
// Explorations store their last preview inline. Never send the image or actions
// to the storage dialog. Bind newly recorded traces to the team at start time.
function traces(s,now,days,scan,artifacts) {
  return s.db.prepare(`SELECT e.id,coalesce(k.value,0) AS keep,
      json_extract(body,'$.ended') AS ended,json_extract(body,'$.state') AS state,
      coalesce(json_extract(body,'$.appName'),json_extract(body,'$.app')) AS app,
      json_extract(body,'$.purged') AS purged,
      coalesce(length(json_extract(body,'$.image')),0) AS preview,
      length(CAST(json_remove(body,'$.image') AS BLOB)) AS details
    FROM explorations e LEFT JOIN runtime_options k ON k.name='keep:'||e.id
    WHERE json_valid(body) AND json_extract(body,'$.scope') IS ?
      AND json_extract(body,'$.archived') IS NOT 1 ORDER BY e.rowid DESC`).all(s.team?.scope??null)
    .flatMap(t=>{
      const busy=t.state!=='ended'||!Number.isFinite(t.ended);
      const age=busy?0:Math.max(0,Math.floor((now-t.ended)/DAY));
      const expired=!busy&&!t.keep&&age>=days.debug;
      const due=!busy&&!t.keep&&(expired||age>=days.files);
      if(!scan&&!due)return [];
      const files=t.preview+(artifacts('explore:'+t.id)?.n||0);
      const purge=due&&files>0;
      if(!scan&&!expired&&!purge)return [];
      return [{id:t.id,name:'探索 · '+(t.app||t.id),type:'debug',exploration:true,busy,age,purged:!!t.purged,
        keep:!!t.keep,expired,purge,details:t.details,files,
        release:(expired?t.details:0)+(purge?files:0)}];
    });
}
function snapshot(s,now,scan=true) {
  const days=policy(s);
  // A daily check with no candidates must not scan the screenshot history.
  let sizes;
  const artifacts=id=>(sizes??=artifactSizes(s.db)).get(id);
  const items=rows(s,now,days,scan,artifacts).concat(traces(s,now,days,scan,artifacts));
  const due=items.filter(r=>r.expired||r.purge);
  const token=createHash('sha256').update(JSON.stringify([scoped(s),days,due])).digest('hex');
  return {days,items,token};
}
// Published IDs, exact request parameters and plan bindings are kept for
// idempotency. Replace evidence with the original aggregate result only.
function sweep(s,now,token,day) {
  const db=s.db;
  const removed=transaction(db,()=>{
    const next=snapshot(s,now,false);
    if(token!==undefined&&next.token!==token)throw Error('清理范围已变化，请重新预览');
    const pending=[];
    for(const r of next.items) {
      if(!r.purge&&!r.expired)continue;
      if(r.exploration) {
        const trace=JSON.parse(db.prepare('SELECT body FROM explorations WHERE id=?').get(r.id).body);
        mutation(db,'dropArtifacts').run('explore:'+r.id);
        delete trace.image;
        if(trace.launch)delete trace.launch.frameId;
        for(const action of trace.actions??[])if(action.result)delete action.result.frameId;
        trace.purged=true;
        if(r.expired) {
          trace.archived=true;
          trace.actionCount=trace.actions?.length??0;
          trace.actions=[];
          delete trace.launch;
          delete trace.observation;
        }
        mutation(db,'explore').run(r.id,JSON.stringify(trace));
        continue;
      }
      if(r.expired) {
        const {summary,cases,run}=s.report(r.id);
        const counts=run.projects.map(platform=>{
          const list=cases.filter(c=>c.project===platform);
          const passed=list.filter(c=>['passed','flaky'].includes(c.result)).length;
          const failed=list.filter(c=>c.result==='failed').length;
          return {passed,failed,skipped:list.length-passed-failed};
        });
        for(const op of ['dropEvents','dropArtifacts','dropRules','dropDiagnoses'])mutation(db,op).run(r.id);
        mutation(db,'event').run(r.id,new Date(now).toISOString(),JSON.stringify({kind:'retention.summary',summary,counts,outcome:run.outcome}),r.id);
        put(db,'archived:'+r.id,1);
      } else {
        mutation(db,'purge').run(r.id);
        mutation(db,'purgeLog').run(r.id);
      }
      put(db,'removeFiles:'+r.id,1);
      pending.push(r.id);
    }
    if(day)put(db,scoped(s)+'day',day);
    return pending;
  });
  s.storageRevision=(s.storageRevision||0)+1;
  for(const id of removed)s.progressCache.delete(id);
  // Durable retry on restart, including a crash between COMMIT and unlink.
  for(const {id} of db.prepare(`SELECT r.id FROM runtime_options o JOIN runs r ON o.name='removeFiles:'||r.id
    WHERE r.ended IS NOT NULL AND json_extract(r.params,'$.team.scope') IS ?`).all(s.team?.scope??null)) {
    outputs(s,id,true);
    mutation(db,'forgetRetention').run('removeFiles:'+id);
  }
}
export function opened(s,now=Date.now()) {
  const d=new Date(now);
  const day=d.getFullYear()*10000+(d.getMonth()+1)*100+d.getDate();
  const key=scoped(s)+'day';
  if(s.lastStorageDay===key+day)return;
  if(s.storageRetryAt>now)return;
  try {
    if(value(s.db,key)!==day||s.db.prepare("SELECT 1 FROM runtime_options WHERE name LIKE 'removeFiles:%' LIMIT 1").get()) {
      sweep(s,now,undefined,day);
    }
    s.lastStorageDay=key+day;
    s.storageRetryAt=0;
  } catch(error) {
    // A locked output directory must not prevent opening the project.
    s.storageRetryAt=now+60000;
    console.warn('Test Lab 自动清理未完成，将重试',error.code??error.name);
  }
}
export function storage(s,args={},gesture=false,now=Date.now()) {
  const {action,runId,days,keep,token}=args;
  if(!action)return snapshot(s,now);
  if(gesture!==true)throw Error('请在存储与清理中确认操作');
  const db=s.db;
  if(action==='clean') {
    if(!token)throw Error('请先预览清理范围');
    sweep(s,now,token);
  } else transaction(db,()=>{
    if(action==='save') {
      if(!days||!Object.keys(defaults).every(key=>valid(days[key])))throw Error('请输入 1 到 3650 之间的整数');
      for(const key of Object.keys(defaults))put(db,scoped(s)+key,days[key]);
      mutation(db,'setExpiry').run(days.files*DAY,s.team?.scope??null);
    } else if(action==='pin') {
      if(typeof runId!=='string'||typeof keep!=='boolean')throw Error('无效的保留操作');
      const trace=db.prepare('SELECT body FROM explorations WHERE id=?').get(runId);
      if(trace) {
        const data=JSON.parse(trace.body);
        if(data.state!=='ended'||!Number.isFinite(data.ended)||data.archived||data.scope!==s.team?.scope)
          throw Error('无法标记这份探索记录');
        put(db,'keep:'+runId,Number(keep));
        return;
      }
      const r=s.row(runId);
      if(!r.ended||s.active.has(runId)||JSON.parse(r.params).team?.scope!==s.team?.scope||archived(db,runId))throw Error('无法标记这份报告');
      put(db,'keep:'+runId,Number(keep));
      mutation(db,'expiryForRun').run(keep?8640000000000000:Date.parse(r.ended)+policy(s).files*DAY,runId);
    } else throw Error('无效的存储操作');
  });
  if(action!=='clean')s.storageRevision=(s.storageRevision||0)+1;
  return snapshot(s,now);
}
