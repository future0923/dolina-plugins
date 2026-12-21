import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

const root=process.env.TESTLAB_STAGED_PLUGIN;
const load=name=>import(root ? pathToFileURL(join(root,'dist',name)) : '../packages/plugin/dist/'+name);
const {Runs}=await load('runs.mjs');
const {serveClient}=await load('protocol.mjs');

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'testlab-question-'));
  const service=new Runs(dir,join(dir,'data'));
  const runId=randomUUID(),source=randomUUID();
  service.db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,NULL)').run(
    runId,randomUUID(),JSON.stringify({projects:['ios']}),'running',process.pid,new Date().toISOString());
  service.active.set(runId,{sourceConversation:source,inputDir:dir});
  const [client,socket]=duplexPair();
  t.after(async()=>{client.destroy();socket.destroy();service.db.close();await rm(dir,{recursive:true,force:true});});
  serveClient(socket,service);
  let id=0;
  async function rpc(method,params) {
    const result=once(client,'data');
    client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
    const reply=JSON.parse((await result)[0]).result;
    assert.ok(!reply.isError,JSON.stringify(reply));
    return reply;
  }
  await rpc('initialize');
  assert.equal((await rpc('tools/list')).tools.find(t=>t.name==='run_status').annotations.dolina.userInput,true);
  const emit=(kind,details={})=>service.append(runId,{kind,caseId:'login',attempt:0,...details});
  emit('case.begin',{project:'ios',title:'列表筛选'});
  const status=(args={},meta={})=>rpc('tools/call',{name:'run_status',arguments:{runId,waitFor:'completion',waitMs:0,...args},
    _meta:{'dolina/sourceConversation':source,'dolina/userInput':{probe:false},...meta}});
  return {runId,status,emit,service};
}

test('manual login wakes only the owning chat, retires automatically and respects handled IDs',async t=>{
  const {status,emit,service,runId}=await fixture(t);
  const key='dolina/userInput';
  const pending=status({waitMs:3000});
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(service.changes.listenerCount('input:'+runId),1);
  emit('step.begin',{category:'test.step',title:'验证登录状态',stepId:'1'});
  emit('step.begin',{category:'pw:api',title:'等待用户：无关日志',stepId:'2'});
  emit('step.begin',{category:'test.step',title:'请在手机登录专用测试账号，限时 3 分钟',stepId:'3'});
  assert.equal(service.active.get(runId).inputs,undefined);
  const token=randomUUID();
  const data={token,question:'请在手机登录专用测试账号',deadlineAt:Date.now()+5000};
  emit('user.wait',{stepId:'3',data});
  const request=(await pending)._meta[key];
  assert.match(request.question,/手机登录/);
  assert.equal(service.changes.listenerCount('input:'+runId),0);
  assert.equal(service.changes.listenerCount('complete:'+runId),0);
  assert.equal((await status({waitFor:'progress'}))._meta[key].id,request.id);
  assert.equal((await status({},{[key]:undefined}))._meta,undefined);
  assert.equal((await status({},{'dolina/sourceConversation':'other'}))._meta,undefined);
  assert.equal((await status({},{[key]:{handled:[request.id]}}))._meta,undefined);
  assert.equal((await status({waitFor:'events'}))._meta,undefined);
  const continued=status({waitMs:2000},{[key]:{handled:[request.id]}});
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(service.changes.listenerCount('input:'+runId),1);
  emit('step.end',{stepId:'3'});
  const updated=await Promise.race([continued,new Promise(resolve=>setTimeout(()=>resolve(null),400))]);
  assert.ok(updated,'end of acknowledged step should wake immediately');
  assert.equal(updated._meta,undefined);
  assert.equal((await status({waitMs:3000},{[key]:{probe:true}}))._meta,undefined);
  emit('step.begin',{category:'test.step',title:'等待用户：请完成设备确认',stepId:'4'});
  emit('user.wait',{stepId:'4',data:{...data,token:randomUUID()}});
  assert.notEqual((await status())._meta[key].id,request.id);
  emit('case.end',{outcome:'expected'});
  assert.equal((await status())._meta,undefined);
  service.finish(runId,'passed');
  assert.deepEqual(JSON.parse((await status()).content[0].text),{runId,state:'passed'});
});

test('ordinary completion is unchanged and does not wake on a manual step',async t=>{
  const {emit,service,runId}=await fixture(t);
  const pending=service.status({runId,waitFor:'completion',waitMs:2000});
  emit('step.begin',{category:'test.step',title:'等待用户：解锁设备',stepId:'a'});
  emit('user.wait',{stepId:'a',data:{token:randomUUID(),question:'解锁设备',deadlineAt:Date.now()+2000}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(service.changes.listenerCount('complete:'+runId),1);
  service.finish(runId,'failed');
  assert.deepEqual(await pending,{runId,state:'failed'});
});

test('manual signals reject foreign conversations, stale attempts, duplicates and ended steps',async t=>{
  const {emit,status,service,runId}=await fixture(t);
  const key='dolina/userInput';
  const stepId='device';
  const data={token:randomUUID(),question:'请确认设备',deadlineAt:Date.now()+5000};
  const wait=()=>emit('user.wait',{stepId,data});
  wait();
  assert.equal((await status())._meta,undefined);
  emit('step.begin',{category:'test.step',title:'设备',stepId});
  emit('user.wait',{stepId,attempt:1,data});
  assert.equal((await status())._meta,undefined);
  wait();
  const {id}= (await status())._meta[key];
  const signal={[key]:{probe:true,signal:{id,action:'pause'}}};
  const value=reply=>JSON.parse(reply.content[0].text).userWait;
  assert.equal(value(await status({},{...signal,'dolina/sourceConversation':randomUUID()})),'expired');
  assert.equal(service.active.get(runId).inputs.get(data.token).state,'pending');
  const ack=status({},signal);
  await new Promise(resolve=>setImmediate(resolve));
  emit('user.wait',{stepId,data:{token:data.token,state:'paused',revision:1}});
  assert.equal(value(await ack),'paused');
  assert.equal(value(await status({},signal)),'expired');
  emit('user.wait',{stepId,data:{token:data.token,state:'pending',revision:1}});
  const paused=(await status())._meta[key];
  assert.equal(paused.paused,true);
  assert.equal(value(await status({waitMs:3000},{[key]:{handled:[paused.id]}})),'paused');
  emit('step.end',{stepId});
  wait();
  assert.equal((await status())._meta,undefined);
});
