import assert from 'node:assert/strict';
import {X509Certificate} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import http from 'node:http';
import tls from 'node:tls';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
const plugin=process.env.TESTLAB_STAGED_PLUGIN;
const {beginCapture,endCapture,configure,status,correlate,queryNetwork}=await import(resolve(plugin||'packages/plugin','dist/network.mjs'));
const device={id:'phone',platform:'ios',bind:'127.0.0.1',peer:'127.0.0.1',domains:'api.demo.test',action:'start'};
const base={hostname:'127.0.0.1',port:8879,agent:false};
async function get(path,expected=200){
  const [reply]=await once(http.get({...base,path}),'response');
  assert.equal(reply.statusCode,expected);
  const parts=[];
  for await(const part of reply)parts.push(part);
  return Buffer.concat(parts);
}
test('staged proxy accepts only explicit device configuration and a verified HTTPS check', {skip:!plugin,timeout:20000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-proxy-'));
  const events=[];
  const s={dir,team:{scope:'A'},db:{prepare:()=>({get:key=>key==='ios:phone'})},changes:new EventEmitter(),append:(run,e)=>events.push({run,...e})};
  t.after(async()=>{s.network?.child.kill();await rm(dir,{recursive:true,force:true});});
  await assert.rejects(configure(s,device,false),/确认/);
  await assert.rejects(configure(s,{...device,domains:'*.test'},true),/完整/);
  await assert.rejects(configure(s,{...device,id:'other'},true),/登记/);
  assert.equal(status(s,device).state,'unconfigured');
  const result=await configure(s,device,true);
  assert.equal(result.state,'waiting');
  assert.equal(status(s,{...device,id:'other'}).state,'unconfigured');
  assert.match((await get('/proxy.pac')).toString(),/api\.demo\.test/);
  await get('http://wrong.api.demo.test/',403);
  const ca=new X509Certificate(await get('/ca.cer'));
  assert.equal(ca.fingerprint256.replaceAll(':','').toLowerCase(),result.fingerprint);
  const servername='check.testlab.test';
  const req=http.request({...base,method:'CONNECT',path:servername+':443'});
  req.end();
  const [res,socket]=await once(req,'connect');
  assert.equal(res.statusCode,200);
  const client=tls.connect({socket,servername,ca:ca.toString()});
  t.after(()=>client.destroy());
  await once(client,'secureConnect');
  client.write('GET / HTTP/1.1\r\nHost: '+servername+'\r\nConnection: close\r\n\r\n');
  const text=[];
  for await(const c of client)text.push(c);
  assert.match(Buffer.concat(text).toString(),/代理已连接/);
  for(let i=0;i<30&&!s.network.connected;i++)await delay(10);
  assert.equal(status(s,device).state,'connected');
  beginCapture(s,'wrong',['ios:phone'],'B');
  beginCapture(s,'wrong',['android:phone'],'A');
  assert.equal(events.length,0);
  beginCapture(s,'one',['ios:phone'],'A');
  assert.equal(events[0].state,'connected');
  endCapture(s,'wrong');
  assert.ok(status(s,device).recording);
  endCapture(s,'one');
  assert.equal(status(s,device).recording,false);
  beginCapture(s,'two',['ios:phone'],'A');
  // Simulate late relay output after a run change, without any remote DNS.
  const emit=epoch=>s.network.child.stdout.emit('data',Buffer.from(JSON.stringify({
    epoch,event:'http',status:200,method:'GET',path:'/api',at:5
  })+'\n'));
  const handshake=(epoch,reason)=>s.network.child.stdout.emit('data',Buffer.from(JSON.stringify({
    epoch,event:'tls_error',reason,check:false
  })+'\n'));
  handshake(1,'expired');
  assert.equal(status(s,device).tlsError,false);
  handshake(2,'unknown_ca');
  assert.deepEqual(status(s,device).tlsFailure,{reason:'unknown_ca',endpoint:'app'});
  handshake(2,'raw error with secret');
  assert.deepEqual(status(s,device).tlsFailure,{reason:'handshake',endpoint:'app'});
  assert.equal(correlate(new Map(),events.filter(e=>e.run==='two')).lastTlsFailure.reason,'handshake');
  assert.doesNotMatch(JSON.stringify(events),/secret/);
  emit(1);
  assert.equal(events.filter(e=>e.kind==='network.request').length,0);
  emit(2);
  assert.equal(events.at(-1).kind,'network.request');
  assert.equal(events.at(-1).run,'two');
  for(let i=0;i<501;i++)emit(2);
  assert.equal(events.filter(e=>e.kind==='network.request').length,500);
  assert.equal(events.filter(e=>e.state==='truncated').length,1);
  const exited=once(s.network.child,'close');
  assert.equal((await configure(s,{...device,action:'stop'},true)).state,'off');
  await exited;
  assert.equal(events.at(-1).state,'disconnected');
  assert.equal(events.at(-1).run,'two');
  await configure(s,device,true);
  const stopped=once(s.network.child,'close');
  s.team.scope='B';
  assert.equal(status(s,device).state,'unconfigured');
  await stopped;
  assert.equal(s.network,null);
});
test('correlation uses start time, retry, platform and unique deepest step; lists exclude bodies',()=>{
  const step=(stepId,atMs,durationMs,parentId)=>({category:'test.step',stepId,atMs,durationMs,parentId});
  const steps=[step('p',10,30),step('a',12,10,'p'),step('b',21,10,'p')];
  const c={caseId:'c',project:'ios',attempts:[{atMs:0,durationMs:10,steps:[]},{atMs:10,durationMs:30,steps}]};
  const event=at=>({kind:'network.request',platform:'ios',data:{at,durationMs:30,status:500,response:{code:5}}});
  const network=correlate(new Map([['c',c]]),[event(13),event(21),event(40),{...event(13),platform:'android'}]);
  assert.deepEqual(network.requests.map(x=>x.association),['time','case','run','run']);
  assert.equal(network.requests[0].attempt,1);
  assert.equal(steps[1].evidence[0].data.id,'1');
  assert.equal(network.failures,4);
  assert.equal(correlate(new Map([['c',c],['d',{...c,caseId:'d'}]]),[event(13)]).requests[0].association,'run');
  const s={report:()=>({network}),row:()=>({params:'{}'})};
  assert.equal(queryNetwork(s,{stepId:'a'}).total,1);
  assert.equal(queryNetwork(s,{}).requests[0].response,undefined);
  assert.equal(queryNetwork(s,{id:'1'},true).response.code,5);
  assert.throws(()=>queryNetwork(s,{id:'5'},true),/REQUEST_NOT_FOUND/);
  s.team={scope:'other'};
  assert.throws(()=>queryNetwork(s,{}),/RUN_NOT_FOUND/);
});

test('stored evidence survives report replay without changing assertions or mixing projects',async t=>{
  const {Runs}=await import(resolve(plugin||'packages/plugin','dist/runs.mjs'));
  const {reportView}=await import(resolve(plugin||'packages/plugin','dist/network.mjs'));
  const base=await mkdtemp(join(tmpdir(),'tl-replay-'));
  const data=join(base,'profile');
  const runs=new Runs(base,data);
  const other=new Runs(tmpdir(),data);
  t.after(async()=>{runs.db.close();other.db.close();await rm(base,{recursive:true,force:true});});
  const runId='cc88408c-8915-48ac-ad7c-6957fc722fe5';
  const at=new Date().toISOString();
  runs.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,'request',JSON.stringify({projects:['ios'],environment:'fixture'}),'running',process.pid,at,null);
  for(const e of [
    {kind:'run.begin',total:1,plannedByProject:{ios:1}},
    {kind:'network.state',platform:'ios',state:'connected'},
    {kind:'case.begin',caseId:'c',attempt:0,atMs:1,title:'mock',project:'ios'},
    {kind:'step.begin',caseId:'c',attempt:0,atMs:2,category:'test.step',stepId:'s',title:'动作'},
    {kind:'step.end',caseId:'c',attempt:0,stepId:'s',durationMs:8},
    {kind:'case.end',caseId:'c',attempt:0,durationMs:15,result:'passed',outcome:'expected'},
    {kind:'network.request',platform:'ios',data:{at:3,scheme:'https',method:'GET',path:'/api/list',status:503,durationMs:14,response:{count:5}}},
  ])runs.append(runId,e);
  // A cancelled run immediately disarms recording, before process cleanup.
  const calls=[];
  runs.network={key:'ios:phone',platform:'ios',serial:'phone',epoch:0,child:{stdin:{write:x=>calls.push(x)}},fingerprint:'mock'};
  runs.active.set(runId,{});
  beginCapture(runs,runId,['ios:phone']);
  assert.equal(runs.cancel(runId).state,'cancelling');
  assert.deepEqual(calls,['1\n','0\n']);
  assert.equal(runs.network.run,null);
  runs.network=null;
  runs.finish(runId,'cancelled');
  const report=reportView(runs.report(runId));
  assert.equal(report.network.total,1);
  assert.equal(report.network.requests,undefined);
  assert.equal(report.network.failures,1);
  assert.equal(report.summary.passed,1);
  assert.equal(report.cases[0].attempts[0].steps[0].evidence[0].data.status,503);
  assert.equal(queryNetwork(runs,{runId,stepId:'s'}).total,1);
  assert.equal(report.cases[0].attempts[0].steps[0].evidence[0].data.scheme,'https');
  assert.equal(queryNetwork(runs,{runId}).requests[0].scheme,'https');
  assert.equal(queryNetwork(runs,{runId,id:'1'},true).scheme,'https');
  assert.equal(queryNetwork(runs,{runId,id:'1'},true).response.count,5);
  assert.throws(()=>queryNetwork(other,{runId}),/RUN_NOT_FOUND/);
});
