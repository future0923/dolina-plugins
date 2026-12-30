// Durable one-use mutation receipts. The identity key stays in the account
// database. Reports only receive group counts and verification results.
import {randomBytes,createHmac,createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {join} from 'node:path';
import manifest from '../dolina-plugin.json' with {type:'json'};
import {mutation} from './writer.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requireThat=(condition,code='INVALID')=>{if(!condition)throw Error('ROUNDTRIP_'+code);};
const valid=text=>typeof text==='string'&&text.trim()===text&&!!text&&text.length<=180;
const equal=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&isDeepStrictEqual([...a].sort(),[...b].sort());
const labels=p=>[...(p.requiredChecks??[]),...(p.requiredChecksByProject?.android??[])];
const profile=frames=>frames.every(f=>f.empty)?'empty':frames.every(f=>!f.empty)?'populated':'mixed';
const profiles=['mixed','empty','populated','mixed','populated'];
const scopeKey=(key,value)=>createHmac('sha256',key).update(JSON.stringify(value)).digest('hex');

// Progress comes exclusively from the bounded, validated journal. Repeated
// observations, driver activity and worker heartbeats cannot keep a run alive.
const idleMs=5*60_000, cleanupIdleMs=2*60_000;
export function tripProgress(onStop,now=()=>performance.now()){
  const seen=new Set();
  let last=now(),stopAt,draining=false,timer,closed=false;
  function canAdd(){
    if(now()-last>=idleMs)draining=true;
    return !closed&&!draining;
  }
  function arm(){
    const delay=draining?cleanupIdleMs:idleMs+cleanupIdleMs;
    stopAt=last+delay;
    if(!onStop)return;
    clearTimeout(timer);
    timer=setTimeout(()=>{
      closed=true;
      onStop();
    },delay);
    timer.unref?.();
  }
  arm();
  return {
    canAdd,
    advance({group,kind,action}){
      const key=JSON.stringify([group,kind,action]);
      const current=now();
      // A late callback must not revive a stalled run, even if the timer
      // is still queued behind synchronous work on the service event loop.
      if(closed||seen.has(key)||current>=stopAt)return;
      if(current-last>=idleMs)draining=true;
      seen.add(key);
      last=current;
      arm();
    },
    close(){closed=true;clearTimeout(timer);}
  };
}

// No new permission is issued here. This is called only on an authenticated,
// exclusively reserved write connection, before acknowledging a dispatch.
export function tripJournal({db,schema},run,account,options={}) {
  const {batch,checks,prior}=options;
  const progress=options.strict?(options.progress??tripProgress()):undefined;
  const table=schema+'.trip_pending';
  db.exec(`CREATE TABLE IF NOT EXISTS ${table}(run TEXT PRIMARY KEY, salt TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ${schema}.trip_secret(key INTEGER PRIMARY KEY, secret TEXT NOT NULL)`);
  db.prepare(`INSERT OR IGNORE INTO ${schema}.trip_secret VALUES (1,?)`).run(randomBytes(32).toString('hex'));
  const {secret}=db.prepare(`SELECT secret FROM ${schema}.trip_secret WHERE key=1`).get();
  const salt=scopeKey(secret,['trip',batch?.id??run]);
  const key=(group,id)=>{
    requireThat(valid(group)&&typeof id==='string'&&id.trim()&&id.length<=1024);
    return scopeKey(salt,[group,id]);
  };
  const owner=scopeKey(salt,['account',account]);
  const events=[],base=[],intents=new Set(),exclude=[];
  if(prior?.owner) {
    requireThat(prior.owner===owner,'ACCOUNT');
    if(batch.round===5)exclude.push(...prior.targets);
  }
  const persist=()=>requireThat(db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?,?)`)
    .run(run,salt,JSON.stringify(events)).changes===1,'STORAGE');
  return {
    context:{salt,exclude,...(progress&&{progressWatch:true})},
    canAdd:()=>progress?.canAdd()??true,
    begin(){
      requireThat(base.length>0&&base.length===events.length,'BASELINE');
      const names=base.flatMap(x=>x.checks);
      requireThat(new Set(names).size===names.length&&(!checks?.length||equal(names,checks)),'LABELS');
      if(batch)requireThat(profile(base)===profiles[batch.round-1],'PROFILE');
      validateBatchBaseline(base,prior,owner);
      persist();
    },
    record(input,started){
      requireThat(events.length<256&&valid(input?.group),'EVENT');
      const {group,kind}=input;
      const frame={group,kind,seq:events.length+1,at:Date.now()};
      const baseline=base.find(x=>x.group===group);
      if(kind==='baseline'){
        requireThat(!started&&!baseline&&base.length<21&&Array.isArray(input.checks)&&
          input.checks.length===3&&input.checks.every(valid),'BASELINE');
        frame.checks=input.checks;
      }else requireThat(started&&baseline,'SCOPE');
      if(['baseline','added','removed','verified'].includes(kind)){
        requireThat(Array.isArray(input.ids)&&input.ids.length<=(kind==='added'?513:512)&&input.empty===(input.ids.length===0),'FRAME');
        frame.ids=input.ids.map(x=>key(group,x));
        frame.empty=input.empty;
      }
      if(kind==='baseline')base.push(frame);
      else if(kind!=='verified'){
        frame.target=key(group,input.target);
        if(kind==='intent'||kind==='receipt'){
          const {phase,action}=input;
          requireThat(['add','remove'].includes(action)&&['business','cleanup'].includes(phase),'ACTION');
          if(options.strict&&kind==='intent'&&phase==='business'&&action==='add')
            requireThat(progress.canAdd(),'BUDGET');
          const ref=JSON.stringify([group,action]);
          if(kind==='intent'){
            requireThat(!intents.has(ref),'REPLAY');
            if(action==='add')requireThat(phase==='business'&&!baseline.ids.includes(frame.target)&&!exclude.includes(frame.target),'CANDIDATE');
            else requireThat(events.some(e=>e.kind==='intent'&&e.action==='add'&&e.group===group&&e.target===frame.target),'TARGET');
            intents.add(ref);
          } else {
            const last=events.at(-1);
            requireThat(last?.kind==='intent'&&last.group===group&&last.phase===phase&&last.action===action&&
              last.target===frame.target&&['unknown','returned'].includes(input.outcome),'RECEIPT');
            frame.outcome=input.outcome;
          }
          Object.assign(frame,{action,phase});
        }else{
          requireThat(['added','detail','removed'].includes(kind)&&valid(input.label),'EVENT');
          frame.label=input.label;
          if(kind==='detail')frame.expectedTarget=key(group,input.expectedTarget);
        }
      }
      events.push(frame);
      // Save the mutation obligation before dispatch, including compensation.
      if(started)persist();
      progress?.advance(frame);
    },
    result(sealed){return {owner,events,sealed};}
  };
}

export function pendingTrip({db,schema},run){
  if(!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='trip_pending'`).get())return;
  const row=db.prepare(`SELECT salt,body FROM ${schema}.trip_pending WHERE run=?`).get(run);
  if(row){
    const events=JSON.parse(row.body);
    requireThat(/^[a-f0-9]{64}$/.test(row.salt)&&Array.isArray(events)&&events.length>0&&
      events.every((e,i)=>e?.seq===i+1)&&events[0].kind==='baseline','STORAGE');
    return {salt:row.salt,events};
  }
}

// Persist a separate recovery dispatch under the original account lock.
// Once any removal could have been sent, only readback may discharge it.
export function beginTripCleanup(store,run) {
  const pending=pendingTrip(store,run);
  if(!pending)return;
  const {events}=pending;
  const adds=events.filter(e=>e.kind==='intent'&&e.action==='add'&&
    !events.some(r=>r.kind==='intent'&&r.group===e.group&&r.action==='remove'));
  requireThat(adds.length===1,'REPLAY');
  events.push({...adds[0],seq:events.length+1,phase:'cleanup',action:'remove',at:Date.now()});
  requireThat(store.db.prepare(`UPDATE ${store.schema}.trip_pending SET body=? WHERE run=?`)
    .run(JSON.stringify(events),run).changes===1,'STORAGE');
}

export function closeTrip(db,schema,run){
  if(db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name='trip_pending'`).get())
    db.prepare(`DELETE FROM ${schema}.trip_pending WHERE run=?`).run(run);
}

export function deviceAudit(path){
  // The temporary journal is removed on release. Keep only a fixed reason,
  // never a partial counter, untrusted action name, file path or session id.
  const invalid=auditIssue=>({complete:false,auditIssue});
  try{
    const stat=lstatSync(path);
    requireThat(stat.isFile()&&stat.nlink===1&&stat.size<=2*1024*1024);
    const text=readFileSync(path,'utf8');
    requireThat(text.endsWith('\n'));
    const items=text.trimEnd().split('\n').map(s=>JSON.parse(s));
    const session=items[0]?.session;
    let open,restarts=0,retries=0,launches=0,processState,taps=0,mutations=0,lastMutation=0,deviceSeq=0,terminated=false;
    if(items[0]?.kind!=='launch'||items[0].phase!=='start')return invalid('launch');
    if(!valid(session)||items.at(-1)?.kind!=='closed')return invalid('closure');
    for(const [i,{session:id,seq,kind,phase}] of items.entries()){
      if(id!==session||seq!==i+1)return invalid('sequence');
      if(kind==='mutation') {
        // The driver serializes dispatches. A replayed marker cannot borrow
        // the same tap twice, even if other navigation raised the total.
        if(open||phase!=='done'||items[i].taps!==1||taps<=lastMutation)return invalid('mutation');
        lastMutation=taps;
        mutations++;
        continue;
      }
      if(items[i].deviceSeq!==++deviceSeq)return invalid('deviceSequence');
      if(['closed','processStable','processChanged','processUnknown','retry'].includes(kind)){
        if(phase!=='done'||(kind==='closed'&&i!==items.length-1))return invalid('closure');
        if(kind==='retry')retries++;
        if(kind.startsWith('process')) {
          if(i!==items.length-2)return invalid('processOrder');
          processState=kind==='processStable'?'stable':kind==='processChanged'?'changed':'unknown';
        }
        continue;
      }
      if(kind==='terminate'&&phase==='done')terminated=true;
      if(kind==='restart'&&phase==='done'){restarts++;terminated=false;}
      if(!['launch','restart','terminate','tap','fill','scroll','back','keyboard','dialog'].includes(kind))return invalid('action');
      if(phase==='start'){if(open)return invalid('overlap');open=kind;continue;}
      if(open!==kind)return invalid('actionOrder');
      if(phase!=='done')return invalid(phase==='blocked'?'blocked':phase==='unknown'?'unconfirmed':'phase');
      open=undefined;
      if(kind==='launch')launches++;
      if(kind==='tap')taps++;
    }
    return {complete:!terminated&&processState==='stable'&&launches>=1&&!open,
      processState:processState??'unknown',explicitRestarts:restarts,
      restarts:restarts||(processState==='changed'?1:0),retries,taps,mutations};
  }catch{return invalid('journal');}
}

// Keep verdicts separate. In particular successful cleanup never upgrades a
// failed cancellation. Absent evidence must never be interpreted as zero.
const opaque=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);

// Host evidence is independent of the business verdict. Its absence must
// neither promote a run nor invalidate the service's own restoration proof.
export const deliveryKey=(source,turn)=>hash([manifest.id,source,turn]);
export function reviewDelivery(db,params,runId,acceptance,root=process.env.DOLINA_DATA_DIR) {
  const key=params.receiptKey, batch=acceptance.stability;
  if(!root||!opaque(key)||(params.stability&&!batch))return;
  try{
    const path=join(root,'turn-receipts',key+'.json');
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1||stat.size>16384)return;
    const record=JSON.parse(readFileSync(path,'utf8'));
    if(record?.key!==key||!Array.isArray(record.results)||!record.results.length||record.results.length>32)return;
    const ids=new Map(record.results.map(e=>[e.id,e]));
    if(ids.size!==record.results.length||!ids.has(runId))return;
    const reasons=[];
    if(record.clean!==true)reasons.push('unfinished');
    if(record.answer!==true)reasons.push('answer');
    if(record.sameRoute!==true)reasons.push('route');
    if(record.intervened!==false)reasons.push('intervention');
    const check=id=>{
      const item=ids.get(id);
      return item?.reported===true&&item.referenced===true;
    };
    if(!check(runId))reasons.push('reference');
    const trip=acceptance.roundTrip;
    const single=reasons.length?'incomplete':'verified';
    if(batch){
      if(batch.status!=='complete'||batch.completed!==profiles.length||batch.target!==profiles.length||
        batch.rounds.length!==profiles.length||new Set(batch.rounds.map(r=>r.runId)).size!==profiles.length||
        !batch.rounds.some(r=>r.runId===runId)||
        batch.rounds.some(({runId:id,round,state,verified,required,recovered},i)=>!check(id)||
          state!=='passed'||round!==i+1||recovered!==true||verified!==required||!Number.isSafeInteger(required)||required<1||
          JSON.parse(db.prepare('SELECT params FROM runs WHERE id=?').get(id).params).receiptKey!==key))
        reasons.push('batch');
      batch.hostReview=reasons.length?'incomplete':'verified';
    }
    trip.hostReview=single;
    acceptance.delivery={status:batch?.hostReview??trip.hostReview,reasons,
      scope:'conversation',eligible:!reasons.length&&trip.eligible===true&&acceptance.fullRegression===true};
  }catch{ /* Old, unreadable or incomplete evidence stays unverified. */ }
}
const validBaseline=b=>valid(b.group)&&Array.isArray(b.checks)&&b.checks.length===3&&b.checks.every(valid)&&
  Array.isArray(b.ids)&&b.ids.length<=512&&b.ids.every(opaque)&&b.empty===(b.ids.length===0);

export function assessTrip({params,acceptance,cases,targets,inputs,build,journal,audit,released,durationMs,assisted}){
  const reasons=new Set(),fail=reason=>reasons.add(reason);
  if(params.accountContract&&audit?.loginRestored!==true)fail('login');
  const required=labels(params),attempt=cases[0]?.attempts?.[0],checks=attempt?.checks??[];
  const events=Array.isArray(journal?.events)?journal.events.filter(e=>e&&typeof e==='object'):[];
  const base=events.filter(e=>e.kind==='baseline'&&validBaseline(e));
  if(events.length!==journal?.events?.length||base.length>21||!opaque(journal?.owner)||
      events.some(e=>e.kind==='baseline'&&!validBaseline(e)))fail('sequence');
  const device=targets?.android;
  if(!params.catalogKey||params.purpose==='debug'||params.previous||params.partialSelection||
      !params.writeBinding||params.repeat!==1||params.retries!==0||!equal(params.projects,['android']))fail('scope');
  if(!acceptance.fullRegression||!acceptance.allVerified||cases.length!==1||cases[0]?.attempts?.length!==1||
      cases[0]?.project!=='android'||attempt?.status!=='passed')fail('formal');
  if(!inputs||attempt?.code?.state!=='matched')fail('code');
  if(!device?.device||device.deviceKind!=='device'||device.state!=='installed'||!device.appId||!device.version||!device.build)fail('build');
  if(params.unattended){
    if((params.purpose??'regression')!=='regression'||params.assistance||params.source||params.repair)fail('scope');
    if(!opaque(params.tripService))fail('code');
    if(!device||device.device!==params.androidDevice||device.appId!==(params.appId??params.appIds?.android)||
      build!==hash([device.device,device.appId,device.version,device.build,inputs]))fail('build');
    if(params.stability&&(!base.length||profile(base)!==profiles[params.stability.round-1]))fail('profile');
    if(!Number.isSafeInteger(audit?.retries)||audit.retries<0)fail('device');
    if(assisted!==false)fail('assistance');
  }
  if(!required.length||!equal(required,base.flatMap(b=>b.checks))||!equal(required,checks.map(c=>c.label))||
      new Set(required).size!==required.length||checks.some(c=>c.expected!=='match'||c.actual!=='match'))fail('checks');
  if(journal?.sealed!==true||!base.length||acceptance.unresolved?.length)fail('recovery');
  if(released!==true)fail('release');
  if(params.unattended&&audit?.mutations!==base.length*2)fail('dispatch');
  if(audit?.complete!==true||audit.restarts!==0||!Number.isSafeInteger(audit.taps)||audit.taps<2*base.length)fail('device');
  if(assisted)fail('assistance');
  if(!Number.isFinite(durationMs)||durationMs<0)fail('budget');
  if(!events.length||events.some((e,i)=>e.seq!==i+1)||!equal(events.slice(0,base.length).map(e=>e.kind),base.map(e=>e.kind))||
    new Set(base.map(b=>b.group)).size!==base.length||events.length!==base.length*9)fail('sequence');
  const groups=base.map((b,i)=>{
    const group=b.group;
    // An omitted group never shifts later evidence into its position.
    const seq=events.filter(e=>e.group===group&&e.kind!=='baseline'&&e.kind!=='verified');
    if(!seq.length||seq.some((e,j)=>e.seq!==base.length+i*7+j+1))fail('sequence');
    const [add,ack,after,detail,remove,done,end]=seq;
    const target=add?.target;
    const verified=events.find(e=>e.kind==='verified'&&e.group===group);
    if(verified?.seq!==base.length*8+i+1)fail('sequence');
    if(!equal(b.ids,verified?.ids)||verified?.kind!=='verified'||verified.group!==group||verified.empty!==b.empty)fail('recovery');
    if(seq.length!==7||!opaque(target)||b.ids.includes(target)||
      [add,ack,remove,done].some((e,j)=>e.kind!==(j%2?'receipt':'intent')||e.phase!=='business'||
        e.action!==(j<2?'add':'remove')||e.target!==target||j%2&&e.outcome!=='returned'))fail('dispatch');
    const ok=[
      after?.kind==='added'&&after.target===target&&after.empty===false&&equal(after.ids,[...b.ids,target]),
      detail?.kind==='detail'&&detail.target===target&&detail.expectedTarget===target,
      end?.kind==='removed'&&end.target===target&&equal(end.ids,b.ids)&&end.empty===b.empty
    ];
    if(!ok.every(Boolean)||[after,detail,end].some((e,j)=>e?.label!==b.checks[j]))fail('membership');
    // Independent groups retain their actual matching observations even on
    // a failed attempt. Never present a skipped check as a business failure.
    const verifiedChecks=b.checks.filter((label,j)=>ok[j]&&[after,detail,end][j]?.label===label&&
      checks.filter(c=>c.label===label).length===1&&checks.some(c=>c.label===label&&c.actual==='match'&&c.expected==='match'));
    // A later observation is diagnostic only. It must never replace the
    // snapshot on the normal path or imply that a particular layer failed.
    const observations={};
    for(const frame of [after,end,verified]){
      if(!['added','removed','verified'].includes(frame?.kind)||!Array.isArray(frame.ids))continue;
      const relation=equal(frame.ids,b.ids)?'baseline':
        target&&!b.ids.includes(target)&&equal(frame.ids,[...b.ids,target])?'baseline+target':'other';
      observations[frame.kind]={count:frame.ids.length,relation};
    }
    return {group,before:b.ids.length,verified:verifiedChecks.length,observations,
      missing:b.checks.filter(label=>!checks.some(c=>c.label===label)),
      failed:b.checks.filter(label=>checks.some(c=>c.label===label)&&!verifiedChecks.includes(label))};
  });
  return {eligible:reasons.size===0,reasons:[...reasons],groups,required:required.length,
    observed:checks.length,unobserved:required.filter(label=>!checks.some(c=>c.label===label)),
    recovered:!reasons.has('recovery'),device:audit??{complete:false},durationMs,assisted,
    ...(params.stability&&{round:params.stability.round,profile:base.length?profile(base):'unknown'}),
    hostReview:'required'};
}

// Batch ownership and comparison material stay in the service. The fourth
// and fifth rounds revisit accounts from rounds one and three respectively.
function priorRound(completed){
  if(!completed.length)return;
  const first=completed[0];
  const ref=completed.length===3?first:completed.length===4?completed[2]:undefined;
  return {build:first.build,contract:first.base,
    ...(ref&&{owner:ref.owner,baseline:ref.base,targets:ref.targets})};
}

// Use the same guard before the first write and when replaying durable facts.
// A new object replacing one original cannot be hidden by an equal row count.
function validateBatchBaseline(base,prior,owner){
  if(!prior)return;
  if(prior.owner)requireThat(prior.owner===owner,'ACCOUNT');
  requireThat(base.length===prior.contract.length&&base.every(b=>
    isDeepStrictEqual(prior.contract.find(x=>x.group===b.group)?.checks,b.checks)),'GROUPS');
  if(prior.baseline)requireThat(base.every(b=>
    equal(prior.baseline.find(x=>x.group===b.group)?.ids,b.ids)),'BASELINE');
}

const fixed=p=>hash([p.catalogKey,p.catalogId,p.file,p.grep,p.androidDevice,p.appId??p.appIds?.android,
  p.environment,p.requiredChecks,p.requiredChecksByProject?.android,p.team?.scope,p.team?.digest,p.tripService,
  ...(p.accountContract?[p.accountContract,p.receiptKey]:[])]);
function batchRows(db,batch){
  return db.prepare(`SELECT r.id,r.state,r.params,o.conversation FROM runs r
    LEFT JOIN run_origins o ON o.run=r.id WHERE json_extract(r.params,'$.stability.id')=?
    ORDER BY r.rowid LIMIT ?`).all(batch.id,profiles.length+1);
}

// Read the same report used to finish this run. A green status, a sealed
// recovery marker or a count of observations cannot replace the full proof.
function checkRound(db,row,params,conversation,review,completed,summary){
  const old=JSON.parse(row.params),round=completed.length+1;
  requireThat(row.conversation===conversation&&old.unattended===true&&old.stability.round===round&&
    fixed(params)===fixed(old)&&!completed.some(r=>r.runId===row.id||r.binding===old.writeBinding),'PREFIX');
  validateTrip(old,conversation);
  if(summary)Object.assign(summary,{runId:row.id,round,state:row.state});
  else requireThat(row.state==='passed','PREFIX');
  requireThat(typeof review==='function','PROOF');
  const report=review(row.id);
  const trip=report?.acceptance?.roundTrip;
  if(summary&&trip&&report.run?.runId===row.id)Object.assign(summary,{
    profile:trip.profile,required:trip.required,verified:trip.groups.reduce((n,g)=>n+g.verified,0),recovered:trip.recovered,
    restarts:trip.device.restarts,retries:trip.device.retries,mutations:trip.device.mutations,
    durationMs:trip.durationMs,assisted:trip.assisted,...(trip.reasons.length&&{reasons:trip.reasons})});
  requireThat(row.state==='passed','PREFIX');
  requireThat(report?.run?.runId===row.id&&report.run.state==='passed'&&trip?.eligible===true&&
    trip.round===round&&report.acceptance.fullRegression===true,'PROOF');
  const records=db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='trip.result' LIMIT 2").all(row.id);
  requireThat(records.length===1,'PROOF');
  const evidence=JSON.parse(records[0].body);
  requireThat(evidence.runId===row.id&&evidence.assisted===false&&evidence.released===true&&
    evidence.journal?.sealed===true&&evidence.audit?.complete===true,'PROOF');
  const prior=priorRound(completed);
  requireThat(evidence.build===verifyTarget(report.run.targets?.android,prior,report.run.inputDigest),'BUILD');
  const {owner,events}=evidence.journal;
  const base=events.filter(e=>e.kind==='baseline');
  const targets=events.filter(e=>e.kind==='intent'&&e.action==='add').map(e=>e.target);
  requireThat(profile(base)===profiles[round-1]&&targets.length===base.length,'PROFILE');
  validateBatchBaseline(base,prior,owner);
  if(round===5)requireThat(targets.every(t=>!prior.targets.includes(t)),'CANDIDATE');
  completed.push({runId:row.id,binding:old.writeBinding,build:evidence.build,owner,base,targets});
}

// A failed preflight has no run or events. Use the existing writer's
// timestamped options, so both legacy and native owners keep the same record.
// Never persist the error text, account, device, request or suite paths.
const preflightKey=id=>'tripPreflight:'+hash(id)+':';
const preflightReasons=['SETUP_REQUIRED','ROUNDTRIP_INPUT','DEVICE_UNREGISTERED'];
function blockedRound(db,batch,conversation,requestId){
  const prefix=preflightKey(batch.id);
  const saved=db.prepare('SELECT name,value FROM runtime_options WHERE name GLOB ? LIMIT 2').all(prefix+'*');
  if(!saved.length){
    if(requestId)requireThat(!db.prepare('SELECT 1 FROM runtime_options WHERE name GLOB ?')
      .get('tripPreflight:*:'+hash(requestId)),'REQUEST');
    return;
  }
  const [{name,value:at}]=saved;
  const [origin,contract,n,reason,request,...rest]=name.slice(prefix.length).split(':');
  const round=Number(n);
  requireThat(origin===hash(conversation),'PREFIX');
  requireThat(saved.length===1&&!rest.length&&opaque(contract)&&opaque(request)&&preflightReasons.includes(reason)&&
    Number.isInteger(round)&&round>0&&round<=profiles.length&&Number.isSafeInteger(at),'PROOF');
  return {round,reason,at,contract};
}
const stopped=({round,reason})=>'ROUNDTRIP_PREFLIGHT · 第 '+round+' 轮预检受阻（'+reason+
  '），本批次已停止。未生成本轮运行编号，未消耗本轮身份核实。';

// Only an otherwise valid next request can stop a batch. Under the same
// writer lock as start(), recheck for a winning peer and replay its receipt.
export function tripPreflight(db,params,conversation,requestId,review,prior){
  const batch=params?.stability;
  if(!batch)return message=>{throw Error(message);};
  const block=blockedRound(db,batch,conversation,requestId);
  if(block)throw Error(stopped(block));
  return message=>{
    const reason=message.split(' ')[0];
    if(!preflightReasons.includes(reason))throw Error(message);
    db.exec('BEGIN IMMEDIATE');
    try{
      const replay=prior();
      if(replay){db.exec('COMMIT');return replay;}
      // No valid plan exists for a typo or emulator on the first request.
      // Later rounds have to match the original registered physical target.
      if(batch.round===1&&!db.prepare("SELECT 1 FROM devices WHERE key=? AND json_extract(model,'$.kind')='device'")
        .get('android:'+params.androidDevice))throw Error(message);
      reserveRound(db,params,conversation,review,requestId);
      const suffix=[hash(conversation),fixed(params),batch.round,reason,hash(requestId)].join(':');
      mutation(db,'retentionOption').run(preflightKey(batch.id)+suffix,Date.now());
      db.exec('COMMIT');
    }catch(error){
      if(db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    throw Error(message+' · '+stopped({...batch,reason}));
  };
}

// Runs.start holds the INSERT transaction while reserving the next round.
export function reserveRound(db,params,conversation,review,requestId){
  const batch=params.stability;
  if(!batch)return;
  const block=blockedRound(db,batch,conversation,requestId);
  if(block)throw Error(stopped(block));
  const rows=batchRows(db,batch);
  requireThat(rows.length===batch.round-1,'ORDER');
  const completed=[];
  for(const row of rows)checkRound(db,row,params,conversation,review,completed);
  requireThat(!completed.some(r=>r.binding===params.writeBinding),'PREFIX');
  return priorRound(completed);
}

// Bounded to the declared five rows. Never publish private ids, fingerprints,
// account references or the underlying journal in a reconnect response.
export function batchSummary(db,params,conversation,review){
  const completed=[],rounds=[];
  const result=(status,reason)=>({status,completed:completed.length,target:profiles.length,rounds,
    ...(reason&&{reason}),hostReview:'required'});
  try{
    const rows=batchRows(db,params.stability);
    const block=blockedRound(db,params.stability,conversation);
    requireThat((rows.length||block)&&rows.length<=profiles.length,'ORDER');
    for(const row of rows){
      requireThat(row.conversation===conversation,'PREFIX');
      if(['queued','running','building','cancelling'].includes(row.state))return result('pending');
      const entry={};
      try{checkRound(db,row,params,conversation,review,completed,entry);}
      finally{if(entry.runId)rounds.push(entry);}
    }
    if(block){
      requireThat(block.round===completed.length+1&&block.contract===fixed(params),'PREFIX');
      const {round,reason,at}=block;
      rounds.push({round,state:'blocked',phase:'preflight',reason,at});
      return result('stopped',reason);
    }
    return result(completed.length===profiles.length?'complete':'pending');
  }catch(error){
    return result('stopped',/^ROUNDTRIP_[A-Z]+$/.test(error.message)?error.message:'ROUNDTRIP_PROOF');
  }
}

export function validateTrip(p,conversation){
  if(!p.unattended)return;
  const checks=labels(p);
  requireThat(conversation&&p.catalogKey&&p.androidDevice&&(p.appId||p.appIds?.android)&&p.writeBinding&&
    p.purpose!=='debug'&&!p.assistance&&!p.source&&!p.repair&&!p.previous&&!p.partialSelection&&equal(p.projects,['android'])&&
    !p.retries&&p.repeat===1&&checks.length>0&&checks.length%3===0&&new Set(checks).size===checks.length,'SCOPE');
  const b=p.stability;
  if(b!==undefined)requireThat(b&&typeof b.id==='string'&&/^[a-zA-Z0-9_-]{8,80}$/.test(b.id)&&
    Object.keys(b).length===2&&Number.isInteger(b.round)&&b.round>=1&&b.round<=profiles.length,'BATCH');
}

export function verifyTarget(target,prior,inputs){
  requireThat(inputs,'INPUT');
  requireThat(target?.deviceKind==='device'&&target.device&&target.appId&&target.state==='installed','TARGET');
  requireThat(target.build&&target.version,'BUILD');
  const build=hash([target.device,target.appId,target.version,target.build,inputs]);
  if(prior)requireThat(prior.build===build,'BUILD');
  return build;
}

export function serviceDigest(){
  // Cover the installed service including target resolution, device leases,
  // the bundled index and writer operations. Paths and mtimes are irrelevant.
  const files=readdirSync(new URL('./',import.meta.url)).filter(f=>/^[\w.-]+\.(?:cjs|mjs|json)$/.test(f)).sort();
  return hash(files.map(file=>[file,createHash('sha256').update(readFileSync(new URL(file,import.meta.url))).digest('hex')]));
}
