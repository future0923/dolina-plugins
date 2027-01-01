// Keep the wire-level lifecycle for older clients. Classify the final attempt
// of each case independently of whether the runner itself exited normally.
const cache=new WeakMap();
export function outcome(db,run,state) {
  if(!['passed','failed','error'].includes(state))return state;
  if(!cache.has(db))cache.set(db,new Map());
  const results=cache.get(db);
  const key=run+':'+state;
  if(results.has(key))return results.get(key);
  const result=classify(db,run,state);
  if(results.size>=256)results.delete(results.keys().next().value);
  results.set(key,result);
  return result;
}
// The write guard records its final decision about an interrupted write as a
// preflight error once the cases have ended. That describes data disposal.
// Use this only where the cases' own result matters and disposal is proven
// separately.
export function caseOutcome(db,run,state) {
  if(!['passed','failed','error'].includes(state))return state;
  return classify(db,run,state,true);
}
function classify(db,run,state,skipDisposal=false) {
  const cases=new Map();
  let blocked=false;
  const events=db.prepare(`SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')
    IN ('case.begin','case.end','runner.error','source.failure','step.end','step.begin') ORDER BY seq`);
  for(const row of events.iterate(run)) {
    const e=JSON.parse(row.body);
    if(skipDisposal&&e.kind==='runner.error'&&e.pendingWriteRunId===run&&e.interruptedWrite!=null)continue;
    if(e.kind==='source.failure'||e.kind==='runner.error'&&['preflight','building'].includes(e.phase))blocked=true;
    if(e.kind==='case.begin')cases.set(e.caseId,{expect:new Set(),manual:false,attempt:e.attempt??0});
    const c=cases.get(e.caseId);
    if(!c||e.attempt!=null&&e.attempt!==c.attempt)continue;
    if(e.kind==='step.begin'&&(e.category==='expect'||e.semantic==='assertion'))c.expect.add(e.stepId);
    if(e.kind==='step.begin'&&typeof e.title==='string'&&e.title.startsWith('人工操作 · '))c.manual=true;
    if(e.kind==='step.end'&&e.error&&c.expect.has(e.stepId))c.assertion=true;
    if(e.kind==='case.end') {
      c.executed=!['skipped','interrupted'].includes(e.result);
      if(e.outcome==='unexpected')c.failure=/APP_NOT_INSTALLED|APP_LAUNCH_FAILED|DEVICE_OFFLINE|APP_CHECK_FAILED|Simulator device failed to launch [\w.-]+|Unable to launch application because it is not installed|人工操作超时|需要人工操作，请从交互会话运行/i.test(e.error)||(c.manual&&/TimeoutError:\s*Step timeout/i.test(e.error))
        ?'blocked':c.assertion||/AssertionError|expect\(.*\)\./.test(e.error)?'assertion_failed':'case_error';
      if(e.prerequisiteBlocked&&!c.assertion)c.failure='blocked';
      if(e.groupAssertionFailed)c.failure='assertion_failed';
    }
  }
  const all=[...cases.values()];
  if(blocked||all.some(c=>c.failure==='blocked'))return 'blocked';
  if(all.some(c=>c.failure==='case_error'))return 'case_error';
  if(all.some(c=>c.failure==='assertion_failed'))return 'assertion_failed';
  if(state==='error')return 'case_error';
  if(!all.some(c=>c.executed))return 'not_run';
  return state;
}
