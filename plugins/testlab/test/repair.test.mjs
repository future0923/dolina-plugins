import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync,mkdirSync,cpSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=process.env.TESTLAB_STAGED_PLUGIN||realpathSync('packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {Runs}=await load('runs');
const {serveClient}=await load('protocol');
const {lookup,indexSuite,locatorEdit}=await load('code-index');
const {readSuiteLease}=await load('resource-lock');
const {projectLessons,saveLesson}=await load('project-lessons');
const {caseRepair}=await load('case-repair');
const helper='helpers/item.ts#findItem';
const before="// local edit\nexport function findItem(page){return page.getByTestId('expired');}\n";

async function fixture(t,initial=before,weak=false,live,measure=false,purpose='debug'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-repair-')));
  const tests=join(root,'suite'),file=join(tests,'helpers','item.ts');
  mkdirSync(join(tests,'helpers'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  cpSync(join(plugin,'templates/project/kit'),join(tests,'kit'),{recursive:true});
  writeFileSync(join(tests,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  writeFileSync(join(tests,'testlab.environments.json'),'{"fixture":{"baseURL":"http://127.0.0.1/"}}');
  writeFileSync(file,initial);
  const gate=join(root,'hold');
  if(live)writeFileSync(gate,'hold');
  // Only attach synthetic metadata. No actual network requests.
  const write="await lab.http({method:'POST',startedAt:performance.now(),response:{url:()=>'https://example.test/items',headers:()=>({}),status:()=>200}});";
  for(const name of ['first','second','unused']){
    const late=live&&name==='second';
    writeFileSync(join(tests,name+'.spec.ts'),[
      "import {test} from './kit/index';"+(measure?"import {existsSync} from 'node:fs';":""),
      late?"import * as all from './helpers/item'; import {existsSync} from 'node:fs';":"import {findItem} from './helpers/item';",
      (live==='generated'&&name==='unused'?"for(const row of [1,2])test('row '+row,async({lab})=>{":"test('"+name+"',async({lab})=>{"),
      ...(late?["  while(existsSync('../hold'))await new Promise(resolve=>setTimeout(resolve,20));",
        "  const findItem=all[['find','Item'].join('')];",
        ...(live==='product'?["  await lab.check({label:'late rule',actual:false,expected:true});"]:[])]:[]),
      ...(live==='mutation'&&late?[write]:[]),
      measure?"  lab.baseline({build:'a'.repeat(64),data:(existsSync('../hold')?'b':'c').repeat(64),dependencies:'d'.repeat(64)});":"",
      "  const items={correct:{name:'save',owner:7,value:42},other:{name:'save',owner:8,value:42},broken:{name:'save',owner:7,value:41}};",
      "  const page={getByTestId(id){if(!items[id])throw Error('LOCATOR_MISSING');return items[id]}};",
      "  const enabled="+(late&&live==='skip'?"existsSync('../suite')":
        live==='generated'&&name==='unused'?"row===1":name!=='unused')+";",
      "  const item=enabled?findItem(page):items.correct;",
      ...(live==='copy-write'&&name==='first'?[write]:[]),
      (weak&&name==='second'?'  if(!enabled)':'')+"  await lab.check({label:'owner',expected:7,actual:item.owner});",
      "  await lab.check({label:'value',expected:42,actual:item.value});",
      "});"
    ].join('\n'));
  }
  assert.equal(existsSync(join(tests,'.git')),false);
  const service=new Runs(tests,join(root,'store'));
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  const release=()=>rmSync(gate,{force:true});
  t.after(async()=>{
    release();
    for(const runId of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:15000});
    }
    client.destroy();socket.destroy();service.db.close();rmSync(root,{recursive:true,force:true});
  });
  const rpc=async(method,params)=>{
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
    const {result,error}=JSON.parse((await response)[0]);
    if(error||result.isError)throw Error(error?.message??result.content[0].text);
    return result;
  };
  await rpc('initialize');
  const call=async(args,source='owner')=>JSON.parse((await rpc('tools/call',{name:'case_repair',
    arguments:args,_meta:{'dolina/sourceConversation':source}})).content[0].text);
  const wait=async({runId})=>{
    await service.status({runId,waitFor:'completion',waitMs:25000});
    return service.report(runId);
  };
  const run=service.start({requestId:randomUUID(),projects:['api'],environment:'fixture',purpose,assistance:!!live,
    requiredChecks:['owner','value']},undefined,'owner');
  let notice;
  if(live){
    assert.equal(run.nextForResult.arguments.afterSeq,0);
    const response=await rpc('tools/call',{...run.nextForResult,_meta:{'dolina/sourceConversation':'owner','dolina/completionWaitMs':12000}});
    assert.deepEqual(response._meta,{'dolina/work':'failure'});
    notice=JSON.parse(response.content[0].text);
    assert.equal(notice.state,'running');
    const foreign=await service.interactiveStatus({...run.nextForResult.arguments,waitMs:0},'other');
    assert.equal(foreign.value.caseFailures,undefined);
    assert.equal((await service.interactiveStatus({...notice.nextForResult.arguments,waitMs:0},'owner')).value.caseFailures,undefined);
  }
  const original=live?service.report(run.runId):await wait(run);
  assert.equal(original.run.state,live?'running':'failed',JSON.stringify(original.errors));
  if(!live)assert.equal(original.cases.length,3);
  if(initial===before)assert.match(JSON.stringify(original.cases),/LOCATOR_MISSING/);
  const caseId=original.cases.find(c=>c.title==='first').caseId;
  if(live)assert.deepEqual(notice.caseFailures,[{caseId,project:'api'}]);
  const args={action:'prepare',runId:run.runId,caseId,helper,from:'expired',to:'correct',identity:'owner',effect:'value'};
  const diagnose=()=>service.saveDiagnosis({runId:run.runId,caseId,category:'test',verified:['定位值已失效，按对象归属与保存结果复核']},'owner');
  return {service,call,wait,original,tests,file,args,diagnose,release};
}

for(const purpose of ['debug','regression'])
test('repair queues one isolated attempt during a full read-only '+purpose,async t=>{
  const {service,call,wait,file,args,diagnose,release}=await fixture(t,before,false,'live',false,purpose);
  diagnose();
  const draft=await call(args);
  assert.equal(draft.sourceState,'running');
  assert.equal((await call(args)).id,draft.id,'repeated preparation must reuse the candidate');
  assert.equal(draft.callers.length,1);
  const {id}=draft;
  const run=await call({action:'verify',id});
  assert.equal(run.state,'queued');
  assert.equal((await call(args)).id,draft.id,'reconnecting must not arrange another run');
  assert.equal(run.nextForResult.arguments.runId,args.runId);
  assert.equal((await call({action:'verify',id})).runId,run.runId);
  assert.equal((await call({action:'status',id})).state,'waiting_for_release');
  assert.equal(service.report(run.runId).cases.length,0);
  assert.equal(readFileSync(file,'utf8'),before);
  release();
  const original=await wait(args);
  assert.equal(original.run.state,'failed');
  assert.equal(original.run.purpose,purpose);
  const dynamic=original.cases.find(c=>c.title==='second');
  assert.equal(dynamic.result,'failed');
  const report=await wait(run);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.run.purpose,'debug');
  assert.equal(report.acceptance.fullRegression,false);
  assert.equal(service.report(args.runId).run.state,'failed');
  const status=await call({action:'status',id});
  assert.equal(status.state,'verified',JSON.stringify(status));
  assert.equal(status.callers.length,2);
  assert.equal(status.originalResults.length,3);
  assert.ok(status.verification.actual.includes(dynamic.caseId));
  assert.deepEqual(status.verification.dynamic.map(e=>e.caseId),[dynamic.caseId]);
  assert.deepEqual(status.verification.followUp.map(e=>e.file),['unused.spec.ts']);
  assert.equal(service.list().length,2);
  assert.equal((await call({action:'apply',id})).state,'applied');
});

for(const mode of ['mutation','diagnosis-conflict','source-drift'])
test('formal queued repair stops on late '+mode,async t=>{
  const {service,call,wait,file,args,diagnose,release}=await fixture(t,before,false,mode,false,'regression');
  diagnose();
  const {id}=await call(args);
  const queued=await call({action:'verify',id});
  assert.equal(queued.state,'queued');
  if(mode==='diagnosis-conflict')service.saveDiagnosis({runId:args.runId,caseId:args.caseId,
    category:'product',verified:['Observed business failure']},'owner');
  if(mode==='source-drift')writeFileSync(file,before+'// other editor');
  release();
  const original=await wait(args);
  assert.equal(original.run.state,'failed');
  const copy=await wait(queued);
  assert.equal(copy.cases.length,0,'no test body is replayed');
  assert.equal(copy.run.state,'error');
  const expected=mode==='mutation'?/REPAIR_WRITE/:mode==='diagnosis-conflict'?/REPAIR_ASSERTION/:/REPAIR_CHANGED/;
  assert.match(JSON.stringify(copy.errors),expected);
  await assert.rejects(call({action:'apply',id}),/REPAIR_/);
  assert.equal(readFileSync(file,'utf8'),before+(mode==='source-drift'?'// other editor':''));
});

test('formal copy with unexpected mutation evidence cannot be published even when checks pass',async t=>{
  const {service,call,wait,file,args,diagnose,release}=await fixture(t,before,false,'copy-write',false,'regression');
  diagnose();
  const {id}=await call(args);
  const queued=await call({action:'verify',id});
  release();
  await wait(args);
  const copy=await wait(queued);
  assert.equal(copy.run.state,'passed',JSON.stringify(copy.errors));
  const status=await call({action:'status',id});
  assert.equal(status.state,'unverified');
  assert.equal(status.verification.writeObserved,true);
  await assert.rejects(call({action:'apply',id}),/REPAIR_UNVERIFIED/);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal(service.list().length,2);
});

test('formal copies stay ineligible without assistance or with partial and repeated selections',async t=>{
  const {service}=await fixture(t);
  for(const extra of [{assistance:false},{select:{grep:'first'}},{retries:1},{repeat:2}]){
    const request={requestId:randomUUID(),projects:['api'],environment:'fixture',purpose:'regression',
      assistance:true,requiredChecks:['owner','value'],...extra};
    const run=service.start(request,undefined,'owner');
    assert.equal(run.nextForResult.arguments.afterSeq,undefined);
    assert.equal(service.active.get(run.runId).watchFailures,false);
    service.cancel(run.runId);
    await service.status({runId:run.runId,waitFor:'completion',waitMs:10000});
  }
});

for(const mode of ['skip','generated'])test('repair distinguishes dynamic callers and shared declaration lines · '+mode,async t=>{
  const {call,wait,args,diagnose,release}=await fixture(t,before,false,mode);
  diagnose();
  const {id}=await call(args);
  const run=await call({action:'verify',id});
  release();
  const original=await wait(args);
  const report=await wait(run);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  const status=await call({action:'status',id});
  const {followUp,missingCallers}=status.verification;
  if(mode==='skip'){
    const second=original.cases.find(c=>c.title==='second');
    assert.deepEqual(missingCallers,[second.caseId]);
    assert.ok(followUp.some(c=>c.caseId===second.caseId));
    assert.equal(status.state,'unverified');
    await assert.rejects(call({action:'apply',id}),/REPAIR_UNVERIFIED/);
  }else{
    const [hit,miss]=report.cases.filter(c=>c.title.startsWith('row '));
    assert.equal(hit.line,miss.line);
    assert.deepEqual(followUp.map(c=>c.caseId),[miss.caseId]);
    assert.ok(status.verification.actual.includes(hit.caseId));
  }
});

for(const mode of ['cancel','withdraw','product','diagnosis'])test('repair queued attempt respects '+mode,async t=>{
  const {service,call,wait,file,args,diagnose,release}=await fixture(t,before,false,mode);
  const diagnosis=diagnose();
  const {id}=await call(args);
  const run=await call({action:'verify',id});
  assert.equal(run.state,'queued');
  if(mode==='cancel')service.cancel(args.runId);
  if(mode==='withdraw'){
    assert.equal((await call({action:'cancel',id})).state,'cancelled');
    assert.equal(service.row(args.runId).state,'running');
  }
  if(mode==='diagnosis')service.deleteDiagnosis(diagnosis,true);
  release();
  const original=await wait(args);
  const attempt=await wait(run);
  assert.equal(original.run.state,mode==='cancel'?'cancelled':'failed');
  assert.equal(attempt.cases.length,0);
  if(mode==='product')assert.match(JSON.stringify(attempt.errors),/REPAIR_ASSERTION/);
  if(mode==='diagnosis')assert.match(JSON.stringify(attempt.errors),/REPAIR_DIAGNOSIS/);
  if(mode!=='withdraw')assert.equal((await call({action:'status',id})).state,'invalidated');
  assert.ok(['cancelled','error'].includes(attempt.run.state));
  await assert.rejects(call({action:'apply',id}),/REPAIR_/);
  assert.equal(readFileSync(file,'utf8'),before);
});

test('repair preserves the failed attempt and only credits actual callers in a fresh debug run',async t=>{
  const {service,call,wait,original,file,args,diagnose}=await fixture(t,before,false,undefined,true);
  diagnose();
  const draft=await call(args);
  assert.equal(draft.state,'prepared');
  assert.equal(draft.callers.length,2);
  assert.equal(draft.affected.length,3);
  const {id}=draft;
  assert.equal(draft.diff.before,"'expired'");
  await assert.rejects(call({action:'apply',id}),/REPAIR_UNVERIFIED/);
  await assert.rejects(call({action:'verify',id},'someone-else'),/REPAIR_SCOPE/);
  const run=await call({action:'verify',id});
  assert.equal((await call({action:'verify',id})).runId,run.runId);
  const report=await wait(run);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.run.repair.originalRunId,args.runId);
  assert.equal(report.acceptance.fullRegression,false);
  const status=await call({action:'status',id});
  assert.equal(status.state,'verified',JSON.stringify(status));
  assert.equal(status.verification.actual.length,2);
  assert.deepEqual(status.verification.uncovered,[{file:'unused.spec.ts',line:3}]);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.ok(!existsSync(join(service.dir,run.runId,'candidate')));
  assert.deepEqual(service.report(args.runId).cases,original.cases);
  assert.ok(!JSON.stringify(lookup(service,{helper})).includes(run.runId));
  assert.equal(projectLessons(service).recent[0].runId,args.runId);
  assert.throws(()=>saveLesson(service,{runId:run.runId,failedRunId:args.runId}),/REPAIR_SCOPE/);
  const active=readSuiteLease(service,service.tests);
  try{await assert.rejects(call({action:'apply',id}),/REUSE_BUSY/);}
  finally{active.close();}
  assert.equal((await call({action:'apply',id})).state,'applied');
  assert.equal(readFileSync(file,'utf8'),before.replace("'expired'",'"correct"'));
  assert.equal(lookup(service,{helper}).matches[0].evidence[0].state,'changed');
  const formal=async(source='owner')=>wait(service.start({requestId:randomUUID(),projects:['api'],
    environment:'fixture',purpose:'regression',requiredChecks:['owner','value']},undefined,source));
  assert.equal(original.run.inputDigest,draft.before);
  assert.equal(report.run.inputDigest,draft.after);
  assert.deepEqual(status.verification.unboundCases,[]);
  await assert.rejects(call({action:'link',id,runId:run.runId}),/REPAIR_SCOPE/);
  const foreign=await formal('other');
  await assert.rejects(call({action:'link',id,runId:foreign.run.runId}),/REPAIR_SCOPE/);
  const kit=join(service.tests,'kit','index.ts'),kitCode=readFileSync(kit,'utf8');
  writeFileSync(kit,kitCode+'\n// local kit changed');
  const different=await formal();
  assert.equal(different.acceptance.fullRegression,true);
  assert.notEqual(different.cases[0].attempts[0].code.kit,report.cases[0].attempts[0].code.kit);
  await assert.rejects(call({action:'link',id,runId:different.run.runId}),/REPAIR_UNVERIFIED/);
  writeFileSync(kit,kitCode);
  const gate=join(service.tests,'..','hold');
  writeFileSync(gate,'changed data');
  const drifted=await formal();
  assert.equal(drifted.acceptance.fullRegression,true);
  assert.equal(drifted.run.inputDigest,draft.after);
  await assert.rejects(call({action:'link',id,runId:drifted.run.runId}),/REPAIR_UNVERIFIED/);
  rmSync(gate);
  const regression=await formal();
  const linked=await call({action:'link',id,runId:regression.run.runId});
  assert.equal(linked.regressionRunId,regression.run.runId);
  assert.equal(linked.runId,run.runId);
  assert.equal(linked.originalRunId,args.runId);
  assert.equal((await call({action:'status',id})).regressionRunId,regression.run.runId);
  assert.equal(service.report(args.runId).run.state,'failed');
  assert.equal(service.report(run.runId).acceptance.fullRegression,false);
  const applied=readFileSync(file,'utf8');
  writeFileSync(file,applied+'// preserve');
  await assert.rejects(call({action:'rollback',id}),/REPAIR_CHANGED/);
  assert.equal(readFileSync(file,'utf8'),applied+'// preserve');
  writeFileSync(file,applied);
  assert.equal((await call({action:'rollback',id})).state,'rolled_back');
  assert.equal(readFileSync(file,'utf8'),before);
});

test('repair rejects a namesake and a genuine product defect with the original expectations',async t=>{
  const {call,wait,file,args,diagnose,service}=await fixture(t);
  diagnose();
  for(const [to,label,actual] of [['other','owner',8],['broken','value',41]]){
    const {id}=await call({...args,to});
    const report=await wait(await call({action:'verify',id}));
    assert.throws(()=>service.retry({runId:report.run.runId,requestId:randomUUID()},'owner'),/REPAIR_SCOPE/);
    assert.equal(report.run.state,'failed',JSON.stringify(report.errors));
    const check=report.cases.find(c=>c.caseId===args.caseId).attempts[0].checks.at(-1);
    assert.equal(check.label,label);
    assert.equal(check.actual,actual);
    assert.notEqual(check.expected,actual);
    assert.equal((await call({action:'status',id})).state,'unverified');
    await assert.rejects(call({action:'apply',id}),/REPAIR_UNVERIFIED/);
    assert.equal(readFileSync(file,'utf8'),before);
  }
});

test('repair review and cancellation do not write or run anything, concurrent edits win',async t=>{
  const {call,wait,file,args,diagnose,service,tests}=await fixture(t);
  await assert.rejects(call(args),/REPAIR_DIAGNOSIS/);
  diagnose();
  await assert.rejects(call({...args,identity:'value'}),/REPAIR_CHECKS/);
  await assert.rejects(call({...args,from:'wrong'}),/REPAIR_LOCATOR/);
  const reviewed=await call(args);
  await assert.rejects(call({action:'cancel',id:reviewed.id},'outsider'),/REPAIR_SCOPE/);
  assert.equal((await call({action:'cancel',id:reviewed.id})).state,'cancelled');
  await assert.rejects(call({action:'verify',id:reviewed.id}),/REPAIR_SCOPE/);
  assert.equal(service.list().length,1);
  assert.equal(readFileSync(file,'utf8'),before);
  const {id}=await call(args);
  await wait(await call({action:'verify',id}));
  const dep=join(tests,'second.spec.ts'),saved=readFileSync(dep,'utf8');
  writeFileSync(dep,saved+'\n// edited');
  await assert.rejects(call({action:'apply',id}),/REPAIR_CHANGED/);
  assert.equal(readFileSync(file,'utf8'),before);
  writeFileSync(dep,saved);
  writeFileSync(file,before+'// concurrent');
  await assert.rejects(call({action:'apply',id}),/REPAIR_CHANGED/);
  await assert.rejects(call(args),/REPAIR_CHANGED/);
  assert.equal(readFileSync(file,'utf8'),before+'// concurrent');
  assert.equal((await call({action:'status',id})).diff.after,'"correct"');
});

test('repair binds a specific current test finding without replaying a superseded diagnosis',async t=>{
  const {call,diagnose,args,service}=await fixture(t);
  const first=diagnose();
  const add=(category,extra)=>service.saveDiagnosis({runId:args.runId,caseId:args.caseId,
    category,issueKey:'candidate',verified:['候选状态判断失效'],...extra},'owner');
  const other=add('test');
  const data=add('data',{missing:['服务响应']});
  await assert.rejects(call(args),/diagnosisId/);
  await assert.rejects(call({...args,diagnosisId:data.id}),/REPAIR_DIAGNOSIS/);
  const draft=await call({...args,diagnosisId:first.id});
  await assert.rejects(call({...args,diagnosisId:other.id}),/已有候选/);
  const second=await call({...args,to:'other',diagnosisId:other.id});
  assert.equal(second.diagnosis,other.id);
  add('test',{missing:['定位依据']});
  await assert.rejects(call({action:'verify',id:second.id}),/REPAIR_DIAGNOSIS/);
  assert.equal((await call({action:'status',id:draft.id})).state,'prepared');
  assert.equal(service.list().length,1);
});

test('repair cannot override failed business assertions with a new test diagnosis',async t=>{
  const initial=before.replace('expired','broken');
  const {call,diagnose,args,file}=await fixture(t,initial);
  diagnose();
  await assert.rejects(call({...args,from:'broken'}),/REPAIR_ASSERTION/);
  assert.equal(readFileSync(file,'utf8'),initial);
});

test('repair requires both checks for each caller even when the project meets its aggregate contract',async t=>{
  const {call,diagnose,args,wait}=await fixture(t,before,true);
  diagnose();
  const {id}=await call(args);
  const report=await wait(await call({action:'verify',id}));
  assert.equal(report.acceptance.allVerified,true);
  assert.equal((await call({action:'status',id})).state,'unverified');
  assert.deepEqual((await call({action:'status',id})).verification.incompleteChecks,
    [report.cases.find(c=>c.title==='second').caseId]);
  await assert.rejects(call({action:'apply',id}),/REPAIR_UNVERIFIED/);
});

test('repair receipts survive reconnection and cannot authorize a different suite or a changed input',async t=>{
  const {call,diagnose,args,wait,tests,file,service}=await fixture(t);
  diagnose();
  const {id}=await call(args);
  const peer=new Runs(tests,join(tests,'..','store'));
  try{
    assert.equal(caseRepair(peer,{action:'status',id},'owner').state,'prepared');
    assert.throws(()=>caseRepair(peer,{action:'status',id},'other'),/REPAIR_SCOPE/);
    writeFileSync(file,before+'// editor');
    const receipt=await call({action:'verify',id});
    const report=await wait(receipt);
    assert.match(JSON.stringify(report.errors),/REPAIR_CHANGED/);
    assert.equal(report.cases.length,0);
    assert.equal(caseRepair(peer,{action:'verify',id},'owner').runId,receipt.runId);
    assert.equal(service.list().length,2);
    assert.equal(readFileSync(file,'utf8'),before+'// editor');
  }finally{peer.db.close();}
});

test('repair changes a device query literal but never an assertion, action, callback or dynamic selector',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-locator-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'helpers'));
  const edit=body=>{
    writeFileSync(join(root,'helpers','item.ts'),"export function findItem(device){return "+body+";}");
    return locatorEdit(indexSuite(root),helper,'old','new').content;
  };
  for(const method of ['state','waitFor','isVisible'])
    assert.ok(edit("device."+method+"({strategy:'id',value:'old'})").includes('value:"new"'));
  for(const body of ["device.tap({strategy:'id',value:'old'})","device.check({expected:'old'})",
    "device.state({strategy:'id',value:'old',...extra})","device.getByText('old'+suffix)",
    "()=>device.getByLabel('old')","device.getByLabel('old') || true"])
    assert.throws(()=>edit(body),/REPAIR_LOCATOR/);
});
