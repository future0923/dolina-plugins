import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {duplexPair} from 'node:stream';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {serveClient} from '../packages/plugin/dist/protocol.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'testlab-image-report-'));
  const service=new Runs(root,join(root,'data'));
  const [client,server]=duplexPair();
  serveClient(server,service);
  t.after(()=>{
    client.destroy();
    server.destroy();
    service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const runId='images';
  const now=new Date().toISOString();
  service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,'fixture',
    JSON.stringify({projects:['android'],environment:'test'}),'passed',process.pid,now,now);
  const append=event=>service.append(runId,{caseId:'case',...event});
  let id=0;
  async function rpc(method,params) {
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await response)[0]).result;
  }
  async function report(brief=false,card=false) {
    if(!id)await rpc('initialize',{});
    const result=await rpc('tools/call',{name:'run_report',arguments:{runId,brief,card},_meta:{'dolina/managedRead':card}});
    assert.equal(result.isError,undefined,result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  return {service,append,report,purge:()=>service.purge(runId)};
}

const begin={kind:'case.begin',project:'android',title:'fixture'};
const pass={kind:'case.end',result:'passed',outcome:'expected'};
const image={kind:'artifact',body:Buffer.from('mock pixels').toString('base64'),contentType:'image/png',name:'private.png'};
const observation=reason=>({kind:'observe',data:{kind:'screenshot',label:'截图未保存',reason}});

test('full and brief reports count each stored image and screenshot decision once across attempts',async t=>{
  const {append,report,purge}=fixture(t);
  append(begin);
  append({kind:'step.begin',stepId:'1',title:'action'});
  append({...image,stepId:'1'});
  append({kind:'step.end',stepId:'1',evidence:[observation('sensitive')]});
  append({kind:'case.end',result:'failed',outcome:'unexpected'});
  append({...begin,attempt:1});
  append({...image,contentType:'image/jpeg'});
  append({...image,contentType:'text/plain'});
  append({kind:'step.begin',stepId:'2',title:'retry'});
  append({...image,stepId:'2'});
  append({kind:'step.end',stepId:'2',evidence:[observation('sensitive')]});
  for(const reason of ['sensitive','sensitive','limit','oversize','disabled','unavailable','private-value','__proto__'])
    append(observation(reason));
  append({kind:'observe',data:{kind:'device',reason:'limit'}});
  append(pass);
  const full=await report(),brief=await report(true);
  const expected={total:3,steps:2,cases:1,available:3,purged:0,
    reasons:{sensitive:2,limit:1,oversize:1,disabled:1,unavailable:1}};
  assert.deepEqual(full.screenshots,expected);
  assert.deepEqual(brief.screenshots,expected);
  assert.doesNotMatch(JSON.stringify(brief),/private-value|private\.png|mock pixels|__proto__|截图未保存/);
  assert.equal(full.cases[0].attempts[0].steps[0].artifacts.length,1);
  assert.equal(full.cases[0].attempts[1].artifacts.length,2);
  purge();
  assert.deepEqual((await report(true)).screenshots,{...expected,available:0,purged:3});
});

test('legacy reports do not infer screenshot reasons from labels or absent images',async t=>{
  const {append,report}=fixture(t);
  append(begin);
  append({kind:'observe',data:{kind:'device',label:'截图不可用',failed:true}});
  append(pass);
  const empty={total:0,steps:0,cases:0,available:0,purged:0,reasons:{}};
  assert.deepEqual((await report()).screenshots,empty);
  assert.deepEqual((await report(true)).screenshots,empty);
  append({...begin,caseId:'other'});
  append({...image,caseId:'other'});
  append({...pass,caseId:'other'});
  assert.deepEqual((await report()).screenshots,{...empty,total:1,cases:1,available:1});
});

test('identical frames in different steps share storage only, and expire together',async t=>{
  const {service,append,report,purge}=fixture(t);
  service.active.set('images',{});
  append(begin);
  for(const stepId of ['a','b']){
    append({kind:'step.begin',stepId,title:stepId});
    append({...image,stepId});
    append({kind:'step.end',stepId});
  }
  append(pass);
  service.active.delete('images');
  const frames=(await report()).cases[0].attempts[0].steps.map(step=>step.artifacts[0]);
  assert.notEqual(frames[0].id,frames[1].id);
  assert.equal(service.db.prepare('SELECT count(*) n FROM artifacts').get().n,1);
  for(const {id} of frames) {
    assert.equal(service.artifact('images',id).body,image.body);
    assert.throws(()=>service.artifact('different',id),/ARTIFACT_NOT_FOUND/);
  }
  purge();
  assert.equal((await report()).screenshots.purged,2);
  assert.equal(service.artifact('images',frames[1].id).purged,true);
});

test('managed card contains step image ids but omits raw observations and request bodies',async t=>{
 const {append,report}=fixture(t);
 append(begin);
 append({kind:'step.begin',category:'test.step',stepId:'a',title:'action'});
 append({...image,stepId:'a'});
 append({kind:'observe',data:{kind:'device',value:'private body'}});
 append({kind:'step.end',stepId:'a',evidence:[{kind:'http',data:{label:'POST',request:'private body'}}]});
 append(pass);
 const card=await report(false,true);
 assert.equal(card.cases[0].attempts[0].steps[0].artifacts.length,1);
 assert.doesNotMatch(JSON.stringify(card),/private body|bW9jayBwaXhlbHM=/);
 assert.match(JSON.stringify(await report()),/private body/);
});
