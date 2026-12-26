import assert from 'node:assert/strict';
import {createHash,X509Certificate} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {mkdtemp,rm,writeFile,symlink} from 'node:fs/promises';
import http from 'node:http';
import tls from 'node:tls';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
const plugin=process.env.TESTLAB_STAGED_PLUGIN;
const {interfaces,projectDomain,suggestions,reportView,beginCapture,endCapture,configure,status,correlate,queryNetwork}=await import(resolve(plugin||'packages/plugin','dist/network.mjs'));
const device={id:'phone',platform:'ios',bind:'127.0.0.1',peer:'127.0.0.1',domains:'api.demo.test',action:'start'};
const base={hostname:'127.0.0.1',port:8879,agent:false};
async function get(path,expected=200,headers={}){
  const [reply]=await once(http.get({...base,path,headers}),'response');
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
  assert.equal(status(s,device).pac.wifi,'unverified');
  const result=await configure(s,device,true);
  assert.equal(result.state,'waiting');
  assert.equal(result.pac.relay,'active');
  assert.equal(result.pac.address,'http://127.0.0.1:8879/proxy.pac');
  assert.deepEqual(result.settings,{bind:device.bind,peer:device.peer,domains:device.domains});
  // A previous process can have died after recording the start, without
  // recording a stop. Its old address is not evidence about this Wi-Fi.
  const reopened={...s,network:null};
  assert.equal(status(reopened,device).pac.relay,'no_stop_receipt');
  assert.equal(status(reopened,device).pac.wifi,'unverified');
  assert.equal(status(s,{...device,id:'other'}).state,'unconfigured');
  assert.equal(result.visited,false);
  const setup=(await get('/setup')).toString();
  assert.ok(setup.includes('http://127.0.0.1:8879/proxy.pac'));
  assert.ok(setup.includes('href="/ca.cer"'));
  assert.ok(setup.includes('https://check.testlab.test/'));
  assert.match(setup,/证书信任设置/);
  assert.match(setup,/已安装且指纹一致，直接验证连接/);
  assert.match(setup,/不再使用时移除测试证书/);
  assert.match((await get('/setup',200,{'user-agent':'Android'})).toString(),/凭据存储.*CA 证书.*应用需信任用户证书/);
  await get('/setup/other',404);
  assert.equal(status(s,device).visited,true);
  assert.equal(status(s,device).state,'waiting');
  assert.equal(events.length,0);
  assert.match((await get('/proxy.pac')).toString(),/api\.demo\.test/);
  await get('http://wrong.api.demo.test/',403);
  const ca=new X509Certificate(await get('/ca.cer'));
  assert.equal(ca.fingerprint256.replaceAll(':','').toLowerCase(),result.fingerprint);
  // A browser may reject the user CA before another client verifies the same proxy.
  const handshake=(epoch,reason,check=false)=>s.network.child.stdout.emit('data',Buffer.from(JSON.stringify({
    epoch,event:'tls_error',reason,check
  })+'\n'));
  handshake(0,'unknown_ca',true);
  assert.deepEqual(status(s,device).tlsFailure,{reason:'unknown_ca',endpoint:'check'});
  assert.equal(status(s,device).state,'waiting');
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
  assert.equal(status(s,device).pac.wifi,'unverified');
  assert.equal(status(s,device).tlsFailure,undefined);
  assert.equal(status(s,device).tlsError,false);
  assert.equal(events.length,0);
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
  assert.equal(status(reopened,device).pac.relay,'manual');
  assert.equal(status(reopened,device).pac.wifi,'unverified');
  assert.equal(status(reopened,{...device,id:'other'}).pac.address,undefined);
  assert.equal(events.at(-1).state,'disconnected');
  assert.equal(events.at(-1).reason,'manual');
  assert.equal(events.at(-1).run,'two');
  await configure(s,device,true);
  const stopped=once(s.network.child,'close');
  s.team.scope='B';
  assert.equal(status(s,device).state,'unconfigured');
  await stopped;
  assert.equal(s.network,null);
  assert.equal(status(s,device).pac.address,undefined);
  s.team.scope='A';
  assert.equal(status(reopened,device).pac.relay,'scope_changed');
  await configure(s,device,true);
  const crashed=once(s.network.child,'close');
  s.network.child.kill();
  await crashed;
  assert.equal(status(reopened,device).pac.relay,'relay_exit');
  assert.equal(status(reopened,device).state,'off');
  t.mock.timers.enable({apis:['setTimeout']});
  await configure(s,device,true);
  const timedOut=once(s.network.child,'close');
  t.mock.timers.tick(7200000);
  assert.equal(s.network,null);
  await timedOut;
  assert.equal(status(reopened,device).pac.relay,'timeout');
  assert.equal(status(reopened,device).pac.wifi,'unverified');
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
  assert.equal(reportView({network}).network.unmatched,undefined);
  assert.deepEqual(reportView({network},true).network.unmatched.map(r=>r.id),['2','3','4']);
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

test('address selection follows the network mask and retains a matching manual choice',()=>{
  const cards=interfaces({
    lo:[{address:'127.0.0.1',internal:true}],
    a:[{address:'192.168.0.1',netmask:'255.255.255.0'}],
    b:[{address:'192.168.2.1',netmask:'255.255.254.0'}],
    c:[{address:'192.168.3.65',netmask:'255.255.255.192'}],
    tunnel:[{address:'169.254.8.1',netmask:'255.255.0.0'}],
  });
  assert.equal(cards.length,3);
  assert.equal(suggestions(cards,'192.168.3.68').bind,'192.168.3.65');
  assert.equal(suggestions(cards,'192.168.3.35').bind,'192.168.2.1');
  const saved={peer:'192.168.3.68',bind:'192.168.2.1'};
  assert.equal(suggestions(cards,undefined,saved).bind,saved.bind);
  assert.equal(suggestions(cards,undefined,saved).changed,false);
  assert.equal(suggestions(cards,'192.168.0.7',saved).changed,true);
  assert.equal(suggestions([],undefined,saved).changed,true);
});

test('environment hints never copy secrets, follow links or guess among test environments',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-domain-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'testlab.environments.json');
  const staging={baseURL:'https://api.demo.test:443/api/orders'};
  const config={staging,prod:{baseURL:'https://live.test'},user:{baseURL:'https://a:b@hidden.test'},bad:{baseURL:'https://private.test/?key=private'}};
  await writeFile(file,JSON.stringify(config));
  assert.deepEqual(await projectDomain(dir),{environment:'staging',domains:'api.demo.test'});
  await writeFile(file,JSON.stringify({...config,other:staging}));
  assert.deepEqual(await projectDomain(dir),{});
  await rm(file);
  await writeFile(join(dir,'external'),JSON.stringify({staging}));
  await symlink('external',file);
  assert.deepEqual(await projectDomain(dir),{});
});

test('network history distinguishes skipped capture, interruption and empty results without claiming a Wi-Fi change',()=>{
  const params={projects:['ios','android'],skipCapture:true};
  const s={row:()=>({params:JSON.stringify(params)}),report:()=>({})};
  const skipped=queryNetwork(s,{runId:'one'});
  assert.equal(skipped.state,'off');
  assert.equal(skipped.captureSkipped,true);
  assert.equal(skipped.pac.wifi,'unverified');
  assert.match(skipped.pac.next,/network_status/);
  params.projects=['api'];
  assert.equal(queryNetwork(s,{}).pac,undefined);
  params.projects=['ios'];
  delete params.skipCapture;
  assert.equal(queryNetwork(s,{}).captureSkipped,false);
  assert.equal(queryNetwork(s,{}).pac,undefined);
  s.report=()=>({network:correlate(new Map(),[
    {kind:'network.state',platform:'ios',state:'connected'},
    {kind:'network.state',platform:'ios',state:'disconnected',reason:'timeout'},
  ])});
  const lost=queryNetwork(s,{stepId:'filtered'});
  assert.equal(lost.pac.wifi,'unverified');
  assert.equal(lost.pac.relay,'timeout');
  assert.equal(lost.pac.address,undefined);
  params.team={scope:'another'};
  assert.throws(()=>queryNetwork(s,{}),/RUN_NOT_FOUND/);
});

test('legacy PAC settings never prove a stop or identify another Wi-Fi, device or team',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-proxy-legacy-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const s={dir},key=createHash('sha256').update(JSON.stringify([null,'android:one'])).digest('hex');
  const file=join(dir,'proxy-'+key+'.json');
  const legacy={bind:'192.168.0.2',peer:'192.168.0.3',domains:'api.demo.test'};
  await writeFile(file,JSON.stringify(legacy));
  const args={platform:'android',id:'one'};
  const result=status(s,args);
  assert.deepEqual(result.settings,legacy);
  assert.equal(result.pac.relay,'unknown');
  assert.equal(result.pac.wifi,'unverified');
  assert.equal(result.pac.address,'http://192.168.0.2:8879/proxy.pac');
  assert.equal(status(s,{platform:'ios',id:'one'}).pac.address,undefined);
  assert.equal(status({...s,team:{scope:'B'}},args).pac.address,undefined);
  await writeFile(file,JSON.stringify({...legacy,bind:'192.168.0.2/path',relay:{reason:'other'}}));
  assert.equal(status(s,args).pac.address,undefined);
  assert.equal(status(s,args).pac.relay,'unknown');
});
