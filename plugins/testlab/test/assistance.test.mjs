import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';

const url=process.env.TESTLAB_STAGED_PLUGIN
  ?pathToFileURL(join(process.env.TESTLAB_STAGED_PLUGIN,'dist/runs.mjs')):new URL('../packages/plugin/dist/runs.mjs',import.meta.url);
const {Runs}=await import(url);
function scratch(t){
  const dir=mkdtempSync(join(tmpdir(),'tl-receipt-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function fixture(dir,scroll=false){
  const service=new Runs(dir,join(dir,'db'));
  const project=scroll?'ios':'api';
  const runId=randomUUID(),source=randomUUID();
  service.db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,NULL)').run(
    runId,randomUUID(),JSON.stringify({projects:[project],assistance:true}),'running',process.pid,new Date().toISOString());
  service.db.prepare('INSERT INTO run_origins VALUES (?,?)').run(runId,source);
  const slot={sourceConversation:source,inputDir:dir,assistance:true};
  if(scroll)Object.assign(slot,{navigation:new Map([[project,{key:'ios:one'}]]),deviceIds:['ios:one']});
  service.active.set(runId,slot);
  const emit=(kind,details={})=>service.append(runId,{kind,caseId:'lookup',attempt:0,...details});
  const begin=(attempt=0,legacy=false)=>{
    const token=randomUUID(),id=randomUUID();
    emit('case.begin',{project,title:'lookup',attempt});
    emit('step.begin',{stepId:'1',category:'test.step',title:'same label',attempt});
    const data={token,...(!legacy&&{id}),label:'same label',rule:'original identity',
      observed:'private fixture observation',options:['a','b'],deadlineAt:Date.now()+60000};
    if(scroll)Object.assign(data,{action:'scroll',options:['up','down']});
    emit('assist.wait',{stepId:'1',attempt,data});
    const {request}=slot.inputs.get(token).assistance;
    return {token,id,request,attempt};
  };
  const observe=({id,attempt},phase,value,seq)=>emit('observe',{attempt,data:{kind:'prerequisite',id,phase,value,seq}});
  const reply=({request},option=1)=>service.replyAssistance({runId,request,option},source);
  const state=({request})=>service.assistanceReceipt(runId,request,source).assistanceReceipt.state;
  return {service,runId,source,begin,observe,reply,state,emit};
}

test('assistance isolates retries, out of order evidence and legacy kits',t=>{
  const dir=scratch(t);
  const {service,source,runId,begin,observe,reply,state,emit}=fixture(dir);
  t.after(()=>service.db.close());
  const old=begin();
  const current=begin(1);
  assert.equal(state(old),'closed');
  assert.throws(()=>reply(old),/EXPIRED/);
  assert.equal(state(current),'pending');
  assert.throws(()=>service.replyAssistance({runId,request:current.request,option:0},source,'scroll'),/ASSISTANCE_ACTION/);
  assert.throws(()=>service.assistanceReceipt(runId,current.request,'another'),/UNAVAILABLE/);
  const other=new Runs(dir,join(dir,'other'));
  try {assert.throws(()=>other.assistanceReceipt(runId,current.request,source),/UNAVAILABLE/);}
  finally {other.db.close();}
  reply(current);
  assert.throws(()=>reply(current,0),/EXPIRED/);
  observe(current,'verify','ready',4);
  observe({...current,attempt:0},'assist','delivered',1);
  assert.equal(state(current),'delivered');
  observe(current,'assist','delivered',2);
  observe(current,'verify','ready',1);
  assert.equal(state(current),'verifying');
  observe(current,'verify','ready',3);
  observe(current,'assist','delivered',2);
  assert.equal(state(current),'verified');
  assert.equal(state(old),'closed');
  const legacy=begin(2,true);
  reply(legacy);
  observe(legacy,'assist','delivered',1);
  observe(legacy,'verify','ready',2);
  emit('case.end',{attempt:2,result:'passed',outcome:'expected'});
  service.finish(runId,'passed');
  assert.equal(state(legacy),'unconfirmed');
  const history=service.db.prepare('SELECT body FROM events WHERE run=?').all(runId);
  assert.ok(!JSON.stringify(history).includes(current.token));
  assert.doesNotMatch(JSON.stringify(history),/private fixture observation/);
});

test('navigation assistance rejects mismatched claims and a second claim after delivery',t=>{
  const dir=scratch(t);
  const {service,source,runId,begin,emit,state,observe}=fixture(dir,true);
  t.after(()=>service.db.close());
  const item=begin();
  const {token,id,request}=item;
  const file=join(dir,'navigate-'+token);
  const send=(details={})=>emit('assist.wait',{stepId:'1',data:{token,id,claim:1},...details});
  send();
  assert.equal(existsSync(file),false);
  service.replyAssistance({runId,request,option:1},source,'scroll');
  for(const details of [{attempt:1},{caseId:'foreign'},{stepId:'2'},{data:{token,id,claim:0}},{data:{token,id:randomUUID(),claim:1}}])send(details);
  observe(item,'assist','delivered',1);
  observe(item,'verify','ready',2);
  assert.equal(state(item),'delivered');
  assert.equal(existsSync(file),false);
  send();
  assert.equal(state(item),'armed');
  assert.equal(JSON.parse(readFileSync(file)).claim,1);
  rmSync(file);
  send();
  assert.equal(existsSync(file),false);
});

test('only the adjacent observation in the same live Playwright step reaches the requesting conversation',t=>{
  const dir=scratch(t);
  const {service,runId,source}=fixture(dir,true);
  t.after(()=>service.db.close());
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'junction');
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  writeFileSync(join(dir,'playwright.config.js'),"module.exports={projects:[{name:'ios'}]}");
  writeFileSync(join(dir,'frame.spec.js'),`
    const {test}=require('@playwright/test');
    const {randomUUID}=require('node:crypto');
    test('attachments',async({},info)=>{
      for(const scenario of ['original','unmarked','intervening','wrong-step','wrong-name','invalid','duplicate']){
        const id=randomUUID();
        const attach=()=>info.attach('entry-'+(scenario==='wrong-name'?randomUUID():id)+'.png',{
          contentType:'image/png',body:Buffer.from(scenario==='invalid'?'bm90LXBuZw==':'${image}','base64')});
        if(scenario==='wrong-step')await test.step('earlier',attach);
        await test.step('owner',async()=>{
          if(scenario!=='wrong-step')await attach();
          if(scenario==='intervening')await info.attach('another',{contentType:'text/plain',body:'later'});
          await info.attach('assistance',{contentType:'application/vnd.dolina.assistance+json',
            body:Buffer.from(JSON.stringify({token:randomUUID(),id,observed:scenario,label:'find',rule:'original',
              options:['one','two'],entryFrame:scenario!=='unmarked',deadlineAt:Date.now()+60000}))});
        });
      }
    });
  `);
  const reporter=fileURLToPath(new URL('reporter.mjs',url));
  const result=spawnSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--workers=1','--reporter='+reporter],
    {cwd:dir,timeout:20000,stdio:['ignore','pipe','pipe','pipe'],encoding:'utf8'});
  assert.equal(result.status,0,result.stdout+result.stderr);
  const requests=[];
  const slot=service.active.get(runId);
  for(const line of result.output[3].trim().split('\n')){
    const e=JSON.parse(line);
    service.append(runId,e);
    if(e.kind!=='assist.wait')continue;
    const item=slot.inputs.get(e.data.token);
    assert.ok(item,e.data.observed);
    const request=item.assistance.request;
    requests.push(request);
    const read=()=>service.assistanceFrame(runId,request,source);
    if(['original','duplicate'].includes(e.data.observed)){
      assert.deepEqual(read(),{type:'image',mimeType:'image/png',data:image});
      assert.equal(service.assistanceFrame(runId,request,'another'),undefined);
      assert.equal(service.assistanceFrame(runId,randomUUID(),source),undefined);
      assert.equal(service.assistanceFrame(randomUUID(),request,source),undefined);
      service.team={scope:'another'};
      assert.equal(read(),undefined);
      service.team=undefined;
      slot.cancelling=true;
      assert.equal(read(),undefined);
      slot.cancelling=false;
      const deadline=item.deadlineAt;
      item.deadlineAt=Date.now()-1;
      assert.equal(read(),undefined);
      item.deadlineAt=deadline;
      if(e.data.observed==='original'){
        service.replyAssistance({runId,request,option:0},source);
        assert.equal(read(),undefined);
      }
    }else assert.equal(read(),undefined,e.data.observed);
  }
  assert.equal(requests.length,7);
  for(const request of requests)assert.equal(service.assistanceFrame(runId,request,source),undefined);
  assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM events WHERE run=? AND body LIKE ?').get(runId,'%'+image+'%').n,0);
});

// Run the actual writer in a short-lived process. Terminate on each side
// of the atomic rename without executing any shutdown or recovery hook.
test('assistance receipts survive executor loss without ever re-dispatching',t=>{
  for(const [boundary,expected,file] of [
    ['pending','closed',false],['sending','unconfirmed',false],['renamed','unconfirmed',true],
    ['delivered','unconfirmed',true],['verifying','unconfirmed',true],['verified','verified',true],
    ['permit-written','unconfirmed',true],
  ]){
    const dir=scratch(t);
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {Runs} from ${JSON.stringify(url.href)};
      import {join} from 'node:path';
      import {randomUUID} from 'node:crypto';
      import {writeFileSync} from 'node:fs';
      const [dir,boundary]=process.argv.slice(1);
      ${fixture.toString()}
      const {service,source,runId,begin,observe,reply,emit}=fixture(dir,boundary==='permit-written');
      const item=begin();
      writeFileSync(join(dir,'scope'),JSON.stringify({runId,source,...item}));
      if(boundary==='pending')process.exit(73);
      const record=service.recordAssistance.bind(service);
      service.recordAssistance=(run,item,state)=>{
        if(state==='delivered'&&boundary==='renamed')process.exit(73);
        record(run,item,state);
        if(state===boundary)process.exit(73);
      };
      if(boundary==='permit-written'){
        service.replyAssistance({runId,request:item.request,option:1},source,'scroll');
        emit('assist.wait',{stepId:'1',data:{token:item.token,id:item.id,claim:1}});
        process.exit(73);
      }
      reply(item);
      observe(item,'assist','delivered',1);
      observe(item,'verify','ready',2);
    `,dir,boundary],{encoding:'utf8',timeout:15000});
    assert.equal(child.status,73,child.stderr);
    const {runId,source,request,token}=JSON.parse(readFileSync(join(dir,'scope'),'utf8'));
    const service=new Runs(dir,join(dir,'db'));
    try {
      const read=()=>service.assistanceReceipt(runId,request,source);
      assert.equal(read().state,'interrupted');
      assert.equal(read().assistanceReceipt.state,expected,boundary);
      const marker=join(dir,'assist-'+token);
      assert.equal(existsSync(marker),file);
      assert.throws(()=>service.replyAssistance({runId,request,option:0},source),/UNAVAILABLE/);
      assert.equal(existsSync(marker),file);
      if(boundary==='permit-written'){
        assert.equal(JSON.parse(readFileSync(join(dir,'navigate-'+token))).pid,child.pid);
        assert.throws(()=>service.replyAssistance({runId,request,option:1},source,'scroll'),/UNAVAILABLE/);
      }else if(file)assert.deepEqual(JSON.parse(readFileSync(marker,'utf8')),{option:1});
      assert.equal(read().assistanceReceipt.state,expected);
    } finally {service.db.close();}
  }
});
