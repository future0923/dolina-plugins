import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
const load=file=>import(pathToFileURL(resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist',file)));
const {Runs}=await load('runs.mjs');
const {serveClient,workSignal}=await load('protocol.mjs');

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'tl-wait-')),project=join(root,'suite'),data=join(root,'data');
  const cli=join(project,'node_modules/@playwright/test');
  mkdirSync(cli,{recursive:true});
  writeFileSync(join(project,'playwright.config.ts'),'');
  writeFileSync(join(cli,'cli.js'),'setInterval(()=>{},1000)');
  const service=new Runs(project,data);
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  let id=0;
  async function rpc(method,params,expectedError){
    const message=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const {result}=JSON.parse((await message)[0]);
    assert.equal(result.isError,expectedError,result.content?.[0]?.text);
    return result;
  }
  t.after(async()=>{
    client.destroy(); socket.destroy();
    for(const runId of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:4000});
    }
    clearTimeout(service.queueTimer); service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  service.capacity=2;
  const start=requestId=>service.start({requestId,projects:['api'],environment:'fixture'},undefined,'owner').runId;
  const first=start('first'), slow=start('slow');
  const notify=(index,runId=first)=>service.append(runId,{kind:'case.end',attention:'attempt',project:'api',
    caseId:'example-'+index,attempt:0,result:'failed',outcome:'unexpected'});
  return {service,first,slow,notify,rpc,project,data};
}

test('wait-any preserves event order across page boundaries, ignores replay and reopens after restart',async t=>{
  const {service,first,slow,notify,project,data}=fixture(t);
  const items=[{runId:first},{runId:slow}];
  for(let i=0;i<35;i++)notify(i);
  notify(0,slow);
  const a=await service.waitAny({runs:items},'owner');
  assert.deepEqual(a.results.map(v=>v.changes.length),[32,1]);
  assert.equal(a.results[0].more,true);
  const b=await service.waitAny(a.nextForResult.arguments,'owner');
  assert.equal(b.results.length,1);
  assert.equal(b.results[0].runId,first);
  assert.deepEqual([...a.results[0].changes,...b.results[0].changes].map(v=>v.caseId),
    Array.from({length:35},(_,i)=>'example-'+i));
  const next=b.nextForResult.arguments.runs;
  assert.deepEqual((await service.waitAny({runs:next,waitMs:0},'owner')).results,[]);
  const mixed=await service.waitAny({runs:[{runId:'unknown'},...next]},'owner');
  assert.deepEqual(mixed.unavailable,['unknown']);
  assert.deepEqual(mixed.nextForResult.arguments.runs,next);
  const aborted=new AbortController();
  const waiting=service.waitAny({runs:next},'owner',aborted.signal);
  aborted.abort();
  await assert.rejects(waiting,{name:'AbortError'});
  for(const id of [first,slow]){
    assert.equal(service.changes.listenerCount('project:'+id),0);
    service.cancel(id);
    await service.status({runId:id,waitFor:'completion'});
  }
  const reopened=new Runs(project,data);
  try{
    const replay=await reopened.waitAny(a.nextForResult.arguments,'owner');
    assert.deepEqual(replay.results[0].changes,b.results[0].changes);
    assert.equal(replay.nextForResult,undefined);
    assert.equal(replay.results[0].state,'cancelled');
    await assert.rejects(reopened.waitAny({runs:items},'other'),/RUN_NOT_FOUND/);
  }finally{clearTimeout(reopened.queueTimer);reopened.db.close();}
});

test('a new MCP connection may observe only original waits without delivering data or reissuing a request',async t=>{
  const {service,first,slow,notify,rpc}=fixture(t);
  await rpc('initialize',{});
  const tools=(await rpc('tools/list',{})).tools;
  assert.deepEqual(tools.filter(d=>d.annotations.dolina.resumeWait).map(d=>d.name).sort(),['run_status','run_wait_any']);
  const args={runId:first,waitFor:'completion',afterSeq:0};
  const meta={'dolina/sourceConversation':'owner','dolina/completionWaitMs':5};
  assert.equal((await rpc('tools/call',{name:'run_status',arguments:args,_meta:meta}))._meta['dolina/pending'],true);
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,service);
  let id=0;
  const send=async(method,params)=>{
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  };
  await send('initialize',{});
  const read=(name='run_status',request=args,extra={})=>send('tools/call',{name,arguments:request,
    _meta:{...meta,'dolina/resumeWait':true,...extra}});
  assert.equal((await read())._meta['dolina/pending'],true);
  for(const extra of [{'dolina/sourceConversation':'other'},{'dolina/sourceTurn':'turn'},{'dolina/userGesture':true},
    {'dolina/managedRead':true},{'dolina/completionWaitMs':0},{'dolina/userInput':{probe:true,signal:{action:'resume'}}},
    {'dolina/userInput':{probe:false,handled:null,signal:{action:'resume'}}}])
    assert.equal((await read('run_status',args,extra)).isError,true);
  for(const patch of [{afterSeq:50000},{afterSeq:-1},{waitFor:'events'},{waitMs:5},{assistanceRequest:'test'}])
    assert.equal((await read('run_status',{...args,...patch})).isError,true);
  assert.equal((await read('run_cancel',{runId:first})).isError,true);
  assert.equal((await read('run_wait_any',{runs:[{runId:first},{runId:slow,afterSeq:5000}]})).isError,true);
  const many={runs:[{runId:first,afterSeq:0},{runId:slow}]};
  assert.equal((await read('run_wait_any',many))._meta['dolina/pending'],true);
  notify(0);
  for(const result of [await read(),await read('run_wait_any',many)])
    assert.deepEqual(result,{content:[{type:'text',text:'{"state":"changed"}'}]});
  const original=JSON.parse((await rpc('tools/call',{name:'run_status',arguments:args,_meta:meta})).content[0].text);
  assert.equal(original.changes[0].caseId,'example-0');
  assert.equal((await read('run_status',original.nextForResult.arguments))._meta['dolina/pending'],true);
  const pending=read('run_status',{...args,runId:slow},{'dolina/completionWaitMs':3000});
  await t.waitFor(()=>assert.ok(service.changes.listenerCount('project:'+slow)>0));
  service.team={scope:'other-team'};
  try {
    notify(1,slow);
    assert.equal((await pending).isError,true);
  }finally{service.team=undefined;}
  assert.deepEqual([...service.active.keys()],[first,slow]);
  assert.equal(service.list().length,2);
});

test('20 pending MCP waits each wake on a durable change before the peer finishes',async t=>{
  const {service,first,slow,notify,rpc}=fixture(t);
  await rpc('initialize',{});
  let runs=[{runId:first},{runId:slow}];
  const elapsed=[];
  for(let i=0;i<20;i++){
    const reply=rpc('tools/call',{name:'run_wait_any',arguments:{runs},
      _meta:{'dolina/sourceConversation':'owner','dolina/completionWaitMs':3000}});
    for(let j=0;j<200&&service.changes.listenerCount('project:'+first)===0;j++)await delay(5);
    assert.ok(service.changes.listenerCount('project:'+first)>0);
    const start=performance.now();
    notify(i);
    const message=await reply;
    assert.equal(message._meta?.["dolina/work"],"failure");
    const result=JSON.parse(message.content[0].text);
    elapsed.push(performance.now()-start);
    assert.equal(result.results[0].changes[0].caseId,'example-'+i);
    assert.equal(service.row(slow).state,'running');
    runs=result.nextForResult.arguments.runs;
  }
  elapsed.sort((a,b)=>a-b);
  t.diagnostic(JSON.stringify({samples:elapsed.length,medianMs:elapsed[9],p95Ms:elapsed[18],maxMs:elapsed[19]}));
  assert.ok(elapsed[18]<2000);
});

function watching(service,runId,projects=['android']){
  const slot=service.active.get(runId);
  slot.assistance=true;
  const args={runId,waitFor:'completion',afterSeq:0};
  const configure=extra=>service.db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify({
    projects,environment:'fixture',assistance:true,...extra}),runId);
  configure();
  const emit=(kind,project=projects[0],details={})=>service.append(runId,{kind,project,attempt:0,
    caseId:'private-case-'+project,stepId:'private-step-'+project,...details});
  for(const project of projects){
    emit('case.begin',project,{title:'private-case-title'});
    emit('step.begin',project,{category:'test.step',title:'private-target'});
  }
  const decision={kind:'pageDecision',intent:'wait',reason:'undeclared',route:'viewport',frames:4,
    candidates:0,remainingMs:57545,label:'private-data',options:['private-action']};
  const attach=(project=projects[0],patch={},event={})=>{
    emit('step.begin',project,{stepId:'attach',category:'test.attach',parentId:'private-step-'+project});
    emit('step.end',project,{stepId:'attach',evidenceStepId:'private-step-'+project,
      evidence:[{kind:'observe',data:{...decision,...patch}}],...event});
  };
  const image=(project=projects[0],patch={},end={})=>{
    const parent='private-step-'+project;
    emit('step.begin',project,{stepId:'image',category:'test.attach',parentId:parent});
    emit('artifact',project,{name:'等待现场.png',contentType:'image/png',body:png,...patch});
    emit('step.end',project,{stepId:'image',evidenceStepId:parent,...end});
  };
  const read=(source='owner',extra={})=>service.status({...args,waitMs:0,...extra},undefined,source);
  return {slot,args,emit,attach,image,decision,configure,read};
}

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('early page hints are owner-only, bounded, independent of the paired image, and expire with the wait',async t=>{
  const {service,first,slow,rpc}=fixture(t);
  await rpc('initialize',{});
  const signal={kind:'pageSignal',phase:'sampling',value:'placeholder',route:'native'};
  const {read,attach,image,configure,args}=watching(service,first);
  for(const patch of [{phase:'timeout'},{value:'private-name'},{route:'private-name'},{frames:2},
    {remainingMs:4999},{remainingMs:120001}])attach(undefined,{...signal,...patch});
  assert.equal((await read()).waitReview,undefined);
  attach(undefined,signal);
  assert.equal((await read('other')).waitReview,undefined);
  configure({unattended:true});
  assert.equal((await read()).waitReview,undefined);
  configure();
  image();
  attach();
  const reply=await rpc('tools/call',{name:'run_status',arguments:args,_meta:{
    'dolina/sourceConversation':'owner','dolina/completionWaitMs':50}});
  const {waitReview:hint,nextForResult}=JSON.parse(reply.content[0].text);
  assert.equal(hint.page,'placeholder');
  assert.equal(hint.reason,'page-state');
  assert.match(hint.next,/只读/);
  assert.doesNotMatch(JSON.stringify(reply),/private-|artifactId|options|image\/png/);
  const paired=await read('owner',nextForResult.arguments);
  assert.ok(paired.waitReview.artifactId);
  assert.ok(paired.waitReview.seq>hint.seq);
  attach(undefined,signal);
  assert.equal((await read()).waitReview,undefined);
  const ios=watching(service,slow,['ios']);
  ios.attach('ios',signal);
  assert.ok(ios.slot.signalReviews.get('ios'));
  ios.attach('ios',{...signal,phase:'timeout'});
  assert.equal((await ios.read()).waitReview,undefined);
  assert.equal(service.row(first).state,'running');
});

test('an owner can explicitly view only the paired wait frame without base64 text or changing desktop history',async t=>{
  const {service,first:runId,slow,rpc}=fixture(t);
  await rpc('initialize',{});
  const {attach,image,emit}=watching(service,runId,['android','ios']);
  const call=(args,meta={},err)=>rpc('tools/call',{name:'artifact_get',arguments:args,
    _meta:{'dolina/sourceConversation':'owner',...meta}},err);
  // Same bytes with another logical owner must not change the returned id.
  emit('artifact','android',{name:'ordinary.png',contentType:'image/png',body:png});
  image();
  const jpeg='/9j/2Q==';
  image('ios',{name:'等待现场.jpg',contentType:'image/jpeg',body:jpeg});
  attach();
  attach('ios');
  const reply=await rpc('tools/call',{name:'run_status',arguments:{runId,waitFor:'completion',waitMs:0},
    _meta:{'dolina/sourceConversation':'owner'}});
  const {waitReview,nextForResult}=JSON.parse(reply.content[0].text);
  assert.equal(reply.content.length,1);
  assert.match(waitReview.next,/asImage=true/);
  assert.ok(!JSON.stringify(reply).includes(png));
  const id=waitReview.artifactId;
  const events=(await service.status({runId})).events.filter(e=>e.kind==='artifact');
  assert.equal(id,events[1].artifactId);
  assert.notEqual(id,events[0].artifactId);
  const args={runId,id,asImage:true};
  assert.deepEqual((await call(args)).content,[{type:'image',mimeType:'image/png',data:png}]);
  const second=await service.waitAny({runs:[{runId,afterSeq:nextForResult.arguments.afterSeq}],waitMs:0},'owner');
  const other=second.results[0].waitReview.artifactId;
  assert.equal(other,events[2].artifactId);
  assert.deepEqual((await call({...args,id:other})).content,[{type:'image',mimeType:'image/jpeg',data:jpeg}]);
  for(const meta of [{'dolina/sourceConversation':'foreign'},{'dolina/sourceConversation':undefined},
    {'dolina/managedRead':true},{'dolina/userGesture':true},{'dolina/userInput':{probe:true}}]){
    const denied=await call(args,meta,true);
    assert.equal(denied.content[0].text,'ARTIFACT_IMAGE_UNAVAILABLE');
  }
  for(const patch of [{runId:slow},{runId:'explore:'+runId},{id:randomUUID()},{asImage:'true'}]){
    assert.ok(!JSON.stringify(await call({...args,...patch},{},true)).includes(png));
  }
  for(const input of [{runId,id},{runId,id,asImage:false}]){
    const history=await call(input,{'dolina/managedRead':true});
    assert.deepEqual(JSON.parse(history.content[0].text),{contentType:'image/png',purged:false,body:png});
  }
  service.team={scope:'another'};
  assert.equal(service.artifactFrame(runId,id,'owner'),undefined);
  service.team=undefined;
  const change=service.db.prepare('UPDATE artifacts SET bytes=?,mime=? WHERE id=?');
  for(const [bytes,mime] of [[null,'image/png'],[Buffer.from('invalid'),'image/png'],[Buffer.from(png,'base64'),'text/plain'],
    [Buffer.from(png,'base64'),'image/jpeg'],[Buffer.concat([Buffer.from(png,'base64'),Buffer.alloc(2097152)]),'image/png']]){
    change.run(bytes,mime,events[0].artifactId);
    assert.equal((await call(args,{},true)).content[0].text,'ARTIFACT_IMAGE_UNAVAILABLE');
  }
});

test('a wait review never borrows an unrelated, stale, failed or absent picture',async t=>{
  for(const [patch,end,between] of [[{attempt:1}],[{stepId:'other'}],[{caseId:'another'}],[{name:'等待现场.jpg'}],
    [{name:'ordinary.png'}],[{body:''}],[{},{error:'broken'}],[{},{},true]]){
    const {service,first}=fixture(t);
    const {attach,read,image}=watching(service,first);
    image(undefined,patch,end);
    if(between)attach(undefined,{route:'native'});
    attach();
    const {waitReview}=await read();
    assert.ok(waitReview);
    assert.ok(!Object.hasOwn(waitReview,'artifactId'));
    assert.doesNotMatch(waitReview.next,/artifact_get/);
  }
});

test('live undeclared viewport waits notify only their owner once without sharing fields, frames or action authority',async t=>{
  const {service,first:runId,rpc}=fixture(t);
  await rpc('initialize',{});
  const {args,attach,slot,read}=watching(service,runId);
  const status=(extra={},request=args)=>rpc('tools/call',{name:'run_status',arguments:request,_meta:{
    'dolina/sourceConversation':'owner','dolina/completionWaitMs':20,...extra}});
  const pending=status({'dolina/completionWaitMs':3000});
  await t.waitFor(()=>assert.ok(service.changes.listenerCount('project:'+runId)));
  attach();
  const reply=await pending;
  assert.equal(reply._meta,undefined);
  assert.equal(reply.content.length,1);
  const value=JSON.parse(reply.content[0].text);
  const {waitReview,nextForResult}=value;
  assert.equal(value.state,'running');
  assert.deepEqual(Object.keys(value).sort(),['nextForResult','runId','state','waitReview']);
  assert.deepEqual(waitReview,{project:'android',seq:nextForResult.arguments.afterSeq,reason:'undeclared',
    route:'viewport',frames:4,remainingMs:57545,next:waitReview.next});
  assert.match(waitReview.next,/不授权操作/);
  assert.doesNotMatch(JSON.stringify(reply),/private-|assistance|request|options/);
  assert.ok(waitReview.seq>0);
  assert.equal(slot.assisted,undefined);
  assert.throws(()=>service.replyAssistance({runId,request:'x',option:0},'owner'),/UNAVAILABLE|EXPIRED/);
  attach();
  assert.equal((await read()).waitReview,undefined);
  assert.equal((await status({},nextForResult.arguments))._meta['dolina/pending'],true);
  assert.equal(service.row(runId).state,'running');
});

test('wait review ignores malformed facts, invalid subscriptions and stale parents and does not consume on resume',async t=>{
  const {service,first:runId,rpc}=fixture(t);
  await rpc('initialize',{});
  const {slot,attach,read,configure,args}=watching(service,runId);
  for(const patch of [{route:'native'},{intent:'entry'},{frames:3},{frames:4.5},{frames:1e9},{candidates:1},
    {reason:'assist'},{remainingMs:2},{remainingMs:1e10},{remainingMs:'60000'}])attach(undefined,patch);
  for(const detail of [{attempt:1},{evidenceStepId:'unknown'},{error:'private-error'}])
    attach(undefined,{},detail);
  assert.equal((await read()).waitReview,undefined);
  slot.assistance=false;
  attach();
  slot.assistance=true;
  assert.equal((await read()).waitReview,undefined);
  attach();
  assert.equal((await read('other')).waitReview,undefined);
  assert.equal((await read('owner',{afterSeq:1e6})).waitReview,undefined);
  for(const patch of [{projects:['ios']},{team:{scope:'other'}},{assistance:false},{unattended:true}]){
    configure(patch);
    assert.equal((await read()).waitReview,undefined);
  }
  configure();
  const status=meta=>rpc('tools/call',{name:'run_status',arguments:meta['dolina/resumeWait']?args:{...args,waitMs:0},
    _meta:{'dolina/sourceConversation':'owner','dolina/completionWaitMs':5,...meta}});
  for(const meta of [{'dolina/userGesture':true},{'dolina/managedRead':true},{'dolina/userInput':{probe:true}}]){
    const reply=await status(meta);
    assert.doesNotMatch(reply.content[0].text,/waitReview/);
  }
  const resumed=await status({'dolina/resumeWait':true});
  assert.equal(resumed.content[0].text,'{"state":"changed"}');
  assert.equal((await read()).waitReview.project,'android');
});

test('multi-run waits keep cursors independent and give live questions and failures priority over wait hints',async t=>{
  const {service,first,slow,rpc,notify}=fixture(t);
  await rpc('initialize',{});
  const a=watching(service,first,['android','ios']),b=watching(service,slow,['ios']);
  const runs=[{runId:first},{runId:slow}];
  const wait=(args,extra={})=>rpc('tools/call',{name:'run_wait_any',arguments:args,_meta:{
    'dolina/sourceConversation':'owner','dolina/completionWaitMs':3000,...extra}});
  const pending=wait({runs});
  await t.waitFor(()=>assert.ok(service.changes.listenerCount('project:'+first)));
  a.attach('ios');
  const reply=await pending;
  assert.equal(reply._meta,undefined);
  const one=JSON.parse(reply.content[0].text);
  assert.equal(one.results.length,1);
  assert.equal(one.results[0].waitReview.project,'ios');
  assert.deepEqual(one.nextForResult.arguments.runs,[{runId:first,afterSeq:one.results[0].waitReview.seq},
    {runId:slow,afterSeq:0}]);
  a.attach('android');
  b.attach();
  b.emit('user.wait','ios',{data:{token:randomUUID(),question:'private-question',deadlineAt:Date.now()+30000}});
  const resumed=await wait(one.nextForResult.arguments,{'dolina/resumeWait':true});
  assert.equal(resumed.content[0].text,'{"state":"changed"}');
  const many=JSON.parse((await wait(one.nextForResult.arguments)).content[0].text);
  assert.equal(many.results[0].waitReview.project,'android');
  assert.ok(many.results[1].needsInput);
  assert.equal(many.results[1].waitReview,undefined);
  assert.doesNotMatch(JSON.stringify(many),/private-/);
  b.emit('step.end');
  notify(1);
  const failure=await wait(many.nextForResult.arguments);
  assert.equal(failure._meta['dolina/work'],'failure');
  const last=JSON.parse(failure.content[0].text);
  assert.equal(last.results.length,1);
  assert.equal(last.results[0].changes[0].result,'failed');
  assert.deepEqual((await service.waitAny({runs:last.nextForResult.arguments.runs,waitMs:0},'owner')).results,[]);
});

test('ended attempts, expired budgets, errors and cancellation retire wait reviews without replay',async t=>{
  for(const end of ['step.end','case.end','retry','run.end','released','error','expired','cancel']){
    const {service,first}=fixture(t);
    const {emit,decision,read,slot}=watching(service,first);
    emit('observe','android',{data:decision,stepId:undefined});
    assert.ok(slot.waitReviews?.get('android'),end);
    if(end==='retry')emit('case.begin','android',{attempt:1});
    else if(end==='error')emit('runner.error','android',{message:'private-error'});
    else if(end==='expired')slot.waitReviews.get('android').expires=Date.now()-1;
    else if(end==='cancel')service.cancel(first);
    else if(end==='released')emit('project.result','android',{state:'failed',released:true});
    else emit(end);
    assert.equal((await read()).waitReview,undefined,end);
    if(end==='cancel'){
      await service.status({runId:first,waitFor:'completion'});
      assert.equal((await read()).waitReview,undefined);
    }
  }
});

test('exploration only exposes the device session and rejects obsolete arguments before launch',async t=>{
  const {rpc}=fixture(t);
  await rpc('initialize',{});
  const tools=(await rpc('tools/list',{})).tools;
  const start=tools.find(t=>t.name==='explore_start');
  const status=tools.find(t=>t.name==='explore_status');
  assert.equal(start.annotations.dolina.category,'device');
  assert.deepEqual(Object.keys(start.inputSchema.properties).sort(),['activity','app','budget','device','platform']);
  assert.deepEqual(Object.keys(status.inputSchema.properties).sort(),['frameId','sessionId']);
  for(const [name,args] of [
    ['explore_start',{platform:'android',device:'unregistered',app:'test.sample',probe:'appium'}],
    ['explore_start',{platform:'ios',device:'unregistered',app:'test.sample',prepareWda:true}],
    ['explore_status',{sessionId:randomUUID(),probe:'appium-tabs'}],
  ]){
    const result=await rpc('tools/call',{name,arguments:args},true);
    assert.equal(result.content[0].text,'Invalid tool arguments');
  }
});

test('entry frame travels only in a live single-run MCP completion for its owner',async t=>{
  const {service,first:runId,rpc}=fixture(t);
  await rpc('initialize',{});
  const slot=service.active.get(runId);
  slot.assistance=true;
  const id=randomUUID(),token=randomUUID();
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const emit=(kind,extra)=>service.append(runId,{kind,caseId:'observe',attempt:0,...extra});
  emit('case.begin',{project:'android',title:'read'});
  emit('step.begin',{stepId:'parent',category:'test.step',title:'read'});
  emit('artifact',{stepId:'parent',name:'entry-'+id+'.png',contentType:'image/png',body:image});
  emit('assist.wait',{stepId:'parent',data:{token,id,entryFrame:true,label:'read',rule:'pick',
    observed:'two matches',options:['one','two'],deadlineAt:Date.now()+60000}});
  const args={runId,waitFor:'completion',waitMs:0};
  const call=(name,params,meta={})=>rpc('tools/call',{name,arguments:params,_meta:{'dolina/sourceConversation':'owner',...meta}});
  const status=(meta,params=args)=>call('run_status',params,meta);
  const expectTextOnly=result=>assert.deepEqual(result.content.map(c=>c.type),['text']);
  const first=await status();
  const {request}=JSON.parse(first.content[0].text).assistance;
  assert.deepEqual(first.content[1],{type:'image',mimeType:'image/png',data:image});
  for(const meta of [{'dolina/sourceConversation':'different'},{'dolina/managedRead':true},
    {'dolina/userGesture':true},{'dolina/userInput':{probe:true}}])expectTextOnly(await status(meta));
  expectTextOnly(await status({},{runId,assistanceRequest:request}));
  expectTextOnly(await status({},{runId,waitFor:'events'}));
  expectTextOnly(await call('run_wait_any',{runs:[{runId}],waitMs:0}));
  const resumed=await status({'dolina/resumeWait':true,'dolina/completionWaitMs':10},
    {runId,waitFor:'completion',afterSeq:0});
  assert.deepEqual(resumed.content,[{type:'text',text:'{"state":"changed"}'}]);
  assert.deepEqual((await status()).content[1],first.content[1]);
  emit('step.end',{stepId:'parent'});
  expectTextOnly(await status());
});

test('MCP cancellation and disconnect release only the caller’s waits without cancelling the work',async t=>{
  const {service,first,slow}=fixture(t);
  const connect=async()=>{
    const [client,socket]=duplexPair(),frames=[];
    t.after(()=>{client.destroy();socket.destroy();});
    let admitted=0;
    serveClient(socket,service,()=>{admitted++;return ()=>admitted--;});
    const send=frame=>client.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\n');
    const firstReply=once(client,'data');
    send({id:0,method:'initialize'});
    await firstReply;
    client.on('data',buf=>frames.push(JSON.parse(buf)));
    return {frames,get admitted(){return admitted;},
      wait(id,name,args){
        send({id,method:'tools/call',params:{name,arguments:args,
          _meta:{'dolina/sourceConversation':'owner','dolina/userInput':{probe:false},'dolina/completionWaitMs':30000}}});
      },
      cancel:requestId=>send({method:'notifications/cancelled',params:{requestId}}),
      disconnect:()=>socket.destroy()};
  };
  const a=await connect(),b=await connect();
  const count=(event,runId=first)=>service.changes.listenerCount(event+runId);
  const single={runId:first,waitFor:'completion',afterSeq:0};
  a.wait(1,'run_status',single);
  b.wait(1,'run_status',single);
  a.wait('many','run_wait_any',{runs:[{runId:first},{runId:slow}]});
  a.wait(3,'run_status',{runId:slow,waitFor:'events',afterSeq:Number.MAX_SAFE_INTEGER,waitMs:30000});
  await t.waitFor(()=>assert.deepEqual([count('complete:'),count('',slow)],[3,1]));
  a.cancel(1);
  a.cancel('many');
  await t.waitFor(()=>assert.deepEqual([a.admitted,count('complete:')],[1,1]));
  assert.equal(b.admitted,1);
  for(const key of ['complete:','project:','input:']){
    assert.equal(count(key),1);
    assert.equal(count(key,slow),0);
  }
  a.disconnect();
  await t.waitFor(()=>assert.deepEqual([a.admitted,count('',slow)],[0,0]));
  assert.equal(b.admitted,1);
  b.disconnect();
  await t.waitFor(()=>assert.equal(b.admitted,0));
  for(const key of ['complete:','project:','input:'])assert.equal(count(key),0);
  assert.deepEqual([...a.frames,...b.frames],[]);
  assert.equal(service.row(first).state,'running');
  assert.equal(service.row(slow).state,'running');
});

test('resume is an owner-bound fact snapshot after losing the caller, never a resubmission',async t=>{
  const {service,first,slow,rpc,project,data}=fixture(t);
  await rpc('initialize',{});
  const list=(args={},source='owner')=>rpc('tools/call',{name:'run_list',arguments:{resume:true,...args},
    _meta:{'dolina/sourceConversation':source}}).then(r=>JSON.parse(r.content[0].text));
  const run=(await list()).runs.find(row=>row.runId===first);
  assert.equal(run.state,'running');
  assert.equal(run.inProgress,true);
  assert.equal(run.notRun,undefined);
  assert.equal(run.nextForResult.name,'run_status');
  assert.deepEqual((await list({},'other')).runs,[]);
  const item={caseId:'account',attempt:0,project:'api'};
  service.append(first,{kind:'run.begin',total:2,plannedByProject:{api:2}});
  service.append(first,{kind:'case.begin',...item,title:'do not echo the original title'});
  service.append(first,{kind:'data.restore',...item,label:'private-object',value:'pending'});
  service.append(first,{kind:'case.end',...item,result:'failed',outcome:'unexpected',error:'sensitive detail'});
  for(const runId of [first,slow]){
    service.cancel(runId);
    await service.status({runId,waitFor:'completion'});
  }
  const before=service.db.prepare('SELECT count(*) n FROM events').get().n;
  const result=await list();
  const record=result.runs.find(r=>r.runId===first);
  assert.equal(record.nextForResult.name,'run_report');
  assert.equal(record.state,'cancelled');
  assert.equal(record.summary.failed,1);
  assert.equal(record.notRun,1);
  assert.equal(record.recovery.unresolved,1);
  assert.equal(record.fullRegression,false);
  assert.doesNotMatch(JSON.stringify(result),/sensitive detail|private-object|original title/);
  assert.deepEqual(await list(),result);
  assert.equal(service.db.prepare('SELECT count(*) n FROM events').get().n,before);
  assert.equal(service.list().length,2);
  const reopened=new Runs(project,data);
  try{
    assert.deepEqual(JSON.parse(JSON.stringify(reopened.resumeRuns({},'owner'))),result);
    assert.throws(()=>reopened.resumeRuns({},''),/RUN_NOT_FOUND/);
    reopened.team={scope:'another-team'};
    assert.deepEqual(reopened.resumeRuns({},'owner').runs,[]);
  }finally{clearTimeout(reopened.queueTimer);reopened.db.close();}
});

test('resume pages past eight results without crossing conversations or claiming archived success',async t=>{
  const {service,first,slow}=fixture(t);
  const recent=[];
  for(let i=0;i<9;i++){
    const runId='closed-'+i;
    service.db.prepare("INSERT INTO runs SELECT ?,?,params,'passed',owner,started,started FROM runs WHERE id=?")
      .run(runId,runId,first);
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(runId,i===4?'peer':'owner');
    if(i!==4)recent.unshift(runId);
  }
  service.db.prepare("INSERT INTO runtime_options(name,value) VALUES('archived:closed-8','1')").run();
  const page=service.resumeRuns({},'owner');
  assert.deepEqual(page.runs.map(r=>r.runId),recent);
  assert.equal(page.runs[0].historyUnavailable,true);
  assert.equal(page.runs[0].fullRegression,undefined);
  assert.throws(()=>service.resumeRuns(page.nextForResult.arguments,'peer'),/RUN_NOT_FOUND/);
  const next=service.resumeRuns(page.nextForResult.arguments,'owner');
  assert.deepEqual(next.runs.map(r=>r.runId),[slow,first]);
  assert.equal(next.nextForResult,undefined);
});

test('resume distinguishes unfinished, unstarted and released platforms after a caller disappears',async t=>{
  const {service,first,project,data,rpc}=fixture(t);
  await rpc('initialize',{});
  const resume=async()=>JSON.parse((await rpc('tools/call',{name:'run_list',arguments:{resume:true},
    _meta:{'dolina/sourceConversation':'owner'}})).content[0].text).runs.find(r=>r.runId===first);
  service.db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify({
    projects:['api','ios','android'],environment:'fixture',writeBinding:'private-binding'
  }),first);
  service.append(first,{kind:'run.begin',total:4,plannedByProject:{api:1,ios:3},codePinned:true});
  const api={project:'api',caseId:'private-id',attempt:0};
  service.append(first,{kind:'case.begin',...api});
  service.append(first,{kind:'case.end',...api,outcome:'unexpected',result:'failed'});
  service.append(first,{kind:'project.result',project:'api',state:'failed',released:true});
  const ios={project:'ios',caseId:'private-target',attempt:0};
  service.append(first,{kind:'case.begin',...ios});
  service.append(first,{kind:'step.begin',...ios,stepId:'work',title:'private-title'});
  service.append(first,{kind:'step.end',...ios,stepId:'work',evidence:[
    {kind:'observe',data:{kind:'apiMutation',label:'private-name',value:'unconfirmed'}}]});
  const active=await resume();
  assert.equal(active.codePinned,true);
  assert.equal(active.byProject.api.releasedResult,'failed');
  assert.equal(active.byProject.api.failed,1);
  assert.equal(active.byProject.ios.withoutEnd,1);
  assert.equal(active.byProject.ios.notStarted,undefined);
  assert.equal(active.byProject.android.planned,undefined);
  assert.equal(active.reviewWrite,true);
  assert.equal(active.recovery.unresolved,0);
  service.cancel(first);
  await service.status({runId:first,waitFor:'completion'});
  const final=await resume();
  assert.equal(final.state,'cancelled');
  assert.equal(final.reviewWrite,true);
  assert.equal(final.byProject.ios.withoutEnd,1);
  assert.equal(final.byProject.ios.notStarted,2);
  assert.equal(final.byProject.android.notStarted,undefined);
  assert.equal(final.fullRegression,false);
  assert.doesNotMatch(JSON.stringify(final),/private-/);
  const reopened=new Runs(project,data);
  try {
    const before=reopened.db.prepare('SELECT total_changes() AS n').get().n;
    for(let i=0;i<2;i++){
      const resumed=reopened.resumeRuns({},'owner').runs.find(r=>r.runId===first);
      assert.deepEqual(JSON.parse(JSON.stringify(resumed)),final);
    }
    assert.equal(reopened.db.prepare('SELECT total_changes() AS n').get().n,before);
    assert.deepEqual(reopened.resumeRuns({},'other').runs,[]);
  } finally {reopened.db.close();}
});

test('resume reports completed work and flags missing write receipts without inferring success',async t=>{
  const {service,first,project,data}=fixture(t);
  const add=(id,state,params,events)=>{
    service.db.prepare('INSERT INTO runs SELECT ?,?,?,?,owner,started,started FROM runs WHERE id=?')
      .run(id,id,JSON.stringify({projects:['api'],environment:'fixture',...params}),state,first);
    service.db.prepare('INSERT INTO run_origins VALUES(?,?)').run(id,'owner');
    for(const event of events)service.append(id,event);
  };
  const item={caseId:'original',project:'api',attempt:0};
  const started=[{kind:'run.begin',total:1,plannedByProject:{api:1}},{kind:'case.begin',...item}];
  const finished={kind:'case.end',...item,result:'passed',outcome:'expected'};
  add('no-reply','passed',{requiredChecks:['read']},[...started,
    {kind:'check',...item,data:{label:'read',expected:true,actual:true}},finished]);
  add('lost','interrupted',{apiBinding:'private-account'},started);
  add('unknown','failed',{},[...started,
    {kind:'observe',...item,data:{kind:'apiMutation',value:'unconfirmed',label:'private-label'}},
    {...finished,result:'failed',outcome:'unexpected'}]);
  const peer=new Runs(project,data);
  try{
    const [unknown,lost,done]=peer.resumeRuns({},'owner').runs;
    assert.equal(done.byProject.api.passed,1);
    assert.equal(done.byProject.api.withoutEnd,0);
    assert.equal(done.fullRegression,true);
    assert.equal(done.nextForResult.name,'run_report');
    assert.equal(done.reviewWrite,undefined);
    assert.equal(lost.byProject.api.withoutEnd,1);
    assert.equal(lost.byProject.api.notStarted,0);
    assert.equal(lost.reviewWrite,true);
    assert.equal(unknown.reviewWrite,true);
    assert.doesNotMatch(JSON.stringify([lost,unknown]),/private-/);
  }finally{peer.db.close();}
});

test('resume observes a real worker restoring data and a missed final reply without another write',{timeout:30000},async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-resume-')));
  const project=join(root,'suite'),data=join(root,'data');
  const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
  mkdirSync(project);
  cpSync(join(plugin,'templates/project/kit'),join(project,'kit'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'api'}],timeout:15000}");
  writeFileSync(join(project,'recover.spec.ts'),`
    import {test} from './kit/index';
    import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
    import {setTimeout} from 'node:timers/promises';
    test('lost reply',async({lab})=>{
      let value=0;
      await lab.withRestore({
        label:'private-target',capture:async()=>value,verify:async n=>n===value,
        restore:async n=>{
          appendFileSync('writes','restore ');
          value=n;
          writeFileSync('restoring','');
          while(!existsSync('release'))await setTimeout(25);
        }
      },async()=>{
        appendFileSync('writes','apply ');
        value=1;
        await lab.check({label:'result',expected:1,actual:value});
      });
    });
  `);
  const service=new Runs(project,data);
  const writes=()=>readFileSync(join(project,'writes'),'utf8');
  const release=()=>writeFileSync(join(project,'release'),'');
  t.after(async()=>{
    release();
    for(const runId of service.active.keys()){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:4000});
    }
    service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const {runId}=service.start({requestId:'once',projects:['api'],environment:'fixture',requiredChecks:['result']},undefined,'owner');
  const until=Date.now()+15000;
  while(!existsSync(join(project,'restoring'))&&Date.now()<until&&service.active.has(runId))await delay(25);
  assert.equal(existsSync(join(project,'restoring')),true,JSON.stringify(service.report(runId).errors));
  const snapshot=()=>service.resumeRuns({},'owner').runs[0];
  let pending=snapshot();
  while(!pending.reviewWrite&&Date.now()<until){await delay(25);pending=snapshot();}
  assert.equal(pending.inProgress,true);
  assert.equal(pending.byProject.api.withoutEnd,1);
  assert.equal(pending.reviewWrite,true);
  assert.equal(pending.recovery.unresolved,1);
  assert.equal(writes(),'apply restore ');
  const finished=once(service.changes,'complete:'+runId);
  release();
  await finished;
  const reopened=new Runs(project,data);
  try{
    const [done]=reopened.resumeRuns({},'owner').runs;
    assert.equal(done.runId,runId);
    assert.equal(done.byProject.api.passed,1);
    assert.equal(done.byProject.api.withoutEnd,0);
    assert.equal(done.reviewWrite,undefined);
    assert.equal(done.fullRegression,true);
    assert.deepEqual(done.recovery,{verifiedEvents:1,unresolved:0});
    assert.doesNotMatch(JSON.stringify([done,pending]),/private-target/);
    assert.equal(writes(),'apply restore ');
    assert.equal(reopened.list().length,1);
  }finally{reopened.db.close();}
});

test('only active conversation work produces a host signal',()=>{
  const meta={'dolina/sourceConversation':'owner'};
  const projects=['android','ios'];
  const running={state:'running',purpose:'regression'};
  assert.equal(workSignal('project_inspect',{lessons:{query:'orders'}},{preflight:{selections:[{projects}]}},meta),'independent');
  assert.equal(workSignal('run_start',{projects},running,meta),'independent');
  assert.equal(workSignal('run_start',{projects:['android']},running,meta),'running');
  for(const m of [{},{...meta,'dolina/userGesture':true},{...meta,'dolina/managedRead':true},{...meta,'dolina/userInput':{probe:true}}])
    assert.equal(workSignal('run_start',{projects},running,m),undefined);
  assert.equal(workSignal('run_start',{projects},{...running,deduplicated:true},meta),undefined);
  for(const u of [{state:'running'},{caseFailures:[{}],assistance:{}},{changes:[{result:'failed'}],userWait:true}])
    assert.equal(workSignal('run_status',{},u,meta),undefined);
});

test('an over-long wait is handed to the host follow-up instead of failing the call',async t=>{
  const {first,rpc}=fixture(t);
  await rpc('initialize',{});
  const meta={'dolina/sourceConversation':'owner','dolina/completionWaitMs':5};
  const status=await rpc('tools/call',{name:'run_status',arguments:{runId:first,waitFor:'completion',afterSeq:0,waitMs:180000},_meta:meta});
  assert.equal(status._meta['dolina/pending'],true);
  const any=await rpc('tools/call',{name:'run_wait_any',arguments:{runs:[{runId:first,afterSeq:0}],waitMs:120000},_meta:meta});
  assert.equal(any._meta['dolina/pending'],true);
  const bad=await rpc('tools/call',{name:'run_status',arguments:{runId:first,waitFor:'completion',afterSeq:-1},_meta:meta},true);
  assert.match(bad.content[0].text,/waitMs 为 0 到 30000/);
});
