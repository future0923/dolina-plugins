// One write scope for independent collection groups. Object identities stay in
// the private sink. Public assertions use fixed labels and comparison outcomes.
const valid = id => typeof id==='string' && !!id.trim();
function requireProof(ok,code) {
  if(!ok)throw Error('ROUNDTRIP_'+code);
}

function frameIds(frame) {
  if(frame?.complete!==true || frame.fresh!==true || !Array.isArray(frame.ids))return;
  const ids=Object.freeze([...frame.ids]);
  if(ids.every(valid)&&(ids.length?frame.empty!==true:frame.empty===true))return ids;
}

// Compare only. A matching delta never grants ownership, authorization or a
// second dispatch. Return raw identity only for the sole local candidate.
export function inspectTripRecovery(original,frames,compareMembership) {
  const incomplete={status:'incomplete'}, conflict={status:'conflict'};
  if(!Array.isArray(original?.events)||typeof original.key!=='function'||
     !Array.isArray(frames)||!frames.length)return incomplete;
  const groups=new Map();
  for(const [i,e] of original.events.entries()) {
    if(e?.seq!==i+1||!valid(e.group))return incomplete;
    const g=groups.get(e.group);
    if(i<frames.length) {
      if(e.kind!=='baseline'||g||!Array.isArray(e.ids)||!Array.from(e.ids).every(valid)||
          e.empty!==(e.ids.length===0))return incomplete;
      groups.set(e.group,{before:e.ids});
      continue;
    }
    if(!g)return incomplete;
    if(e.kind==='intent') {
      if(!valid(e.target))return incomplete;
      if(e.action==='add'&&e.phase==='business'&&!g.add&&!g.before.includes(e.target))g.add=e;
      else if(e.action==='remove'&&['business','cleanup'].includes(e.phase)&&
          !g.remove&&g.add?.target===e.target)g.remove=e;
      else return incomplete;
    } else if(e.kind==='receipt') {
      const intent=g.remove??g.add;
      if(!intent||intent.seq!==i||intent.target!==e.target||intent.action!==e.action||
         intent.phase!==e.phase||!['returned','unknown'].includes(e.outcome))return incomplete;
      g[e.action+'Receipt']=e.outcome;
    } else if(e.kind==='added'||e.kind==='detail') {
      if(!g.addReceipt||g.remove||(e.kind==='added'?e.target:e.expectedTarget)!==g.add.target)return incomplete;
    } else if(e.kind==='removed') {
      if(!g.removeReceipt||e.target!==g.remove.target)return incomplete;
    } else if(e.kind!=='verified')return incomplete;
  }
  let result,unremoved=0;
  for(const frame of frames) {
    const group=frame?.group,g=groups.get(group),ids=frameIds(frame);
    if(!g||!ids)return incomplete;
    groups.delete(group);
    const {before,add,remove,addReceipt,removeReceipt}=g;
    let after;
    try {after=ids.map(id=>original.key(group,id));}
    catch {return incomplete;}
    if(!after.every(valid))return incomplete;
    const matches=added=>compareMembership({before,after,added,complete:true})==='match';
    const restored=matches([]);
    if(!restored&&(!add||!matches([add.target])))return conflict;
    if(!add)continue;
    if(!remove)unremoved++;
    // The original baseline seen immediately after an add may be a stale
    // pre-write view. A missing receipt also needs independent settlement.
    const pending=frame.settled!==true && (addReceipt!=='returned'||
      (remove?removeReceipt!=='returned'||!restored:restored));
    if(restored&&!pending)continue;
    if(result)return conflict;
    if(pending)result={status:'pending',group,action:remove?'remove':'add'};
    else if(remove)return conflict;
    else result={status:'candidate',group,target:ids[after.indexOf(add.target)]};
  }
  if(result?.status==='candidate'&&unremoved!==1)return conflict;
  return result??{status:'restored'};
}

function freezeGroups(groups) {
  requireProof(Array.isArray(groups)&&groups.length,'PLAN');
  const keys=new Set(), labels=new Set();
  return Array.from(groups,g=>{
    requireProof(valid(g?.id)&&!keys.has(g.id)&&Array.isArray(g.checks)&&g.checks.length===3,'GROUP');
    keys.add(g.id);
    for(const label of g.checks) {
      requireProof(valid(label)&&label.length<=180&&label.trim()===label&&!labels.has(label),'LABELS');
      labels.add(label);
    }
    const excludeIds=g.excludeIds??[];
    requireProof(Array.isArray(excludeIds)&&Array.from(excludeIds).every(valid),'EXCLUDE');
    const group={id:g.id,checks:Object.freeze([...g.checks]),excludeIds:[...excludeIds]};
    for(const name of ['candidates','locate','act','read','openFromList','owns']) {
      requireProof(typeof g[name]==='function','ADAPTER');
      group[name]=g[name].bind(g);
    }
    return group;
  });
}

export async function runRoundTrip({groups:input,requireEmpty=false,...scope},runtime) {
  const groups=freezeGroups(input);
  requireProof(typeof requireEmpty==='boolean' &&
    ['withTestData','check','precondition','compareMembership','selectCandidate','record']
      .every(name=>typeof runtime?.[name]==='function'),'PLAN');
  const {signal,compareMembership,selectCandidate}=runtime;
  const before=new Map();
  let pending, verifyIdentity, stopped=false;

  // Failed identity or journal checks abort the whole scope, even if the
  // failure happened before the first dispatch. A reply may arrive late.
  const active=()=>{
    signal?.throwIfAborted();
    requireProof(!stopped,'STOPPED');
  };
  async function guarded(operation) {
    active();
    try {await operation();}
    catch(error) {stopped=true;throw error;}
    active();
  }
  const record=event=>guarded(()=>runtime.record(event));
  const identity=()=>guarded(()=>verifyIdentity());

  async function read(g,stage,target) {
    active();
    const frame=await g.read(stage,target);
    active();
    const ids=frameIds(frame);
    requireProof(frame?.group===g.id&&ids,'INCOMPLETE');
    return {ids,empty:frame.empty===true,settled:frame.settled===true};
  }

  async function capture() {
    for(const g of groups) {
      const {ids,empty}=await read(g,'baseline');
      before.set(g.id,ids);
      await record({kind:'baseline',group:g.id,checks:g.checks,ids,empty});
    }
    if(requireEmpty) {
      const actual=groups.every(g=>before.get(g.id).length===0);
      await runtime.precondition({label:'各组均为空',actual,expected:true});
      requireProof(actual,'REQUIRES_EMPTY');
    }
    return before;
  }

  const matches=(g,ids,added=[])=>compareMembership({before:before.get(g.id),after:ids,complete:true,added});
  async function check(label,actual) {
    await runtime.check({label,expected:'match',actual});
    requireProof(actual==='match','MISMATCH');
  }

  async function select(g) {
    const exclude=[...before.get(g.id),...g.excludeIds];
    for(let i=0;i<3;i++) {
      await identity();
      active();
      // Visiting a detail invalidates the candidate frame. Reacquire it.
      const batch=await g.candidates();
      active();
      requireProof(batch?.group===g.id,'CANDIDATES');
      const pick=selectCandidate({complete:batch.complete,rows:batch.rows,exclude,
        key:r=>r?.id,eligible:r=>{
          if(runtime.exclude) {
            const excluded=runtime.exclude(g.id,r.id);
            requireProof(typeof excluded==='boolean','EXCLUDE');
            if(excluded)return false;
          }
          return r.eligible;
        }});
      if(pick.status!=='selected')break;
      const target=pick.id;
      const detail=await g.locate('add',target,'business');
      active();
      requireProof(detail?.id===target&&typeof detail.selected==='boolean'&&typeof detail.actionable==='boolean','TARGET');
      if(!detail.selected&&detail.actionable)return target;
      exclude.push(target);
    }
    await runtime.precondition({label:'存在唯一可操作的候选对象',expected:true,actual:false});
    throw Error('ROUNDTRIP_CANDIDATES');
  }

  async function dispatch(g,target,action,phase) {
    const event={group:g.id,target,action,phase};
    await record({...event,kind:'intent'});
    active();
    // Set the one-shot flag before entering project code. From here, even a
    // thrown exception is not evidence that a toggle was never delivered.
    pending={g,target,action,unknown:true};
    let outcome='unknown',failure;
    try {
      const receipt=await g.act(action,target,phase);
      if(receipt===undefined)outcome='returned';
      else requireProof(receipt==='unconfirmed','RECEIPT');
    } catch(error) {
      if(error?.code!=='ACTION_UNCERTAIN')failure=error instanceof Error?error:Error('ROUNDTRIP_DISPATCH');
    }
    pending.unknown=outcome==='unknown';
    await record({...event,kind:'receipt',outcome});
    if(failure)throw failure;
  }

  async function remove(phase) {
    requireProof(pending?.action==='add','REMOVE_REPLAY');
    const {g,target}=pending;
    await identity();
    active();
    const owned=await g.owns(target);
    active();
    requireProof(owned===true,'OWNERSHIP');
    const detail=await g.locate('remove',target,phase);
    active();
    requireProof(detail?.id===target&&detail.selected===true&&detail.actionable===true,'TARGET');
    await dispatch(g,target,'remove',phase);
  }

  async function membership(g,target,kind,label) {
    const {ids,empty,settled}=await read(g,kind,target);
    requireProof(!pending.unknown||settled,'UNCONFIRMED');
    await record({kind,group:g.id,target,label,ids,empty});
    await check(label,matches(g,ids,kind==='added'?[target]:[]));
  }

  async function execute(g) {
    const target=await select(g);
    const [added,opened,removed]=g.checks;
    await dispatch(g,target,'add','business');
    await membership(g,target,'added',added);
    active();
    const detail=await g.openFromList(target);
    active();
    requireProof(detail?.group===g.id&&detail.fromList===true&&valid(detail.id),'DETAIL');
    await record({kind:'detail',group:g.id,label:opened,target:detail.id,expectedTarget:target});
    await check(opened,detail.id===target?'match':'mismatch');
    await remove('business');
    await membership(g,target,'removed',removed);
    pending=undefined;
  }

  // Only independent reads can close an uncertain write. An absent target
  // immediately after dispatch may just mean a delayed insertion.
  function restored(g,frame) {
    if(matches(g,frame.ids)!=='match')return false;
    if(pending?.g===g && (pending.unknown||pending.action==='add')&&!frame.settled)return false;
    return true;
  }

  async function reconcile() {
    const {g,target}=pending;
    await identity();
    const frame=await read(g,'recovery',target);
    if(!restored(g,frame)) {
      if(pending.action!=='add'||frame.ids.filter(x=>x===target).length!==1)return false;
      if(pending.unknown&&!frame.settled)return false;
      await remove('cleanup');
      if(!restored(g,await read(g,'recovery',target)))return false;
    }
    pending=undefined;
    return true;
  }

  async function work(verify) {
    active();
    verifyIdentity=verify??runtime.verifyIdentity;
    requireProof(typeof verifyIdentity==='function','IDENTITY');
    const failures=[], observations=[];
    // Playwright retains just the outer AggregateError in some reports.
    // Include only bounded counters and ordinal positions, never raw errors,
    // card titles, method parameters or identifiers from a private scope.
    function failed(error,index,cleanup=false) {
      failures.push(error);
      const p=error?.waitProgress;
      const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=1000000;
      if(!p||!count(p.completed)||!count(p.matched)||p.matched>p.completed)return;
      const stage=cleanup?'恢复':pending?'操作后':'操作前';
      const extra=count(p.scrollOnly)&&p.scrollOnly>0&&p.scrollOnly<=p.completed?
        '，仅屏外标记 '+p.scrollOnly+' 帧':'';
      observations.push('第 '+(index+1)+' 组'+stage+'，观察 '+p.completed+' 次，命中 '+p.matched+' 次'+extra);
    }
    for(const [index,g] of groups.entries()) {
      try {await execute(g);}
      catch(error) {
        failed(error,index);
        if(stopped||signal?.aborted)break;
        if(pending) {
          try {if(!await reconcile())break;}
          catch(cleanupError) {failed(cleanupError,index,true);break;}
        }
      }
    }
    if(failures.length===1)throw failures[0];
    if(failures.length)throw new AggregateError(failures,['ROUNDTRIP_FAILED',...observations.slice(0,12)].join(' · '));
  }

  async function verify() {
    let ok=true;
    for(const g of groups) {
      const frame=await read(g,'verified',pending?.g===g?pending.target:undefined);
      if(!restored(g,frame))ok=false;
      await record({kind:'verified',group:g.id,ids:frame.ids,empty:frame.empty});
    }
    // No generic baseline reset. A targeted compensation, if safe, was
    // attempted while the original target was still bound in reconcile().
    return ok?true:undefined;
  }
  active();
  await runtime.withTestData({...scope,capture,verify,
    restore:async()=>{throw Error('ROUNDTRIP_UNVERIFIED');}},work);
}
