import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {cpSync,symlinkSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const plugin=process.env.TESTLAB_STAGED_PLUGIN?pathToFileURL(join(process.env.TESTLAB_STAGED_PLUGIN,'dolina-plugin.json')):
  new URL('../packages/plugin/dolina-plugin.json',import.meta.url);
let kit=new URL('templates/project/kit/',plugin);
if(process.env.TESTLAB_STAGED_PLUGIN){
  // Resolve the kit's Playwright peer in a throwaway project. Do not add
  // dependencies or any other files to an immutable package.
  const dir=mkdtempSync(join(tmpdir(),'testlab-batch-'));
  test.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(kit,join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'junction');
  kit=pathToFileURL(join(dir,'kit','index.ts'));
}
const {selectCandidate,compareMembership}=await import(new URL('index.ts',kit));
const {runRoundTrip}=await import(new URL('roundtrip.mjs',kit));
const {assessTrip,batchSummary,deviceAudit,pendingTrip,reserveRound,serviceDigest,tripJournal,tripProgress,validateTrip,verifyTarget}=
  await import(new URL('dist/unattended.mjs',plugin));

// The callbacks stand in for a project adapter. Identity reads deliberately
// leave the current page, and returning the same array tests snapshot isolation.
function fixture(counts=[2,1,0,1]) {
  const events=[],checks=[],writes=[],preconditions=[],reads=[],visits=[],stops=new AbortController();
  let scopes=0,verified,located;
  const groups=counts.map((n,i)=>{
    const id='group'+i;
    const ids=Array.from({length:n},(_,j)=>'original'+j);
    return {
      id,ids,checks:['insert','detail','remove'].map(s=>id+' '+s),
      async read(stage) {
        reads.push([id,stage]);
        return {group:id,complete:true,ids,fresh:true,settled:true,empty:!ids.length};
      },
      async candidates() {
        return {group:id,complete:true,rows:['original0','duplicate','duplicate','alpha','beta','gamma','delta']
          .map(key=>({id:key,eligible:key!=='original0'||ids.includes(key)}))};
      },
      async locate(action,target,phase) {
        located=[id,action,target,phase];
        visits.push(located);
        return {id:target,selected:ids.includes(target),actionable:true};
      },
      async act(action,target,phase) {
        assert.deepEqual(located,[id,action,target,phase]);
        assert.deepEqual(events.at(-1),{kind:'intent',group:id,action,target,phase});
        writes.push(located);
        located=undefined;
        if(action==='add')ids.push(target);
        else ids.splice(ids.indexOf(target),1);
      },
      async openFromList(target) {return {group:id,id:target,fromList:true};},
      async owns() {located=undefined;return true;},
    };
  });
  const runtime={
    selectCandidate,compareMembership,signal:stops.signal,
    async record(event){events.push(event);},
    async check(check) {
      checks.push(check);
      if(check.expected!==check.actual)throw Error('check failed '+check.label);
    },
    async precondition(check) {
      preconditions.push(check);
      if(check.expected!==check.actual)throw Error('prerequisite failed '+check.label);
    },
    async withTestData(plan,work) {
      scopes++;
      runtime.verifyIdentity??=async()=>{located=undefined;};
      const value=await plan.capture();
      try {await work();}
      finally {
        verified=false;
        const result=await plan.verify(value);
        if(result===false)await plan.restore(value);
        verified=result===true;
      }
    },
  };
  const plan={label:'round trip',groups};
  return {plan,groups,runtime,events,checks,preconditions,writes,visits,reads,stops,
    run:()=>runRoundTrip(plan,runtime),get verified(){return verified;},get scopes(){return scopes;}};
}

test('one scope, all baselines before writes, exact three fixed labels regardless of initial shape',async()=>{
  for(const counts of [[2,1,0,1],[0,0,0,0],[1,1,2,3]]) {
    const f=fixture(counts);
    await f.run();
    assert.equal(f.scopes,1);
    assert.equal(f.verified,true);
    assert.deepEqual(f.checks.map(c=>c.label),f.groups.flatMap(g=>g.checks));
    assert.equal(f.checks.length,12);
    assert.deepEqual(f.events.slice(0,4).map(e=>[e.kind,e.ids.length,e.empty]),
      counts.map(n=>['baseline',n,n===0]));
    assert.deepEqual(f.events.slice(-4).map(e=>e.kind),counts.map(()=>'verified'));
    assert.deepEqual(f.writes,f.groups.flatMap(g=>['add','remove'].map(a=>[g.id,a,'alpha','business'])));
    assert.deepEqual(f.groups.map(g=>g.ids.length),counts);
    assert.ok(!/original|alpha/.test(JSON.stringify(f.checks)));
  }
});

test('empty-only contract rejects mixed data before any write and preserves baseline',async()=>{
  const f=fixture();
  f.plan.requireEmpty=true;
  await assert.rejects(f.run(),/prerequisite/);
  assert.equal(f.writes.length,0);
  assert.equal(f.checks.length,0);
  assert.deepEqual(f.groups.map(g=>g.ids.length),[2,1,0,1]);
  const empty=fixture([0]);
  empty.plan.requireEmpty=true;
  await empty.run();
  assert.equal(empty.checks.length,3);
});

test('no incomplete, wrong-group, stale or unsupported empty baseline can open a write',async()=>{
  for(const fields of [{complete:false},{group:'different'},{empty:false},{fresh:false},{ids:[null]}]) {
    const f=fixture();
    const g=f.groups.at(-1);
    g.read=async()=>({group:g.id,complete:true,fresh:true,ids:[],empty:true,...fields});
    await assert.rejects(f.run(),/INCOMPLETE/);
    assert.deepEqual(f.writes,[]);
  }
  const f=fixture();
  f.groups[3].checks[0]=f.groups[0].checks[1];
  await assert.rejects(f.run(),/LABELS/);
  assert.equal(f.scopes,0);
});

test('rejects failed empty presentation after removal, even when later verified',async()=>{
  const f=fixture([0]);
  const g=f.groups[0], read=g.read;
  g.read=async stage=>stage==='removed'?{...await read(stage),empty:false}:read(stage);
  await assert.rejects(f.run(),/INCOMPLETE/);
  assert.equal(f.verified,true);
  assert.equal(f.writes.length,2);
  assert.equal(f.checks.length,2);
});

test('excludes baseline objects, duplicate candidates and per-round exclusions, never attempts a fourth detail',async()=>{
  const f=fixture([1]);
  f.groups[0].excludeIds=['alpha'];
  f.runtime.exclude=(group,id)=>group==='group0'&&id==='beta';
  await f.run();
  assert.equal(f.writes[0][2],'gamma');
  const blocked=fixture([1]);
  const g=blocked.groups[0],locate=g.locate;
  g.locate=async(...args)=>({...await locate(...args),actionable:false});
  await assert.rejects(blocked.run(),/prerequisite/);
  assert.deepEqual(blocked.visits.map(v=>v[2]),['alpha','beta','gamma']);
  assert.equal(blocked.writes.length,0);
});

test('a page with no list blocks just its own checks and is never retried or counted as navigation failure',async()=>{
  const f=fixture([1,0]);
  const [empty,ready]=f.groups;
  const page={arrived:true,fresh:true};
  let reads=0;
  empty.candidates=async()=>{
    reads++;
    return {group:empty.id,page:{...page,empty:true},rows:[],complete:false};
  };
  const candidates=ready.candidates;
  ready.candidates=async()=>({...await candidates(),page});
  await assert.rejects(f.run(),/目标页显示空态/);
  assert.equal(reads,1);
  assert.equal(f.verified,true);
  assert.equal(f.preconditions.length,1);
  assert.deepEqual(f.checks.map(c=>c.label),ready.checks);
  assert.deepEqual(f.visits.map(v=>v[0]),[ready.id,ready.id]);
  assert.deepEqual(f.writes.map(v=>v[0]),[ready.id,ready.id]);
  assert.deepEqual(f.groups.map(g=>g.ids.length),[1,0]);
});

test('stale rows, unfinished loads, missing evidence and exclusions retain distinct private-safe diagnostics',async()=>{
  const cases=[
    [{arrived:false},'其他页面'],
    [{fresh:false},'证据不足'],
    [{loading:true},'仍在加载'],
    [{loadFailed:true},'加载失败'],
    [{empty:true},'证据不足'],
    [{},'没有合格候选',false],
  ];
  const f=fixture(cases.map(()=>0));
  for(const [i,g] of f.groups.entries()){
    const [page,,eligible=true]=cases[i];
    g.candidates=async()=>({group:g.id,page:{arrived:true,fresh:true,...page},
      rows:[{id:'private',eligible}],complete:true});
  }
  await assert.rejects(f.run(),e=>{
    assert.equal(e.errors.length,cases.length);
    assert.doesNotMatch(e.message,/private|group/);
    for(const [i,[,reason]] of cases.entries()){
      assert.match(e.errors[i].message,new RegExp(reason));
      assert.match(e.message,new RegExp('第 '+(i+1)+' 组操作前，[^·]*'+reason));
    }
    return true;
  });
  assert.equal(f.verified,true);
  assert.deepEqual(f.visits,[]);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.checks,[]);
});

test('same-count substitution or duplicate fails. Recovery touches only independently owned additions',async()=>{
  for(const bad of [['other','alpha'],['original0','alpha','alpha']]) {
    const f=fixture([1]),g=f.groups[0],read=g.read;
    g.read=async stage=>stage==='added'?{...await read(stage),ids:bad}:read(stage);
    await assert.rejects(f.run(),/check failed group0 insert/);
    assert.deepEqual(g.ids,['original0']);
    assert.deepEqual(f.writes.map(w=>w[3]),['business','cleanup']);
    assert.equal(f.verified,true);
    assert.equal(f.checks.length,1);
  }
});

test('wrong detail preserves the original failure, compensates exact target and continues independent groups',async()=>{
  const f=fixture([1,0]);
  f.groups[0].openFromList=async()=>({group:'group0',id:'original0',fromList:true});
  await assert.rejects(f.run(),/check failed group0 detail/);
  assert.deepEqual(f.checks.map(c=>c.label),['group0 insert','group0 detail',...f.groups[1].checks]);
  assert.deepEqual(f.writes.map(w=>w.slice(2)),[['alpha','business'],['alpha','cleanup'],['alpha','business'],['alpha','business']]);
  assert.equal(f.verified,true);
});

test('unproven ownership, hidden remove or wrong identity leaves target pending and blocks later writes',async()=>{
  for(const mode of ['owns','covered','identity']) {
    const f=fixture([1,0]),g=f.groups[0],locate=g.locate;
    if(mode==='owns')g.owns=async()=>false;
    if(mode==='covered')g.locate=async(...args)=>({...await locate(...args),actionable:args[0]!=='remove'});
    if(mode==='identity')f.runtime.verifyIdentity=async()=>{if(f.writes.length)throw Error('changed');};
    await assert.rejects(f.run());
    assert.equal(f.writes.length,1);
    assert.equal(f.verified,false);
  }
});

test('lost responses require independent settlement and never replay either action',async()=>{
  for(const action of ['add','remove'])for(const settled of [true,false]) {
    const f=fixture([0]),g=f.groups[0],act=g.act,read=g.read;
    g.act=async(...args)=>{
      await act(...args);
      if(args[0]===action)return 'unconfirmed';
    };
    g.read=async stage=>({...await read(stage),settled});
    if(settled)await f.run();
    else await assert.rejects(f.run(),/UNCONFIRMED/);
    assert.equal(f.writes.length,settled||action==='remove'?2:1);
    assert.equal(f.verified,settled);
    assert.equal(f.events.filter(e=>e.kind==='receipt'&&e.outcome==='unknown').length,1);
  }
});

test('uncertain removal still present is never replayed by compensation or later groups',async()=>{
  const f=fixture([0,1]),g=f.groups[0],act=g.act;
  let attempts=0;
  g.act=async(...args)=>{
    if(args[0]==='add')return act(...args);
    attempts++;
    throw Object.assign(Error('lost'),{code:'ACTION_UNCERTAIN'});
  };
  await assert.rejects(f.run(),/check failed/);
  assert.equal(attempts,1);
  assert.equal(f.verified,false);
  assert.equal(f.writes.length,1);
});

test('journal rejection or abort between durable intent and dispatch prevents any writes',async()=>{
  for(const stop of [false,true]) {
    const f=fixture(),record=f.runtime.record;
    f.runtime.record=async event=>{
      await record(event);
      if(event.kind==='intent') {
        if(stop)f.stops.abort();
        else throw Error('journal');
      }
    };
    await assert.rejects(f.run());
    assert.equal(f.writes.length,0);
    assert.equal(f.events.filter(e=>e.kind==='intent').length,1);
  }
});

test('the add deadline stops candidate work as soon as it expires and still verifies every baseline',async t=>{
  const deadline=Date.now();
  let now;
  t.mock.method(Date,'now',()=>now);
  for(const legacy of [false,true])for(const stop of ['before','identity','candidates','locate']){
    const f=fixture([1,0]),g=f.groups[0],calls=[];
    now=stop==='before'?deadline:deadline-1;
    if(legacy)f.runtime.addDeadlineAt=()=>deadline;
    else f.runtime.canAdd=async()=>now<deadline;
    f.runtime.verifyIdentity=async()=>{calls.push('identity');if(stop==='identity')now=deadline;};
    for(const name of ['candidates','locate']){
      const read=g[name];
      g[name]=async(...args)=>{
        calls.push(name);
        const result=await read(...args);
        if(stop===name)now=deadline;
        return result;
      };
    }
    await assert.rejects(f.run(),/ROUNDTRIP_BUDGET/);
    const steps=['identity','candidates','locate'];
    assert.deepEqual(calls,steps.slice(0,steps.indexOf(stop)+1));
    assert.deepEqual(f.writes,[]);
    assert.deepEqual(f.events.map(e=>e.kind),['baseline','baseline','verified','verified']);
    assert.equal(f.verified,true);
  }
});

test('only a definite refusal of a late addition permits journal readback after refusal',async()=>{
  const f=fixture([1,0]);
  const record=f.runtime.record;
  f.runtime.record=async event=>{
    if(event.kind==='intent')throw Object.assign(Error('ROUNDTRIP_BUDGET'),{code:'ROUNDTRIP_BUDGET'});
    await record(event);
  };
  await assert.rejects(f.run(),/ROUNDTRIP_BUDGET/);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.events.map(e=>e.kind),['baseline','baseline','verified','verified']);
  assert.equal(f.verified,true);
});

test('expiry after an add preserves normal removal, compensation and the original error',async t=>{
  const deadline=Date.now();
  let now;
  t.mock.method(Date,'now',()=>now);
  for(const fail of [false,true]){
    const f=fixture([1,0]),g=f.groups[0],act=g.act;
    now=deadline-1;
    f.runtime.addDeadlineAt=()=>deadline;
    g.act=async(...args)=>{await act(...args);now=deadline;};
    if(fail)g.openFromList=async()=>{throw Error('detail failed');};
    await assert.rejects(f.run(),error=>{
      assert.match(error.message,/ROUNDTRIP_BUDGET/);
      if(fail)assert.match(error.errors[0].message,/detail failed/);
      return true;
    });
    assert.deepEqual(f.writes,[[g.id,'add','alpha','business'],[g.id,'remove','alpha',fail?'cleanup':'business']]);
    assert.deepEqual(f.checks.map(c=>c.label),g.checks.slice(0,fail?1:3));
    assert.deepEqual(f.reads.slice(-2),[[g.id,'verified'],[f.groups[1].id,'verified']]);
    assert.equal(f.verified,true);
  }
});

test('only new journal milestones extend the run, cleanup can advance but never reopen additions',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0,stops=0;
  const watch=tripProgress(()=>stops++,()=>now);
  const tick=ms=>{now+=ms;t.mock.timers.tick(ms);};
  for(let i=0;i<6;i++){
    tick(240000);
    assert.ok(watch.canAdd());
    watch.advance({kind:'baseline',group:'group'+i});
  }
  const event={kind:'verified',group:'group0'};
  tick(299999);
  watch.advance({kind:'baseline',group:'group5'});
  assert.ok(watch.canAdd());
  tick(1);
  assert.equal(watch.canAdd(),false);
  tick(119999);
  watch.advance(event);
  assert.equal(watch.canAdd(),false);
  tick(119999);
  watch.advance({...event,group:'group1'});
  tick(119999);
  watch.advance({...event,group:'group1'});
  assert.equal(stops,0);
  tick(1);
  assert.equal(stops,1);
  watch.advance({...event,group:'group2'});
  tick(420000);
  assert.equal(stops,1);
  const cancelled=tripProgress(()=>stops++);
  cancelled.close();
  tick(420000);
  assert.equal(stops,1);
});

test('journal arriving while the hard stop is queued cannot revive the timer',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0,stops=0;
  const watch=tripProgress(()=>stops++,()=>now);
  now=420000;
  watch.advance({group:'late',kind:'baseline'});
  assert.equal(watch.canAdd(),false);
  t.mock.timers.tick(now);
  assert.equal(stops,1);
});

test('the strict journal independently refuses late additions but accepts outstanding receipts and cleanup',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store={db,schema:'main'};
  let now=0;
  const progress=tripProgress(undefined,()=>now);
  const journal=tripJournal(store,'strict','account',{strict:true,progress});
  assert.equal(journal.context.progressWatch,true);
  assert.equal(Object.hasOwn(journal.context,'addDeadlineAt'),false);
  assert.equal(Object.hasOwn(tripJournal(store,'normal','account').context,'progressWatch'),false);
  for(const {id:group,checks} of fixture([0,0]).groups)
    journal.record({kind:'baseline',group,checks,empty:true,ids:[]},false);
  journal.begin();
  const add={kind:'intent',group:'group0',action:'add',phase:'business',target:'alpha'};
  journal.record(add,true);
  now+=300000;
  journal.record({...add,kind:'receipt',outcome:'returned'},true);
  assert.throws(()=>journal.record({...add,group:'group1'},true),/ROUNDTRIP_BUDGET/);
  journal.record({...add,action:'remove',phase:'cleanup'},true);
  assert.deepEqual(pendingTrip(store,'strict').events.filter(e=>e.kind==='intent').map(e=>e.action),['add','remove']);
});

test('kit events survive the service journal and pass strict assessment only on the original normal path',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store={db,schema:'main'};
  const f=fixture();
  const requiredChecks=f.groups.flatMap(g=>g.checks);
  const journal=tripJournal(store,'fixture-run','fixture-account',{checks:requiredChecks});
  let started=false;
  const record=f.runtime.record;
  f.runtime.record=async event=>{journal.record(event,started);await record(event);};
  const scope=f.runtime.withTestData;
  f.runtime.withTestData=(plan,work)=>scope(plan,async()=>{
    journal.begin();
    started=true;
    await work();
  });
  for(const g of f.groups) {
    const act=g.act;
    g.act=async(...args)=>{
      const state=pendingTrip(store,'fixture-run');
      const intent=state.events.at(-1);
      assert.equal(intent.kind,'intent');
      assert.equal(intent.action,args[0]);
      assert.equal(intent.group,g.id);
      assert.ok(!/original|alpha/.test(JSON.stringify(state.events)));
      return act(...args);
    };
  }
  await f.run();
  const input={
    params:{catalogKey:'fixture',purpose:'regression',projects:['android'],writeBinding:true,repeat:1,retries:0,requiredChecks},
    acceptance:{fullRegression:true,allVerified:true},
    cases:[{project:'android',attempts:[{status:'passed',code:{state:'matched'},checks:f.checks}]}],
    targets:{android:{device:'fixture',deviceKind:'device',state:'installed',appId:'fixture',version:'fixture',build:'fixture'}},
    inputs:'fixture',journal:journal.result(f.verified),
    audit:{complete:true,taps:f.writes.length,restarts:0},released:true,durationMs:500,assisted:false,
  };
  const assessment=assessTrip(input);
  assert.deepEqual(assessment.reasons,[]);
  assert.equal(assessment.eligible,true);
  assert.deepEqual(assessment.groups.map(g=>g.verified),[3,3,3,3]);
  const late=structuredClone(input);
  const baseline=late.journal.events[0];
  const [first,final]=['added','verified'].map(kind=>late.journal.events.find(e=>e.kind===kind&&e.group===baseline.group));
  final.ids=first.ids;
  first.ids=baseline.ids;
  late.journal.events=late.journal.events.filter(e=>e.kind==='baseline'||e.kind==='verified'||e.seq<=first.seq);
  late.cases[0].attempts[0].checks=[{...f.checks[0],actual:'mismatch'}];
  const report=assessTrip(late);
  assert.equal(report.eligible,false);
  assert.equal(report.unobserved.length,11);
  assert.equal(report.groups[0].observations.added.relation,'baseline');
  assert.equal(report.groups[0].observations.verified.relation,'baseline+target');
  assert.equal(report.groups[0].verified,0);
  assert.equal(report.groups[1].failed.length,0);
  assert.equal(report.groups[1].missing.length,3);
  assert.ok(!JSON.stringify(report).includes(first.target));
  const damaged=structuredClone(input);
  damaged.journal.events.find(e=>e.kind==='detail').target='different';
  assert.equal(assessTrip(damaged).eligible,false);
});

test('one predeclared five-round sequence binds the same service, project, accounts and fresh final candidates',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createHmac}=await import('node:crypto');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE runs(id TEXT, state TEXT, params TEXT);CREATE TABLE events(run TEXT,body TEXT);CREATE TABLE run_origins(run TEXT,conversation TEXT);CREATE TABLE runtime_options(name TEXT PRIMARY KEY,value INTEGER)');
  const counts=[[2,1,0,1],[0,0,0,0],[2,1,1,1],[2,1,0,1],[2,1,1,1]];
  const store={db,schema:'main'};
  const requiredChecks=fixture().groups.flatMap(g=>g.checks);
  const target={device:'d',deviceKind:'device',appId:'app',state:'installed',build:'123',version:'1.2'};
  const tripService=serviceDigest();
  const options=round=>({unattended:true,projects:['android'],androidDevice:'d',appId:'app',catalogKey:'c',writeBinding:'binding-'+round,
    tripService,purpose:'regression',repeat:1,retries:0,requiredChecks,stability:{id:'sequence-1',round}});
  const reports=new Map();
  const review=id=>{
    const evidence=JSON.parse(db.prepare('SELECT body FROM events WHERE run=?').get(id).body);
    const args={...reports.get(id),...evidence};
    return {run:{runId:id,state:'passed',targets:args.targets,inputDigest:args.inputs},
      acceptance:{...args.acceptance,roundTrip:assessTrip(args)}};
  };
  const next=(params,conversation='c')=>reserveRound(db,params,conversation,review);
  const summary=()=>batchSummary(db,options(1),'c',review);
  assert.throws(()=>validateTrip(options(6),'c'),/BATCH/);
  for(const [i,initial] of counts.entries()){
    const round=i+1,run='run'+round,params=options(round),f=fixture(initial);
    validateTrip(params,'c');
    assert.throws(()=>next(options(round+1),'c'),/ORDER/);
    if(i){
      assert.throws(()=>next(params,'other'),/PREFIX/);
      assert.throws(()=>next({...params,catalogKey:'new'},'c'),/PREFIX/);
      assert.throws(()=>next({...params,tripService:'changed'},'c'),/PREFIX/);
    }
    const prior=next(params,'c');
    const build=verifyTarget(target,prior,'input');
    if(i)assert.throws(()=>verifyTarget({...target,build:'124'},prior,'input'),/BUILD/);
    const opts={prior,batch:params.stability,checks:requiredChecks,strict:true,started:Date.now()};
    if(i>=3)assert.throws(()=>tripJournal(store,run,'wrong',opts),/ACCOUNT/);
    const account=['a','a','c','a','c'][i];
    if(i){
      const invalid=change=>{
        const frames=f.groups.map(g=>({group:g.id,kind:'baseline',ids:[...g.ids],checks:[...g.checks],empty:!g.ids.length}));
        const bad=tripJournal(store,'bad',account,opts);
        change(frames);
        for(const frame of frames)bad.record(frame,false);
        bad.begin();
      };
      assert.throws(()=>invalid(frames=>frames[0].group='changed'),/GROUPS/);
      assert.throws(()=>invalid(frames=>frames[0].checks.reverse()),/GROUPS/);
      if(i>=3){
        assert.throws(()=>invalid(frames=>frames[0].ids[1]='replacement'),/BASELINE/);
        assert.throws(()=>invalid(frames=>frames[0].ids[1]=frames[0].ids[0]),/BASELINE/);
        f.groups[0].ids.reverse();
      }
      assert.equal(pendingTrip(store,'bad'),undefined);
    }
    const j=tripJournal(store,run,account,opts);
    const record=f.runtime.record,scope=f.runtime.withTestData;
    let started=false;
    f.runtime.exclude=(group,id)=>j.context.exclude.includes(createHmac('sha256',j.context.salt)
      .update(JSON.stringify([group,id])).digest('hex'));
    f.runtime.record=async event=>{j.record(event,started);await record(event);};
    f.runtime.withTestData=(plan,work)=>scope(plan,async()=>{j.begin();started=true;await work();});
    await f.run();
    assert.ok(f.writes.every(w=>w[2]===(round===5?'beta':'alpha')));
    const evidence={kind:'trip.result',runId:run,build,released:true,assisted:false,
      journal:j.result(f.verified),audit:{complete:true,restarts:0,retries:0,taps:8,mutations:8}};
    const args={...evidence,params,inputs:'input',acceptance:{allVerified:true,fullRegression:true},durationMs:100,
      targets:{android:target},cases:[{project:'android',attempts:[{status:'passed',checks:f.checks,code:{state:'matched'}}]}]};
    assert.deepEqual(assessTrip(args).reasons,[]);
    assert.equal(assessTrip({...args,durationMs:1800000}).eligible,true);
    for(const durationMs of [-1,NaN,Infinity,undefined])
      assert.ok(assessTrip({...args,durationMs}).reasons.includes('budget'));
    for(const edit of [x=>x.cases[0].attempts[0].code.state='unknown',x=>x.audit.restarts++,
      x=>x.audit.complete=false,x=>x.assisted=true,x=>x.cases[0].attempts[0].checks[0]=x.cases[0].attempts[0].checks[1],
      x=>delete x.audit.retries,x=>delete x.assisted,x=>delete x.build,x=>delete x.journal.owner,x=>delete x.params.tripService,
      x=>x.targets.android.device='other',x=>x.targets.android.appId='changed',x=>x.inputs='changed',
      x=>x.journal.events[0].ids=null,x=>x.journal.events[0].checks=null,x=>x.journal.events[0].empty=!x.journal.events[0].empty,
      x=>x.journal.events.at(-1).ids=['wrong'],x=>x.journal.sealed=false,x=>x.journal.events[4].phase='cleanup']){
      const bad=structuredClone(args); edit(bad);
      assert.equal(assessTrip(bad).eligible,false);
    }
    reports.set(run,args);
    db.prepare('INSERT INTO runs VALUES(?,?,?)').run(run,'passed',JSON.stringify(params));
    db.prepare('INSERT INTO run_origins VALUES(?,?)').run(run,'c');
    db.prepare('INSERT INTO events VALUES(?,?)').run(run,JSON.stringify(evidence));
    assert.throws(()=>next(params,'c'),/ORDER/);
    assert.equal(summary().completed,round);
    if(round===3){
      const change=db.prepare('UPDATE runs SET state=? WHERE id=?');
      for(const state of ['running','cancelled','failed','error']){
        change.run(state,run);
        assert.throws(()=>next(options(4),'c'),/PREFIX/);
        assert.equal(summary().completed,2);
        assert.equal(summary().status,state==='running'?'pending':'stopped');
      }
      change.run('passed',run);
      const replace=db.prepare('UPDATE events SET body=? WHERE run=?');
      for(const corrupt of [x=>x.runId='run1',x=>x.audit.restarts=1,x=>x.journal.events.pop(),
          x=>x.build='changed',x=>x.journal.sealed=false,x=>x.assisted=true]){
        const copy=structuredClone(evidence);
        corrupt(copy);
        replace.run(JSON.stringify(copy),run);
        assert.throws(()=>next(options(4)),/PROOF/);
        assert.equal(summary().completed,2);
      }
      replace.run(JSON.stringify(evidence),run);
      db.prepare('INSERT INTO events VALUES (?,?)').run(run,JSON.stringify(evidence));
      assert.throws(()=>next(options(4)),/PROOF/);
      db.exec('DELETE FROM events WHERE rowid=(SELECT MAX(rowid) FROM events)');
      assert.throws(()=>next({...options(4),writeBinding:params.writeBinding}),/PREFIX/);
      assert.throws(()=>next({...options(4),grep:'changed'}),/PREFIX/);
      assert.deepEqual(batchSummary(db,params,'other',()=>assert.fail()).rounds,[]);
    }
  }
  const batch=summary();
  assert.equal(batch.status,'complete');
  assert.equal(batch.rounds.reduce((n,r)=>n+r.verified,0),60);
  assert.equal(batch.rounds.reduce((n,r)=>n+r.mutations,0),40);
  assert.doesNotMatch(JSON.stringify(batch),/original|alpha|beta|binding-|[a-f0-9]{64}/);
  // Replay must enforce the same candidate exclusion as the live journal.
  // Both rounds have equally valid membership and dispatch in isolation.
  const third=JSON.parse(db.prepare("SELECT body FROM events WHERE run='run3'").get().body);
  const fifth=JSON.parse(db.prepare("SELECT body FROM events WHERE run='run5'").get().body);
  const setFifth=db.prepare("UPDATE events SET body=? WHERE run='run5'");
  setFifth.run(JSON.stringify({...fifth,journal:third.journal}));
  assert.equal(review('run5').acceptance.roundTrip.eligible,true);
  assert.equal(summary().reason,'ROUNDTRIP_CANDIDATE');
  assert.equal(summary().completed,4);
  setFifth.run(JSON.stringify({...fifth,journal:{...fifth.journal,owner:'1'.repeat(64)}}));
  assert.equal(summary().reason,'ROUNDTRIP_ACCOUNT');
  setFifth.run(JSON.stringify(fifth));
  assert.equal(summary().status,'complete');
});

test('device audit detects sequence gaps, unexplained process changes, tap replay and missing closure',async t=>{
  const {writeFileSync}=await import('node:fs');
  const dir=mkdtempSync(join(tmpdir(),'testlab-audit-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'evidence');
  const audit=mutate=>{
    let deviceSeq=0;
    const frames=['launch','launch','tap','tap','mutation','processStable','closed'].map((kind,i)=>({
      kind,session:'fixture',seq:i+1,phase:i===0||i===2?'start':'done',...(i===4?{taps:1}:{deviceSeq:++deviceSeq})}));
    mutate?.(frames);
    writeFileSync(path,frames.map(f=>JSON.stringify(f)).join('\n')+'\n');
    return deviceAudit(path);
  };
  assert.deepEqual(audit(),{complete:true,processState:'stable',explicitRestarts:0,restarts:0,retries:0,taps:1,mutations:1});
  for(const change of [f=>f.pop(),f=>f[2].seq++,f=>f[2].deviceSeq++,f=>f[4].taps++,f=>f[5].kind='processUnknown',f=>f[3].phase='unknown'])
    assert.equal(audit(change).complete,false);
  for(const change of [f=>f.splice(4,0,{...f[4]}),f=>f.splice(1,2,f[2],f[1])]){
    assert.equal(audit(f=>{
      change(f);
      let deviceSeq=0;
      f.forEach((e,i)=>{e.seq=i+1;if(e.kind!=='mutation')e.deviceSeq=++deviceSeq;});
    }).complete,false);
  }
  for(const [change,issue] of [[f=>f.pop(),'closure'],[f=>f[2].seq++,'sequence'],
    [f=>f[2].deviceSeq++,'deviceSequence'],[f=>f[4].taps++,'mutation'],
    [f=>f[3].phase='unknown','unconfirmed'],[f=>f[3].phase='blocked','blocked'],
    [f=>f[2].kind='private data','action']])
    assert.deepEqual(audit(change),{complete:false,auditIssue:issue});
  const changed=audit(f=>f[5].kind='processChanged');
  assert.equal(changed.restarts,1);
  assert.equal(changed.processState,'changed');
  assert.equal(changed.explicitRestarts,0);
  const unknown=audit(f=>f[5].kind='processUnknown');
  assert.equal(unknown.processState,'unknown');
  assert.equal(unknown.restarts,0);
  const restart=audit(f=>{
    f.splice(2,0,{kind:'restart',phase:'start'},{kind:'restart',phase:'done'});
    let deviceSeq=0;
    f.forEach((e,i)=>{e.seq=i+1;e.session='fixture';if(e.kind!=='mutation')e.deviceSeq=++deviceSeq;});
    f[7].kind='processChanged';
  });
  assert.equal(restart.restarts,1);
  assert.equal(restart.explicitRestarts,1);
});

test('independent timeouts retain safe per-group observations in the aggregate failure',async()=>{
  const f=fixture();
  for(const g of f.groups)g.candidates=async()=>{throw Object.assign(Error('private title'),{
    waitProgress:{completed:16,matched:0,scrollOnly:15}})};
  await assert.rejects(f.run(),e=>e.errors.length===4&&e.message.includes('第 4 组操作前')&&
    e.message.includes('观察 16 次，命中 0 次')&&e.message.includes('仅屏外标记 15 帧')&&!e.message.includes('private'));
  assert.equal(f.verified,true);
  assert.equal(f.writes.length,0);
});

test('only the guard check immediately before work replaces the first candidate identity read',async()=>{
  for(const handoff of [false,true]) {
    const f=fixture([1,0]),order=[];
    const scope=f.runtime.withTestData;
    f.runtime.verifyIdentity=async()=>{order.push('identity');};
    f.runtime.withTestData=(plan,work)=>scope(plan,async()=>{
      await f.runtime.verifyIdentity();
      order.push('begin');
      return work(f.runtime.verifyIdentity,handoff);
    });
    for(const g of f.groups){
      const candidates=g.candidates,locate=g.locate;
      g.candidates=async()=>{order.push(g.id);return candidates();};
      g.locate=async(...args)=>{
        const result=await locate(...args);
        if(g===f.groups[0]&&args[0]==='add'&&args[1]==='alpha')result.actionable=false;
        return result;
      };
    }
    await f.run();
    assert.deepEqual(order,['identity','begin',...(handoff?[]:['identity']),'group0','identity','group0',
      'identity','identity','group1','identity']);
    assert.equal(f.writes.length,4);
    assert.equal(f.verified,true);
  }
});

function openedDetail(g,order) {
  const {locate,openFromList,owns,read}=g;
  let page;
  g.read=async(stage,target)=>{
    order.push(stage);
    page='list';
    return read(stage,target);
  };
  g.openFromList=async target=>{
    assert.equal(page,'list');
    order.push('open');
    page=target;
    return openFromList(target);
  };
  g.owns=async target=>{
    order.push('owner');
    page='list';
    return owns(target);
  };
  g.locate=async(action,target,phase)=>{
    order.push(action+' '+phase);
    return locate(action,target,phase);
  };
  g.locateOpened=async target=>{
    order.push('inspect');
    assert.equal(page,target);
    return {...await locate('remove',target,'business'),group:g.id,fresh:true};
  };
}

test('one verified list opening per group keeps identical assertions, intents and final membership',async()=>{
  for(let mask=0;mask<16;mask++){
    const counts=Array.from({length:4},(_,i)=>mask&(1<<i)?2:0);
    const old=fixture(counts),f=fixture(counts),order=[];
    for(const group of f.groups)openedDetail(group,order);
    f.runtime.verifyIdentity=async()=>{order.push('identity');};
    await old.run();
    await f.run();
    assert.deepEqual(f.events,old.events);
    assert.deepEqual(f.checks,old.checks);
    assert.deepEqual(f.writes,old.writes);
    assert.equal(f.verified,true);
    assert.deepEqual(order,[...counts.map(()=>'baseline'),...counts.flatMap(()=>[
      'identity','add business','added','identity','owner','open','inspect','removed'
    ]),...counts.map(()=>'verified')]);
  }
});

test('a fresh detail is mandatory and cleanup always checks ownership and locates separately',async()=>{
  for(const change of [{fresh:false},{fresh:undefined},{group:'other'},{id:'wrong'},{selected:false},{actionable:false}]){
    const f=fixture([1]),g=f.groups[0],order=[];
    openedDetail(g,order);
    const inspect=g.locateOpened;
    g.locateOpened=async target=>({...await inspect(target),...change});
    await assert.rejects(f.run(),/ROUNDTRIP_TARGET/);
    assert.deepEqual(f.writes.map(x=>x[3]),['business','cleanup']);
    assert.equal(f.checks.length,2);
    assert.deepEqual(order.slice(-5),['recovery','owner','remove cleanup','recovery','verified']);
    assert.equal(f.verified,true);
  }
});

test('reuse cannot cross a lost receipt, wrong detail, account switch, denial or abort',async()=>{
  for(const fault of ['unknown','wrong','switch','denied','abort','journal']){
    const f=fixture([0]),g=f.groups[0],order=[];
    openedDetail(g,order);
    const act=g.act,record=f.runtime.record;
    if(fault==='unknown')g.act=async(...args)=>{await act(...args);if(args[0]==='add')return 'unconfirmed';};
    if(fault==='wrong')g.openFromList=async()=>({group:g.id,id:'wrong',fromList:true});
    if(fault==='switch')f.runtime.verifyIdentity=async()=>{if(f.writes.length)throw Error('switched');};
    if(fault==='denied')g.owns=async()=>false;
    if(fault==='abort'||fault==='journal')f.runtime.record=async e=>{
      await record(e);
      if(e.kind==='detail'){
        if(fault==='abort')f.stops.abort();
        else throw Error('journal');
      }
    };
    if(fault==='unknown'){
      await f.run();
      assert.ok(order.includes('remove business'));
    }else await assert.rejects(f.run());
    assert.ok(!order.includes('inspect'));
    if(fault==='wrong')assert.deepEqual(f.writes.map(w=>w[3]),['business','cleanup']);
    else if(fault!=='unknown')assert.equal(f.writes.length,1);
  }
  const invalid=fixture([0]);
  invalid.groups[0].locateOpened=true;
  await assert.rejects(invalid.run(),/ADAPTER/);
  assert.equal(invalid.scopes,0);
});
