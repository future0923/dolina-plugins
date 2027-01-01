import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {createConnection,createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {stageDeviceStub} from './device-stub.mjs';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const load=file=>import(pathToFileURL(join(plugin,'dist',file+'.mjs')));
const {Runs}=await load('runs');
const {serveClient}=await load('protocol');
const {selections}=await load('catalog');
const {readRecoveryProof,reserveApi}=await load('write-guard');
const {pendingTrip}=await load('unattended');
const {testAccountTag}=await import(pathToFileURL(join(plugin,'templates/project/kit/device.mjs')));

const platform='android',projects=[platform],source='trip-session',appId='org.example.test',androidDevice='mock-android';
const accountTag=testAccountTag('fixture-user'),dataTag=testAccountTag('fixture-data');
const query={platform,accountTag,dataTag};
const writeScope={projects,accountTag,dataTags:{android:dataTag}};
const checks=['added','opened','removed'];

// Only the device and its backing collection are synthetic. Use the selected
// kit in a real Playwright worker. The action log lives outside the worker's
// execution copy and counts dispatches even when no receipt can be recorded.
function suite(tag='trip',wrongTarget=false) {
  return `
import {test,openDevice} from './kit/index';
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';

const file=name=>join(process.env.TRIP_FIXTURE_ROOT,name);
const read=name=>JSON.parse(readFileSync(file(name),'utf8'));
const {mode,fault}=read('scenario');
const {target}=read('data');
const group='collection';
const crash=point=>{
  if(fault!==point)return;
  writeFileSync(file('exit'),point);
  process.kill(process.pid,'SIGKILL');
};
const log=event=>appendFileSync(file('actions'),event+'\\n');
let action;
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>log('launch')},sessions:{close:async()=>{}},
  capture:{snapshot:async()=>{
    log('snapshot');
    return {nodes:[{index:0,ref:'x',type:'Button',rect:{x:1,y:3,width:20,height:30},identifier:'toggle',enabled:true}]};
  }},
  interactions:{press:async()=>{
    log(action);
    const state=read('data');
    if(fault==='cancel-in-flight'||fault==='late-remove'&&action==='remove'){
      state.inFlight=action;
    }else if(action==='add'){
      state.rows.push(target);
      state.owner=process.env.TESTLAB_RUN_ID;
    }else{
      state.rows=state.rows.filter(id=>id!==target);
    }
    writeFileSync(file('data'),JSON.stringify(state));
    if(fault==='late-receipt'||fault==='cancel-in-flight'||fault==='offline-'+action){
      writeFileSync(file('waiting'),'');
      while(!existsSync(file('release')))await delay(20);
      log('receipt');
      if(action==='add')crash('offline-add');
    }
    crash('sent-'+action);
    if(action==='remove')crash('late-remove');
  }}
})};
test('collection @${tag}',async({lab})=>{
  const device=await openDevice({platform:'android',sdk,app:${JSON.stringify(appId)},screenshots:false});
  const scope={device,label:'collection',account:async()=>fault==='wrong-account'?'changed-user':'fixture-user',
    baseline:{encode:before=>JSON.stringify([...before]),decode:text=>new Map(JSON.parse(text))}};
  const tap=async operation=>{action=operation;await device.tap('toggle');};
  try{
    if(mode==='write'){
      if(fault==='second-identity'||fault==='lost-before-begin'){
        let reads=0;
        await lab.withTestData({...scope,
          account:async()=>{
            log('identity');
            if(++reads===2){
              crash('lost-before-begin');
              throw Error('IDENTITY_MISSING');
            }
            return 'fixture-user';
          },
          capture:async()=>{log('baseline');return new Map([[group,read('data').rows]]);},
          restore:async()=>tap('cleanup'),
          verify:async()=>false
        },()=>tap('add'));
        return;
      }
      if(fault==='manual'){
        writeFileSync(file('waiting'),'');
        await lab.waitForUser('Confirm test precondition',async()=>existsSync(file('ready')),
          {timeoutMs:15000,intervalMs:1000});
      }
      await lab.roundTrip({...scope,groups:[{id:group,checks:${JSON.stringify(checks)},
        read:async()=>({group,ids:read('data').rows,complete:true,fresh:true}),
        candidates:async()=>({group,complete:true,rows:[{id:target,eligible:true}]}),
        locate:async(_,id)=>({id,actionable:true,selected:read('data').rows.includes(id)}),
        act:async(op,id,phase)=>{
          assert.equal(id,target);
          if(op==='add')crash('intent');
          await tap(phase==='cleanup'?'cleanup':op);
        },
        owns:async()=>read('data').owner===process.env.TESTLAB_RUN_ID,
        openFromList:async id=>({id:${wrongTarget?"'other'":"['sent-cleanup','wrong-target'].includes(fault)?'other':id"},group,fromList:true})
      }]});
    }else{
      const plan={...scope,
        verify:async(original,before)=>{
          const state=read('data');
          const rows=before.get(group);
          const frame=original.events.find(e=>e.kind==='baseline'&&e.group===group);
          assert.deepEqual(frame.ids,rows.map(id=>original.key(group,id)));
          if(state.inFlight==='add')throw Error('UNSETTLED');
          return JSON.stringify(rows)===JSON.stringify(state.rows);
        },
        owns:async(original,before)=>{
          const state=read('data');
          return state.owner===read('scenario').original&&
            original.events.some(e=>e.kind==='intent'&&e.action==='add'&&e.target===original.key(group,target))&&
            JSON.stringify([...before.get(group),target])===JSON.stringify(state.rows);
        },
        restore:async()=>tap('cleanup')
      };
      if(mode==='verify')await lab.verifyTestData(plan);
      else await lab.recoverTestData(plan);
    }
  }finally{await device.close();}
});
`;
}

function fixture(t,{unattended=true}={}) {
  const env=process.env;
  process.env=Object.fromEntries(Object.entries(env).filter(([key])=>!key.startsWith('TESTLAB_')));
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-trip-')));
  // A killed worker cannot dispose its private fake SDK runtime. Keep every
  // child scratch directory inside this fixture for teardown by the runner.
  Object.assign(process.env,{TRIP_FIXTURE_ROOT:root,TMPDIR:root,TEMP:root,TMP:root,HOME:root});
  const project=join(root,'project'),storage=join(root,'storage');
  let service;
  t.after(async()=>{
    process.env=env;
    if(service){
      for(const runId of [...service.waiting.keys(),...service.active.keys()]){
        service.cancel(runId);
        await service.status({runId,waitFor:'completion',waitMs:10000});
      }
      clearTimeout(service.queueTimer);
      service.db.close();
    }
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const file=name=>join(root,name);
  const initial=[randomUUID(),randomUUID()],target=randomUUID();
  const data=()=>JSON.parse(readFileSync(file('data'),'utf8'));
  const save=value=>writeFileSync(file('data'),JSON.stringify(value));
  const actions=()=>readFileSync(file('actions'),'utf8').trim().split('\n');
  const writes=()=>actions().filter(s=>['add','remove','cleanup'].includes(s));
  save({target,rows:initial});
  mkdirSync(project);
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  for(const name of ['kit','package.json'])cpSync(join(plugin,'templates/project',name),join(project,name),{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'android'}]}");
  writeFileSync(join(project,'trip.spec.ts'),suite());
  writeFileSync(join(project,'testlab.flows.json'),JSON.stringify([{id:'trip',title:'Trip',projects,grep:'@trip$',requiredChecks:checks}]));
  stageDeviceStub(storage);
  const model={id:androidDevice,kind:'device',platform,name:'fixture'};
  function reopen(){
    if(service){
      assert.equal(service.active.size,0);
      clearTimeout(service.queueTimer);
      service.db.close();
    }
    service=new Runs(project,storage);
    service.db.prepare('INSERT OR IGNORE INTO devices(key,model,managed) VALUES(?,?,0)').run('android:'+androidDevice,JSON.stringify(model));
    service.inventory=async()=>({devices:[{...model,state:'device'}]});
    service.ensureAndroidScreen=async()=>{};
    service.probeInstallation=async()=>({state:'installed',version:'1',build:'1'});
  }
  reopen();
  const originalRequest={requestId:randomUUID(),environment:'fixture',projects,appId,androidDevice,
    unattended,catalogKey:selections(service)[0].catalogKey,writeScope};
  let turn=randomUUID();
  const start=(request,conversation=source)=>service.start(request,undefined,conversation,
    undefined,undefined,undefined,undefined,undefined,false,undefined,turn);
  // Exercise the MCP wire across real caller disconnects. The service, worker
  // and lock databases are independent of the transient client.
  async function connect(){
    let active=0;
    const listener=createServer();
    listener.listen(0,'127.0.0.1');
    await once(listener,'listening');
    const accepted=once(listener,'connection');
    const client=createConnection(listener.address().port,'127.0.0.1');
    const [socket]=await accepted;
    listener.close();
    t.after(()=>{client.destroy();socket.destroy();});
    serveClient(socket,service,()=>{active++;return ()=>active--;});
    const input=createInterface({input:client,terminal:false,crlfDelay:Infinity});
    let id=0;
    const send=(method,params)=>client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
    const reply=async()=>{
      const frame=JSON.parse((await once(input,'line',{signal:AbortSignal.timeout(5000)}))[0]);
      assert.equal(frame.id,id);
      assert.equal(frame.result?.isError,undefined,JSON.stringify(frame));
      return frame.result;
    };
    const tool=(name,args,meta)=>send('tools/call',{name,arguments:args,
      _meta:{'dolina/sourceConversation':source,'dolina/sourceTurn':turn,...meta}});
    send('initialize',{});
    await reply();
    return {
      async call(name,args,meta){
        tool(name,args,meta);
        const result=await reply();
        return {...JSON.parse(result.content[0].text),question:result._meta?.['dolina/userInput']};
      },
      async subscribe(runId){
        tool('run_status',{runId,waitFor:'completion',afterSeq:0},{'dolina/completionWaitMs':30000});
        await t.waitFor(()=>assert.equal(service.changes.listenerCount('complete:'+runId),1));
      },
      async close(){
        const closed=once(socket,'close');
        client.destroy();
        await closed;
        await t.waitFor(()=>assert.equal(active,0));
      }
    };
  }
  let original;
  const proof=(id=original,scope=query)=>readRecoveryProof(service,id,scope,source);
  const lock=(key,inspect)=>{
    const db=new DatabaseSync(join(storage,'test-data-locks',createHash('sha256').update(key).digest('hex')+'.sqlite'),{readOnly:true});
    try{return inspect(db);}finally{db.close();}
  };
  function pending(intents){
    assert.deepEqual(proof(),{state:'pending',materials:{baseline:true,journal:true}});
    for(const key of [accountTag,'data:'+dataTag]){
      assert.equal(lock(key,db=>db.prepare('SELECT run FROM pending').get()?.run),original);
    }
    const events=lock(accountTag,db=>pendingTrip({db,schema:'main'},original).events);
    assert.deepEqual(events.map(e=>e.seq),events.map((_,i)=>i+1));
    assert.deepEqual(events.filter(e=>e.kind==='intent').map(e=>e.phase+' '+e.action),intents);
    assert.equal(events.at(-1).kind,'intent');
    for(const id of [...initial,target])assert.ok(!JSON.stringify(events).includes(id));
    for(const scope of [{accountTag},{accountTag:testAccountTag('other'),dataTag}])
      assert.throws(()=>reserveApi(storage,scope),/WRITE_RECOVERY_REQUIRED/);
    assert.equal(start(originalRequest).runId,original);
    assert.equal(service.active.size,0);
  }
  const recoveryRequest=mode=>({requestId:randomUUID(),environment:'fixture',projects,appId,androidDevice,
    purpose:'debug',writeScope:{...writeScope,[mode+'RunId']:original}});
  async function run(mode,fault='',during,request=mode==='write'?originalRequest:recoveryRequest(mode)){
    writeFileSync(file('scenario'),JSON.stringify({mode,fault,original}));
    for(const name of ['exit','waiting','release'])rmSync(file(name),{force:true});
    const {runId}=start(request);
    if(mode==='write')original=runId;
    if(during){
      const end=Date.now()+15000;
      while(!existsSync(file('waiting'))&&service.active.has(runId)&&Date.now()<end)await delay(20);
      assert.ok(existsSync(file('waiting')),JSON.stringify(service.report(runId).errors));
      try{await during(service,runId);}
      finally{writeFileSync(file('release'),'');}
    }
    await service.status({runId,waitFor:'completion',waitMs:20000});
    const report=service.report(runId);
    for(const value of [...initial,target,accountTag,dataTag])assert.ok(!JSON.stringify(report).includes(value));
    if(fault==='intent'||fault.startsWith('sent-')||fault==='late-remove'||fault==='offline-add'||fault==='lost-before-begin')
      assert.equal(existsSync(file('exit'))&&readFileSync(file('exit'),'utf8'),fault,JSON.stringify(report));
    if(mode==='write'&&unattended){
      assert.notEqual(report.run.state,'passed');
      assert.equal(report.acceptance.roundTrip.eligible,false);
      assert.equal(report.acceptance.roundTrip.recovered,false);
    }
    reopen();
    return report;
  }
  function verified(report,expected){
    assert.equal(report.run.state,'passed',JSON.stringify(report));
    const receipt=proof();
    assert.equal(receipt.state,'verified');
    assert.equal(receipt.verificationRunId,report.run.runId);
    assert.equal(receipt.newerActivity,false);
    assert.deepEqual(proof(),receipt);
    assert.deepEqual(data().rows,initial);
    assert.deepEqual(writes(),expected);
    assert.notEqual(service.report(original).run.state,'passed');
    if(unattended)assert.equal(service.report(original).acceptance.roundTrip.eligible,false);
    lock(accountTag,db=>{
      assert.equal(pendingTrip({db,schema:'main'},original),undefined);
      assert.equal(db.prepare('SELECT count(*) n FROM recovery_baseline').get().n,0);
    });
    reserveApi(storage,query)();
  }
  return {run,verified,pending,proof,actions,writes,data,save,initial,target,storage,start,recoveryRequest,originalRequest,connect,
    project,key:(id='trip')=>selections(service).find(item=>item.flow.id===id).catalogKey,
    nextTurn(){turn=randomUUID();},get db(){return service.db;}};
}

const timeout={timeout:60000};
const add=['business add'];
test('a disconnected caller cannot turn an unverified prerequisite or a late reply after stop into a write',timeout,async t=>{
  const f=fixture(t);
  const result=await f.run('write','manual',async(service,runId)=>{
    const first=await f.connect();
    const status={runId,waitFor:'completion',waitMs:3000};
    const input='dolina/userInput';
    const question=(await first.call('run_status',status,{[input]:{probe:false}})).question;
    assert.ok(question?.id);
    await first.close();
    const second=await f.connect();
    const probe={[input]:{probe:true}};
    assert.equal((await second.call('run_status',status,{...probe,'dolina/sourceConversation':'other'})).question,undefined);
    assert.equal((await second.call('run_status',status,probe)).question.id,question.id);
    const recheck={[input]:{probe:true,signal:{id:question.id,action:'recheck'}}};
    assert.equal((await second.call('run_status',status,recheck)).userWait,'pending');
    const renewed=(await second.call('run_status',status,probe)).question;
    assert.notEqual(renewed.id,question.id);
    assert.equal((await second.call('run_status',status,recheck)).userWait,'expired');
    await second.close();
    const stop=await f.connect();
    assert.equal((await stop.call('run_cancel',{runId})).state,'cancelling');
    const late={[input]:{probe:true,signal:{id:renewed.id,action:'recheck'}}};
    assert.equal((await stop.call('run_status',status,late)).userWait,'expired');
    await stop.close();
  });
  assert.equal(result.run.state,'cancelled');
  assert.deepEqual(f.writes(),[]);
  assert.deepEqual(f.data().rows,f.initial);
  reserveApi(f.storage,query)();
});

test('caller loss before the write receipt, worker death, then offline recovery keep one write and one cleanup',timeout,async t=>{
  const f=fixture(t);
  const drop=async(service,runId)=>{
    const client=await f.connect();
    await client.subscribe(runId);
    await client.close();
    assert.equal(service.changes.listenerCount('complete:'+runId),0);
    assert.equal(service.row(runId).state,'running');
    assert.throws(()=>reserveApi(f.storage,query),/WRITE_ACCOUNT_BUSY/);
  };
  const original=(await f.run('write','offline-add',drop)).run.runId;
  f.pending(add);
  const probe={runId:original,recoveryProof:query};
  const reconnected=await f.connect();
  const [failed]=(await reconnected.call('run_list',{resume:true})).runs;
  assert.equal(failed.runId,original);
  assert.equal(failed.reviewWrite,true);
  assert.equal(failed.fullRegression,false);
  assert.equal((await reconnected.call('run_report',probe)).recoveryProof.state,'pending');
  const repeat=await reconnected.call('run_start',{...f.originalRequest,purpose:'regression'});
  assert.equal(repeat.runId,original);
  assert.equal(repeat.deduplicated,true);
  await reconnected.close();
  const restored=await f.run('recover','offline-cleanup',async(service,runId)=>{
    await drop(service,runId);
    const next=await f.connect();
    const active=await next.call('run_start',f.recoveryRequest('recover'));
    assert.equal(active.started,false);
    assert.deepEqual(active.inFlight,{runId,mode:'recover',state:'running'});
    // The recovery worker still holds the SQLite exclusive lock, so no
    // independent proof can be read, even though the toggle already landed.
    assert.equal((await next.call('run_report',probe)).recoveryProof.state,'unknown');
    await next.close();
  });
  f.verified(restored,['add','cleanup']);
  const final=await f.connect();
  const history=(await final.call('run_list',{resume:true})).runs;
  assert.deepEqual(history.map(entry=>entry.runId),[restored.run.runId,original]);
  const proof=(await final.call('run_report',probe)).recoveryProof;
  assert.equal(proof.verificationRunId,restored.run.runId);
  assert.equal(proof.state,'verified');
  const settled=await final.call('run_start',f.recoveryRequest('recover'));
  assert.equal(settled.started,false);
  assert.deepEqual(settled.recoveryProof,proof);
  assert.deepEqual(f.writes(),['add','cleanup']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,2);
  await final.close();
});

test('explicit stop after a disconnected cleanup leaves a read-only verification, never a second toggle',timeout,async t=>{
  const f=fixture(t);
  const original=(await f.run('write','sent-add')).run.runId;
  const interrupted=await f.run('recover','offline-cleanup',async(service,runId)=>{
    const lost=await f.connect();
    await lost.subscribe(runId);
    await lost.close();
    const resumed=await f.connect();
    const [active]=(await resumed.call('run_list',{resume:true})).runs;
    assert.equal(active.runId,runId);
    assert.equal(active.inProgress,true);
    assert.equal((await resumed.call('run_cancel',{runId})).state,'cancelling');
    await resumed.close();
  });
  assert.equal(interrupted.run.state,'cancelled');
  f.pending([...add,'cleanup remove']);
  assert.deepEqual(f.data().rows,f.initial);
  assert.deepEqual(f.writes(),['add','cleanup']);
  const observer=await f.connect();
  const [latest]=(await observer.call('run_list',{resume:true})).runs;
  assert.equal(latest.reviewWrite,true);
  assert.equal((await observer.call('run_report',{runId:original,recoveryProof:query})).recoveryProof.state,'pending');
  await observer.close();
  // A later authorized verification can now seal the original proof.
  f.nextTurn();
  f.verified(await f.run('verify'),['add','cleanup']);
});

test('a fresh request after interrupted write cannot repeat the same turn, even after recovery and restart',timeout,async t=>{
  const f=fixture(t);
  const first=await f.run('write','sent-add');
  const fresh={...f.originalRequest,requestId:randomUUID()};
  assert.throws(()=>f.start(fresh),/WRITE_TURN_REPLAY/);
  f.verified(await f.run('recover'),['add','cleanup']);
  assert.equal(f.start(f.originalRequest).runId,first.run.runId);
  for(const select of [undefined,{grep:'@trip'},{grep:'@trip$'},{caseTag:'trip'},{grep:'(?:@trip|@other)$'}]){
    assert.throws(()=>f.start({...fresh,unattended:false,purpose:'debug',catalogKey:undefined,select}),/WRITE_TURN_REPLAY/);
  }
  for(const change of [{},{unattended:false,purpose:'debug'},{sourceTurn:randomUUID()},
    {appId:undefined,appIds:{android:appId}},{writeScope:{projects,accountTags:{android:accountTag}}}]){
    assert.throws(()=>f.start({...fresh,...change}),/WRITE_TURN_REPLAY/);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,2);
  assert.deepEqual(f.writes(),['add','cleanup']);
  f.nextTurn();
  const next=await f.run('write','intent',undefined,fresh);
  assert.notEqual(next.run.runId,first.run.runId);
  f.verified(await f.run('verify'),['add','cleanup']);
});

test('daily series cannot be declared retroactively after a single write was recovered',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  const first=(await f.run('write','sent-add')).run.runId;
  f.pending(add);
  f.verified(await f.run('recover'),['add','cleanup']);
  for(const dailySeries of [undefined,{limit:2},{limit:2,previousRunId:first}]){
    assert.throws(()=>f.start({...f.originalRequest,requestId:randomUUID(),dailySeries}),/WRITE_SERIES|WRITE_TURN_REPLAY/);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,2);
  assert.deepEqual(f.writes(),['add','cleanup']);
});

test('daily series binds successful rounds too, including after restart and a duplicate MCP submission',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  Object.assign(f.originalRequest,{purpose:'regression',dailySeries:{limit:2}});
  const first=await f.run('write');
  assert.equal(first.run.state,'passed',JSON.stringify(first.errors));
  const client=await f.connect();
  const repeat=await client.call('run_start',f.originalRequest);
  assert.equal(repeat.runId,first.run.runId);
  assert.equal(repeat.deduplicated,true);
  assert.equal(repeat.dailySeries.limit,2);
  assert.equal(repeat.dailySeries.previousRunId,undefined);
  assert.equal(repeat.dailySeries.scope,undefined);
  await client.close();
  assert.throws(()=>f.start({...f.originalRequest,dailySeries:{limit:3}}),/REQUEST_CONFLICT|WRITE_SERIES/);
  const next=previousRunId=>({...f.originalRequest,requestId:randomUUID(),dailySeries:{limit:2,previousRunId}});
  const reject=dailySeries=>assert.throws(
    ()=>f.start({...f.originalRequest,requestId:randomUUID(),dailySeries}),/WRITE_SERIES|WRITE_TURN_REPLAY/);
  reject(undefined);
  reject({limit:2});
  const second=await f.run('write','',undefined,next(first.run.runId));
  assert.equal(second.run.state,'passed',JSON.stringify(second.errors));
  reject(undefined);
  reject({limit:2});
  reject({limit:2,previousRunId:second.run.runId});
  f.nextTurn();
  reject({limit:2,previousRunId:second.run.runId});
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,2);
  assert.deepEqual(f.writes(),['add','remove','add','remove']);
  assert.deepEqual(f.data().rows,f.initial);
});

test('daily series keeps a failed second identity check and continues only after explicit release before begin',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  const dailySeries={limit:2,allowRepair:true};
  Object.assign(f.originalRequest,{purpose:'regression',dailySeries});
  const next=previousRunId=>({...f.originalRequest,requestId:randomUUID(),dailySeries:{...dailySeries,previousRunId}});
  const failed=await f.run('write','second-identity');
  const first=failed.run.runId;
  assert.equal(failed.run.state,'failed',JSON.stringify(failed.errors));
  assert.equal(failed.acceptance.fullRegression,false);
  assert.deepEqual(f.actions(),['launch','identity','baseline','identity']);
  assert.deepEqual(f.data().rows,f.initial);
  assert.equal(f.proof().state,'not-started');
  assert.equal(f.proof(first,{...query,dataTag:testAccountTag('other')}).state,'unknown');
  assert.equal(f.start(f.originalRequest).runId,first);
  for(const mode of ['verify','recover']){
    const reply=f.start(f.recoveryRequest(mode));
    assert.equal(reply.started,false);
    assert.equal(reply.originalRunId,first);
    assert.deepEqual(reply.recoveryProof,f.proof());
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,1);
  const second=await f.run('write','',undefined,next(first));
  assert.equal(second.acceptance.fullRegression,true,JSON.stringify(second.errors));
  assert.equal(f.proof().state,'verified');
  assert.equal(f.proof(first).state,'not-started');
  assert.equal(f.db.prepare('SELECT state FROM runs WHERE id=?').get(first).state,'failed');
  assert.throws(()=>f.start(next(second.run.runId)),/WRITE_SERIES_LIMIT/);
  assert.deepEqual(f.writes(),['add','remove']);
  assert.deepEqual(f.data().rows,f.initial);
});

test('daily series rejects a lost guard connection before begin even when no pending marker exists',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  Object.assign(f.originalRequest,{purpose:'regression',dailySeries:{limit:2}});
  const first=await f.run('write','lost-before-begin');
  assert.deepEqual(f.actions(),['launch','identity','baseline','identity']);
  assert.equal(f.proof().state,'unknown');
  assert.throws(()=>f.start({...f.originalRequest,requestId:randomUUID(),
    dailySeries:{limit:2,previousRunId:first.run.runId}}),/WRITE_SERIES_RECOVERY/);
  assert.deepEqual(f.writes(),[]);
  assert.deepEqual(f.data().rows,f.initial);
});

test('daily series pins each authorized repair, preserves the failure, scope and remaining budget',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  const dailySeries={limit:3,allowRepair:true};
  Object.assign(f.originalRequest,{purpose:'regression',dailySeries});
  const first=(await f.run('write','sent-add')).run.runId;
  const next=previousRunId=>({...f.originalRequest,requestId:randomUUID(),catalogKey:f.key(),
    dailySeries:{...dailySeries,previousRunId}});
  const edit=mark=>writeFileSync(join(f.project,'trip.spec.ts'),suite()+mark);
  edit('\n// candidate');
  assert.throws(()=>f.start(next(first)),/WRITE_SERIES_RECOVERY/);
  f.verified(await f.run('recover'),['add','cleanup']);
  const second=next(first);
  assert.notEqual(second.catalogKey,f.originalRequest.catalogKey);
  assert.throws(()=>f.start({...second,dailySeries:{limit:3,previousRunId:first}}),/WRITE_SERIES_CONFLICT/);
  const flows=join(f.project,'testlab.flows.json'),original=readFileSync(flows,'utf8');
  writeFileSync(flows,original.replace('@trip$','@other$'));
  assert.throws(()=>f.start({...next(first),dailySeries}),/WRITE_SERIES_CONFLICT/);
  writeFileSync(flows,original);
  const config=join(f.project,'playwright.config.ts'),before=readFileSync(config,'utf8');
  writeFileSync(config,before+'\n// changed');
  assert.throws(()=>f.start(next(first)),/WRITE_SERIES_CONFLICT/);
  assert.throws(()=>f.start(second),/用例或平台已变化/);
  writeFileSync(config,before);
  const failed=await f.run('write','sent-add',undefined,second);
  assert.notEqual(failed.run.state,'passed');
  const id=failed.run.runId;
  f.verified(await f.run('recover'),['add','cleanup','add','cleanup']);
  edit('');
  assert.throws(()=>f.start(next(id)),/WRITE_SERIES_REVISION/);
  edit('\n// final');
  assert.equal(f.start(second).runId,id);
  assert.throws(()=>f.start(next(first)),/WRITE_SERIES_ORDER/);
  const final=await f.run('write','',undefined,next(id));
  assert.equal(final.run.state,'passed');
  assert.notEqual(final.run.inputDigest,failed.run.inputDigest);
  assert.throws(()=>f.start(next(final.run.runId)),/WRITE_SERIES_LIMIT/);
  assert.deepEqual(f.writes(),['add','cleanup','add','cleanup','add','remove']);
});

test('daily series cannot switch code after a pass or upgrade a fixed plan',timeout,async t=>{
  for(const allowRepair of [true,false]){
    const f=fixture(t,{unattended:false});
    const dailySeries={limit:2,allowRepair};
    Object.assign(f.originalRequest,{purpose:'regression',dailySeries});
    const first=await f.run('write');
    assert.equal(first.run.state,'passed');
    writeFileSync(join(f.project,'trip.spec.ts'),suite()+'\n// changed');
    const second={...f.originalRequest,requestId:randomUUID(),catalogKey:f.key(),
      dailySeries:{...dailySeries,previousRunId:first.run.runId}};
    assert.throws(()=>f.start(second),allowRepair?/WRITE_SERIES_REVISION/:/WRITE_SERIES_CONFLICT/);
    assert.deepEqual(f.writes(),['add','remove']);
  }
});

function siblingSeries(t,wrongTarget,{catalog=projects,limit=3}={}){
  const f=fixture(t,{unattended:false});
  const flows=['trip','peer'].map(id=>({id,title:id,projects:catalog,grep:'@'+id+'$',requiredChecks:checks}));
  writeFileSync(join(f.project,'testlab.flows.json'),JSON.stringify(flows));
  const edit=code=>writeFileSync(join(f.project,'peer.spec.ts'),code);
  edit(suite('peer',wrongTarget));
  const request=(id,previousRunId)=>({...f.originalRequest,requestId:randomUUID(),purpose:'regression',
    catalogKey:f.key(id),dailySeries:{limit,allowRepair:true,...(previousRunId&&{previousRunId})}});
  const runFlow=(id,previousRunId)=>f.run('write','',undefined,request(id,previousRunId));
  return Object.assign(f,{edit,request,runFlow});
}

test('a verified sibling repair advances only the exact pinned revision within the original series budget',timeout,async t=>{
  const f=siblingSeries(t,true);
  const first=await f.runFlow('trip');
  assert.equal(first.acceptance.fullRegression,true);
  const failed=await f.runFlow('peer');
  assert.equal(failed.run.state,'failed');
  assert.equal(failed.run.codePinned,true);
  assert.equal(failed.run.inputDigest,first.run.inputDigest);
  assert.deepEqual(failed.acceptance.unresolved,[]);
  assert.deepEqual(f.data().rows,f.initial);
  const next=()=>f.request('trip',first.run.runId);
  const reject=()=>assert.throws(()=>f.start(next()),/WRITE_SERIES_REVISION/);
  f.edit(suite('peer'));
  reject(); // A source edit alone does not prove the repair.
  const repaired=await f.runFlow('peer',failed.run.runId);
  assert.equal(repaired.acceptance.fullRegression,true);
  assert.equal(repaired.run.codePinned,true);
  assert.notEqual(repaired.run.inputDigest,first.run.inputDigest);
  const repeat=await f.runFlow('peer',repaired.run.runId);
  assert.equal(repeat.acceptance.fullRegression,true);
  assert.equal(repeat.run.inputDigest,repaired.run.inputDigest);
  f.edit(suite('peer')+'\n// unverified revision');
  reject();
  f.edit(suite('peer'));
  const archived='archived:'+repaired.run.runId;
  f.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run(archived);
  reject();
  f.db.prepare('DELETE FROM runtime_options WHERE name=?').run(archived);
  const expanded=next();
  expanded.dailySeries.limit++;
  assert.throws(()=>f.start(expanded),/WRITE_SERIES_CONFLICT/);
  assert.throws(()=>f.start(f.request('trip',repaired.run.runId)),/WRITE_SERIES_ORDER/);
  const follow=await f.runFlow('trip',first.run.runId);
  assert.equal(follow.acceptance.fullRegression,true);
  assert.equal(follow.run.inputDigest,repaired.run.inputDigest);
  f.edit(suite('peer',true));
  assert.throws(()=>f.start(f.request('trip',follow.run.runId)),/WRITE_SERIES_REVISION/);
  f.edit(suite('peer'));
  const last=await f.runFlow('trip',follow.run.runId);
  assert.equal(last.acceptance.fullRegression,true);
  assert.throws(()=>f.start(f.request('trip',last.run.runId)),/WRITE_SERIES_LIMIT/);
  assert.deepEqual(f.data().rows,f.initial);
  assert.deepEqual(f.writes(),['add','remove','add','cleanup','add','remove','add','remove','add','remove','add','remove']);
});

test('a sibling can follow multiple verified failed revisions only after the final pass',timeout,async t=>{
  const f=siblingSeries(t,true);
  const own=await f.runFlow('trip');
  const original=await f.runFlow('peer');
  assert.equal(original.run.state,'failed');
  f.edit(suite('peer',true)+'\n// partial repair');
  const middle=await f.runFlow('peer',original.run.runId);
  assert.equal(middle.run.state,'failed');
  assert.notEqual(original.run.inputDigest,middle.run.inputDigest);
  const next=()=>f.request('trip',own.run.runId);
  const reject=()=>assert.throws(()=>f.start(next()),/WRITE_SERIES_REVISION/);
  reject();
  f.edit(suite('peer'));
  const final=await f.runFlow('peer',middle.run.runId);
  assert.equal(final.acceptance.fullRegression,true);
  const archived='archived:'+middle.run.runId;
  f.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run(archived);
  reject();
  f.db.prepare('DELETE FROM runtime_options WHERE name=?').run(archived);
  const follow=await f.runFlow('trip',own.run.runId);
  assert.equal(follow.acceptance.fullRegression,true);
  assert.equal(follow.run.inputDigest,final.run.inputDigest);
  assert.deepEqual(f.data().rows,f.initial);
});

test('a selected platform follows an intermediate repair that first passed then failed',timeout,async t=>{
  const f=siblingSeries(t,true,{catalog:['android','ios'],limit:4});
  const first=await f.runFlow('trip');
  assert.equal(first.acceptance.selectedRegression,true);
  assert.equal(first.acceptance.fullRegression,false);
  const failed=await f.runFlow('peer');
  assert.equal(failed.run.state,'failed');
  f.edit(suite('peer'));
  const passing=await f.runFlow('peer',failed.run.runId);
  assert.equal(passing.acceptance.selectedRegression,true);
  const broken=await f.run('write','wrong-target',undefined,f.request('peer',passing.run.runId));
  assert.equal(broken.run.state,'failed');
  assert.equal(broken.run.inputDigest,passing.run.inputDigest);
  f.edit(suite('peer')+'\n// final repair');
  const fixed=await f.runFlow('peer',broken.run.runId);
  assert.equal(fixed.acceptance.selectedRegression,true);
  const archived='archived:'+passing.run.runId;
  f.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run(archived);
  assert.throws(()=>f.start(f.request('trip',first.run.runId)),/WRITE_SERIES_REVISION/);
  f.db.prepare('DELETE FROM runtime_options WHERE name=?').run(archived);
  const follow=await f.runFlow('trip',first.run.runId);
  assert.equal(follow.acceptance.selectedRegression,true);
  assert.equal(follow.run.inputDigest,fixed.run.inputDigest);
  assert.deepEqual(f.data().rows,f.initial);
});

test('a sibling with different explicit isolation cannot authorize a revision',timeout,async t=>{
  const f=siblingSeries(t,true);
  const own=previous=>({...f.request('trip',previous),independentDevices:false});
  const peer=previous=>({...f.request('peer',previous),independentDevices:true});
  const first=await f.run('write','',undefined,own());
  const failed=await f.run('write','',undefined,peer());
  assert.equal(failed.run.state,'failed');
  f.edit(suite('peer'));
  const repaired=await f.run('write','',undefined,peer(failed.run.runId));
  assert.equal(repaired.acceptance.fullRegression,true);
  assert.throws(()=>f.start(own(first.run.runId)),/WRITE_SERIES_REVISION/);
});

test('a first ordinary pass on another revision is not a sibling repair',timeout,async t=>{
  const f=siblingSeries(t,false);
  const first=await f.runFlow('trip');
  assert.equal(first.acceptance.fullRegression,true);
  f.edit(suite('peer')+'\n// unrelated change');
  const unrelated=await f.runFlow('peer');
  assert.equal(unrelated.acceptance.fullRegression,true);
  assert.notEqual(unrelated.run.inputDigest,first.run.inputDigest);
  assert.throws(()=>f.start(f.request('trip',first.run.runId)),/WRITE_SERIES_REVISION/);
  assert.deepEqual(f.writes(),['add','remove','add','remove']);
  assert.deepEqual(f.data().rows,f.initial);
});

test('daily series spends a failed attempt, waits for its own recovery, and continues without replay or forks',timeout,async t=>{
  const f=fixture(t,{unattended:false});
  Object.assign(f.originalRequest,{purpose:'regression',assistance:true,dailySeries:{limit:3}});
  const first=(await f.run('write','sent-add')).run.runId;
  const next=previousRunId=>({...f.originalRequest,requestId:randomUUID(),dailySeries:{limit:3,previousRunId}});
  const second=next(first);
  const reject=(change={},owner=source)=>assert.throws(
    ()=>f.start({...next(first),...change},owner),/WRITE_SERIES|WRITE_TURN_REPLAY/);
  f.pending(add);
  reject();
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,1);
  const restored=await f.run('recover');
  f.verified(restored,['add','cleanup']);
  reject({dailySeries:undefined});
  reject({dailySeries:{limit:3}});
  reject({dailySeries:{limit:4,previousRunId:first}});
  reject({dailySeries:{limit:3,previousRunId:first,allowRepair:true}});
  reject({dailySeries:{limit:3,previousRunId:restored.run.runId}});
  reject({assistance:false});
  reject({writeScope:{...writeScope,accountTag:testAccountTag('other')}});
  reject({writeScope:{...writeScope,dataTags:{android:testAccountTag('other')}}});
  reject({appId:'org.example.other'});
  reject({environment:'other'});
  reject({},'other-conversation');
  // If the verification itself goes missing, a previously verified receipt
  // cannot be substituted for a fresh check of the durable ledger.
  const archived='archived:'+restored.run.runId;
  f.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run(archived);
  reject();
  f.db.prepare('DELETE FROM runtime_options WHERE name=?').run(archived);
  assert.equal(f.start(f.originalRequest).runId,first);
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,2);
  // A live successor and a completed successor both exclude a second child.
  const pass=await f.run('write','late-receipt',async(_service,runId)=>{
    assert.equal(f.start(second).runId,runId);
    reject();
    reject(next(runId));
  },second);
  assert.equal(pass.run.state,'passed',JSON.stringify(pass.errors));
  assert.equal(f.start(second).runId,pass.run.runId);
  reject();
  reject({dailySeries:undefined});
  const third=next(pass.run.runId);
  const last=await f.run('write','',undefined,third);
  assert.equal(last.run.state,'passed',JSON.stringify(last.errors));
  assert.equal(f.start(third).runId,last.run.runId);
  reject(next(last.run.runId));
  reject({dailySeries:undefined});
  reject({dailySeries:{limit:3}});
  assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,4);
  assert.deepEqual(f.writes(),['add','cleanup','add','remove','add','remove']);
  assert.deepEqual(f.data().rows,f.initial);
});

test('direct account recovery rejects foreign origins, archived sources and replay after restart',timeout,async t=>{
  const f=fixture(t);
  const original=(await f.run('write','sent-add')).run.runId;
  for(const mode of ['verify','recover']){
    const actions=f.actions();
    const request=f.recoveryRequest(mode);
    const mismatch=/WRITE_RECOVERY_MISMATCH/;
    assert.throws(()=>f.start(request,'other-session'),mismatch);
    for(const change of [{androidDevice:'other-device'},{appId:'org.other'},{environment:'other'},
      {writeScope:{...request.writeScope,[mode+'RunId']:randomUUID()}}])
      assert.throws(()=>f.start({...request,...change}),mismatch);
    f.db.prepare('INSERT INTO runtime_options VALUES (?,1)').run('archived:'+original);
    assert.throws(()=>f.start(request),mismatch);
    f.db.prepare('DELETE FROM runtime_options WHERE name=?').run('archived:'+original);
    assert.equal(f.db.prepare('SELECT count(*) n FROM runs WHERE request=?').get(request.requestId).n,0);
    assert.deepEqual(f.actions(),actions);
    f.pending(add);
    const report=await f.run(mode,'',undefined,request);
    assert.throws(()=>f.start(request,'other-session'),/REQUEST_CONFLICT/);
    assert.equal(f.start(request).runId,report.run.runId);
    if(mode==='verify'){
      assert.notEqual(report.run.state,'passed');
      f.pending(add);
    }else f.verified(report,['add','cleanup']);
  }
  const settled=f.actions();
  const count=f.db.prepare('SELECT count(*) n FROM runs').get().n;
  for(const mode of ['verify','recover']){
    const receipt=f.start(f.recoveryRequest(mode));
    assert.equal(receipt.started,false);
    assert.equal(receipt.runId,undefined);
    assert.equal(receipt.originalRunId,original);
    assert.equal(receipt.recoveryProof.state,'verified');
    assert.equal(f.db.prepare('SELECT count(*) n FROM runs').get().n,count);
    assert.deepEqual(f.actions(),settled);
  }
});

test('intent persisted before dispatch survives worker death and permits only a read-back',timeout,async t=>{
  const f=fixture(t);
  await f.run('write','intent');
  f.pending(add);
  assert.deepEqual(f.writes(),[]);
  f.verified(await f.run('verify'),[]);
});

test('loss after dispatch needs original identity and exact ownership before cleanup',timeout,async t=>{
  const f=fixture(t);
  await f.run('write','sent-add');
  f.pending(add);
  assert.deepEqual(f.data().rows,[...f.initial,f.target]);
  for(const [mode,fault] of [['verify',''],['recover','wrong-account']]){
    assert.notEqual((await f.run(mode,fault)).run.state,'passed');
    f.pending(add);
  }
  const state=f.data();
  f.save({...state,owner:'outside'});
  assert.notEqual((await f.run('recover')).run.state,'passed');
  f.pending(add);
  assert.deepEqual(f.writes(),['add']);
  f.save(state);
  f.verified(await f.run('recover'),['add','cleanup']);
});

for(const phase of ['business','cleanup','recovery']){
  test('death during '+phase+' removal does not replay a toggle',timeout,async t=>{
    const f=fixture(t);
    await f.run('write',phase==='business'?'sent-remove':phase==='cleanup'?'sent-cleanup':'sent-add');
    if(phase==='recovery'){
      f.pending(add);
      assert.notEqual((await f.run('recover','sent-cleanup')).run.state,'passed');
    }
    f.pending([...add,(phase==='business'?'business':'cleanup')+' remove']);
    f.verified(await f.run('recover'),['add',phase==='business'?'remove':'cleanup']);
  });
}

test('a removal still in flight at worker death cannot be dispatched again by recovery',timeout,async t=>{
  const f=fixture(t);
  await f.run('write','late-remove');
  const intents=[...add,'business remove'];
  f.pending(intents);
  const rejected=await f.run('recover');
  assert.notEqual(rejected.run.state,'passed');
  assert.match(JSON.stringify(rejected),/ROUNDTRIP_REPLAY/);
  f.pending(intents);
  assert.deepEqual(f.writes(),['add','remove']);
  const state=f.data();
  assert.equal(state.inFlight,'remove');
  f.save({...state,inFlight:null,rows:state.rows.filter(id=>id!==f.target)});
  f.verified(await f.run('verify'),['add','remove']);
});

test('late SDK reply after revocation cannot open another action or replace a pending proof',timeout,async t=>{
  const f=fixture(t);
  let observed;
  await f.run('write','late-receipt',async(service,id)=>{
    for(const scope of [{accountTag},{accountTag:testAccountTag('other'),dataTag}])
      assert.throws(()=>reserveApi(f.storage,scope),/WRITE_ACCOUNT_BUSY/);
    observed=f.actions();
    // Delay process termination to exercise a worker that actually receives
    // a late SDK response after the service has revoked the two permissions.
    const slot=service.active.get(id);
    rmSync(slot.permit);
    await slot.guard.close();
  });
  assert.deepEqual(f.actions(),[...observed,'receipt']);
  f.pending(add);
  f.verified(await f.run('recover'),['add','cleanup']);
});

test('explicit stop while add is in flight survives restart and late application',timeout,async t=>{
  const f=fixture(t);
  const report=await f.run('write','cancel-in-flight',(service,id)=>service.cancel(id));
  assert.equal(report.run.state,'cancelled');
  f.pending(add);
  assert.notEqual((await f.run('verify')).run.state,'passed');
  f.pending(add);
  const state=f.data();
  assert.equal(state.inFlight,'add');
  f.save({...state,inFlight:null,rows:[...state.rows,f.target],owner:report.run.runId});
  f.verified(await f.run('recover'),['add','cleanup']);
});
