import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {duplexPair} from 'node:stream';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {failureReview}=await load('workflow');
const {inspectSources,indexSuite}=await load('code-index');
const {Runs}=await load('runs');
const {serveClient}=await load('protocol');
const {readSuite,suiteDigest}=await load('team-files');
const {saveLesson}=await load('project-lessons');
const helper='helpers/choose.ts#eligible';

function suite(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'testlab-author-reuse-')));
  const tests=join(root,'testlab');
  mkdirSync(join(tests,'helpers'),{recursive:true});
  const write=(file,text)=>writeFileSync(join(tests,file),text);
  write('playwright.config.ts','throw Error("do not load config")');
  write('helpers/filter.ts','export function usable(row){return row.enabled}');
  write('helpers/choose.ts',`import {usable} from './filter'
    export async function eligible(rows){ return rows.find(usable) }`);
  write('case.spec.ts',`import {eligible} from './helpers/choose'
    test('sample',async()=>await eligible(rows))`);
  const service=new Runs(tests,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  return {service,tests,write};
}

test('method previews expose return syntax and immediate action hazards without arguments or nested returns',t=>{
  const {service,write}=suite(t);
  write('helpers/actions.ts',`
    export async function send(device){
      try {await device.tap('private-value')} catch {await device.tap('private-value')}
      await device.back()
      await device.back()
      await device.submit(item).catch(()=>device.submit(item))
      const nested=()=>true
    }
    export function* iterate(){yield 1}
    export async function safe(device){
      await device.back()
      await device.page()
      await device.back()
      try {await device.tap(row)} catch {if(await unchanged())await device.tap(row)}
      try {await device.post(url)} catch {await device.post(other)}
      await device.click(row).catch(row=>device.click(row))
      await device.tap(row).catch(()=>{observe();return device.tap(row)})
      try {await device.click(row)} catch {return other.click(row)}
    }`);
  const quality={helper:'helpers/actions.ts#send'};
  const result=inspectSources(service,{reuse:{query:'send'},quality});
  const [method]=result.reuse.matches;
  assert.equal(method.output,'none');
  assert.equal(method.async,true);
  assert.deepEqual(method.reviewKinds,['blind-retry','blind-back']);
  assert.deepEqual(result.quality.items.map(i=>[i.line,i.kind,i.probe]),[
    [3,'blind-retry','lost-receipt'],[5,'blind-back','alternate-entry'],[6,'blind-retry','lost-receipt']]);
  assert.doesNotMatch(JSON.stringify(result),/private-value/);
  const safe=inspectSources(service,{reuse:{query:'iterate'},quality:{helper:'helpers/actions.ts#safe'}});
  assert.deepEqual(safe.quality.items,[]);
  assert.equal(safe.reuse.matches[0].output,'generator');
});

test('action failures preserve only the kit parse marker and never expose the raw detail',()=>{
  const review=error=>failureReview([{caseId:'fixture',project:'android',result:'failed',attempts:[{error}]}]).items[0];
  const item=review('Error: ACTION_UNCERTAIN · private [helper-parse] · agent-device 2 次 10 ms，最长 8 ms，收到 1 帧');
  assert.equal(item.kind,'ACTION_UNCERTAIN');
  assert.equal(item.evidence.reason,'helper-parse');
  assert.equal(item.evidence.frames,1);
  assert.match(item.next,/只读.*不重放/);
  assert.doesNotMatch(JSON.stringify(item),/private/);
  assert.equal(review('ACTION_BLOCKED · private [helper-parse]').evidence.reason,undefined);
  assert.equal(review('ACTION_UNCERTAIN · private [not-helper-parse]').evidence.reason,undefined);
});

// Isolated, in-memory transport. Every request is draft-only. Changing the
// conversation exercises the same MCP endpoint used by every provider.
async function session(t,service,source){
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  t.after(()=>{client.destroy();socket.destroy();});
  let id=0;
  async function rpc(method,params){
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const {result,error}=JSON.parse((await reply)[0]);
    if(error||result.isError)throw Error(error?.message??result.content[0].text);
    return result;
  }
  await rpc('initialize',{protocolVersion:'2025-03-26'});
  return async args=>{
    const result=await rpc('tools/call',{name:'project_inspect',arguments:{...args,draft:true},
      _meta:{'dolina/sourceConversation':source}});
    const {preflight}=JSON.parse(result.content[0].text);
    assert.equal(preflight.scope,'draft');
    return preflight;
  };
}

test('new draft sees linked practices only within scope, another failed caller challenges use until its own regression',async t=>{
  const {service,tests,write}=suite(t);
  const row=indexSuite(tests).rows.find(r=>r.id===helper);
  const inputRoot=createHash('sha256').update(tests).digest('hex');
  const inputDigest=suiteDigest(readSuite(tests,{complete:true}));
  let n=0;
  function record(caseId,state,{environment='fixture',label='identity',purpose='regression',hit=true}={}){
    const id='run'+ ++n,at=new Date().toISOString(),project='api';
    const params={projects:[project],environment,purpose,requiredChecks:[label],grep:caseId};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,JSON.stringify(params),state,process.pid,at,at);
    const events=[{kind:'run.begin',total:1,inputRoot,inputDigest},{kind:'case.begin',caseId,project},
      {kind:'check',caseId,data:{label,expected:'right',actual:state==='passed'?'right':'wrong'}},
      {kind:'case.end',caseId,project,code:{state:'matched'},result:state,outcome:state==='passed'?'expected':'unexpected',
        helpers:hit?[[row.key,row.signature]]:[],proven:state==='passed'}];
    for(const [i,e] of events.entries())service.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(id,i+1,at,JSON.stringify(e));
    return id;
  }
  const runId=record('A','passed');
  saveLesson(service,{runId,caseId:'A',issueKey:'inactive',helper,problem:'失效条目',solution:'按可用状态选择',avoidWhen:'指定对象'});
  const read=await session(t,service,'new-task');
  const get=()=>read({lessons:{query:'eligible',environment:'fixture'}});
  const preview=await get();
  const [match]=preview.reuse.matches;
  assert.equal(match.helper,helper);
  assert.equal(match.output,'expression');
  assert.deepEqual(match.calls,['helpers/filter.ts#usable']);
  assert.deepEqual(match.lessonIndexes,[0]);
  assert.equal(preview.lessons[0].viaHelper,true);
  assert.equal(preview.lessons[0].avoidWhen,'指定对象');
  assert.equal((await read({})).reuse,undefined);
  assert.deepEqual((await read({lessons:{query:'eligible',environment:'other'}})).lessons,[]);
  record('other','failed',{environment:'other'});
  record('unrelated','failed',{hit:false});
  assert.deepEqual((await get()).reuse.matches[0].lessonIndexes,[0]);
  const failed=record('different-caller','failed');
  const inspect=await session(t,service,'another-task');
  const literal=async()=> (await inspect({lessons:{query:'失效条目',caseId:'A'}})).lessons[0];
  const pending=await literal();
  assert.equal(pending.reason,'helper_recheck');
  assert.doesNotMatch(JSON.stringify(pending),new RegExp('different-caller|'+failed+'|按可用状态选择|helpers/choose'));
  assert.equal((await get()).reuse.matches[0].lessonIndexes,undefined);
  record('A','passed');
  record('different-caller','passed',{purpose:'debug'});
  record('different-caller','passed',{label:'weaker'});
  assert.equal((await literal()).reason,'helper_recheck');
  record('different-caller','failed',{label:'other check'});
  record('different-caller','passed');
  assert.equal((await literal()).reason,'helper_recheck');
  record('different-caller','passed',{label:'other check'});
  assert.deepEqual((await get()).reuse.matches[0].lessonIndexes,[0]);
  write('helpers/filter.ts','export function usable(row){return row.available}');
  assert.equal((await literal()).reason,'helper_changed');
  assert.equal((await get()).reuse.matches[0].lessonIndexes,undefined);
});
