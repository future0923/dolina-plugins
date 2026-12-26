import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {cpSync,existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {isolatedRelayEnv,waitForRelayExit} from './relay-fixture.mjs';

const plugin=process.env.TESTLAB_STAGED_PLUGIN?resolve(process.env.TESTLAB_STAGED_PLUGIN):
  fileURLToPath(new URL('../packages/plugin',import.meta.url));
const {endpoint,installation}=await import(pathToFileURL(join(plugin,'dist/location.mjs')));
function fixture(t) {
  const project=mkdtempSync(join(tmpdir(),'testlab-relay-'));
  const data=join(project,'profile'),paths=endpoint(project,data);
  const clients=[];
  t.after(async()=>{
    await Promise.all(clients.map(c=>c.close()));
    await waitForRelayExit(paths);
    rmSync(project,{recursive:true,force:true});
  });
  function relay(dir=plugin,observer) {
    const child=spawn(process.execPath,[join(dir,'dist/testlabd.mjs')],{
      cwd:project,windowsHide:true,env:{...isolatedRelayEnv(project,data),TESTLAB_DATA_DIR:data,
        ...(observer&&{NODE_OPTIONS:'--import='+pathToFileURL(observer).href})},stdio:['pipe','pipe','pipe'],
    });
    const exit=once(child,'exit');
    let diagnostic='';
    child.stderr.setEncoding('utf8').on('data',chunk=>{diagnostic=(diagnostic+chunk).slice(-2048);});
    const input=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    const client={
      async rpc(method,params={}) {
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id:42})+'\n');
        const {value}=await input.next();
        assert.ok(value,'no RPC response: '+diagnostic);
        const frame=JSON.parse(value);
        assert.equal(frame.id,42);
        return frame;
      },
      close(){child.stdin.end();return exit;},
    };
    clients.push(client);
    return client;
  }
  return {project,dir:paths.dir,socketPath:paths.socketPath,relay};
}

// Release only after the real SQLite driver observes a conflicting lock.
// The observer reports the first failure, preserving the original exception.
for(const file of ['runs.sqlite','daemon.lock.sqlite'])test('handoff waits for the startup lock on '+file,
  {timeout:15000},async t=>{
    const {project,dir,relay}=fixture(t);
    mkdirSync(dir,{recursive:true});
    const db=new DatabaseSync(join(dir,file));
    const observer=join(project,'busy.mjs'),seen=join(project,'seen');
    writeFileSync(observer,`
      import {DatabaseSync,StatementSync} from 'node:sqlite';
      import {writeFileSync} from 'node:fs';
      for(const [prototype,key] of [[DatabaseSync.prototype,'prepare'],[StatementSync.prototype,'get']]){
        const original=prototype[key];
        prototype[key]=function(...args){
          try{return original.apply(this,args);}
          catch(error){if(error.errcode===5)writeFileSync(${JSON.stringify(seen)},'busy');throw error;}
        };
      }
    `);
    let result;
    try{
      db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
      const next=relay(plugin,observer);
      result=next.rpc('initialize');
      result.catch(()=>{}); // Preserve an early failure until the lock is released.
      for(let i=0;i<250&&!existsSync(seen);i++)await delay(20);
      assert.ok(existsSync(seen),'did not observe SQLITE_BUSY');
    }finally{db.close();}
    assert.equal((await result).result.serverInfo.name,'testlab');
  });

test('two releases with the same manifest version cannot serve each other or interrupt an active client', {timeout:15000},async t=>{
  const {project,relay}=fixture(t);
  const oldDir=join(project,'other-release');
  cpSync(plugin,oldDir,{recursive:true});
  const old=relay(oldDir);
  const original=(await old.rpc('initialize')).result;
  assert.equal((await old.rpc('testlab/matchesInstallation',{installation})).result,false);
  const refused=await relay().rpc('initialize');
  assert.match(refused.error.message,/上一版 Test Lab/);
  assert.deepEqual((await old.rpc('ping')).result,{});
  await old.close();
  const next=relay();
  assert.equal((await next.rpc('tools/list')).error.code,-32002);
  const updated=(await next.rpc('initialize')).result;
  assert.deepEqual(updated,original);
  assert.equal((await next.rpc('testlab/matchesInstallation',{installation})).result,true);
  assert.deepEqual((await next.rpc('ping')).result,{});
});

test('concurrent relays leave a pre-probe server idle and do not send caller frames to it',{timeout:12000},async t=>{
  const {relay,socketPath,project}=fixture(t);
  const frames=[];
  let timer;
  const legacy=createServer(socket=>{
    clearTimeout(timer);
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{timer=setTimeout(()=>legacy.close(),1500);});
    createInterface({input:socket}).on('line',line=>{
      const frame=JSON.parse(line);
      frames.push(frame);
      socket.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,error:{code:-32601,message:'Method not found'}})+'\n');
    });
  });
  legacy.listen(socketPath);
  await once(legacy,'listening');
  t.after(()=>{clearTimeout(timer);if(legacy.listening)legacy.close();});
  const clients=[relay()];
  const pending=[clients[0].rpc('initialize',{clientInfo:{name:'private-client'}})];
  for(let n=0;n<80&&!frames.length;n++)await delay(20);
  assert.equal(frames.length,1);
  for(let n=0;n<2;n++) {
    await delay(200);
    const client=relay();
    clients.push(client);
    pending.push(client.rpc('initialize'));
  }
  for(const r of await Promise.all(pending))assert.equal(r.result.serverInfo.name,'testlab');
  assert.equal(frames.length,1);
  assert.equal(frames[0].method,'testlab/matchesInstallation');
  assert.ok(!JSON.stringify(frames).includes(project));
  assert.ok(!JSON.stringify(frames).includes('private-client'));
  assert.ok(!JSON.stringify(frames).includes(plugin));
  for(const client of clients)assert.deepEqual((await client.rpc('ping')).result,{});
});
