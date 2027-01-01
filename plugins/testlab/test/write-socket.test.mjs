import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {createConnection,Server} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

const moduleURL=pathToFileURL(resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist/write-guard.mjs'));
const {createWriteGuard,validateWriteScope}=await import(moduleURL);
const win32=process.platform==='win32';

function fixture(t) {
  const storageRoot=mkdtempSync(join(win32?tmpdir():'/tmp','tl-sock-'));
  const dir=join(storageRoot,'测'.repeat(36));
  mkdirSync(dir);
  t.after(()=>rmSync(storageRoot,{recursive:true,force:true}));
  const params={storageRoot,dir,runId:randomUUID(),environment:'local',
    targets:{TESTLAB_ANDROID_SERIAL:'fixture',TESTLAB_ANDROID_APP_ID:'org.test'}};
  const projects=['android'];
  const start=(overrides={})=>createWriteGuard({...params,...overrides,
    writeScope:validateWriteScope({projects,accountTag:'1234567890abcdef'},projects)});
  return {params,start};
}

test('write guard can use long multibyte paths and closes only its own private socket',async t=>{
  const {params,start}=fixture(t);
  const ordinary=join(params.dir,'write.sock');
  if(!win32){
    assert.ok(ordinary.length<104);
    assert.ok(Buffer.byteLength(ordinary)>=104);
  }
  const guard=await start();
  try{
    if(win32)assert.ok(guard.path.startsWith('\\\\.\\pipe\\testlab-write-'));
    else {
      assert.ok(Buffer.byteLength(guard.path)<104);
      assert.notEqual(dirname(guard.path),params.dir);
      assert.equal(statSync(dirname(guard.path)).mode&0o777,0o700);
    }
    const client=createConnection(guard.path);
    try {
      await once(client,'connect');
      const response=once(client,'data');
      client.write(JSON.stringify({op:'preflight',platform:'android',serial:'fixture',app:'org.test',
        environment:'local',runId:params.runId,mode:'write',retry:0})+'\n');
      assert.equal(String((await response)[0]),'available\n');
    }finally{client.destroy();}
  }finally{await Promise.all([guard.close(),guard.close()]);}
  if(!win32)assert.equal(existsSync(dirname(guard.path)),false);
  assert.equal(existsSync(params.dir),true);

  const short=await start({dir:params.storageRoot});
  try{
    if(!win32)assert.equal(short.path,join(params.storageRoot,'write.sock'));
  }finally{await short.close();}
  assert.equal(existsSync(params.dir),true);
});

test('failed listen releases the account and cleans the platform transport',async t=>{
  const {start}=fixture(t);
  let address;
  const mocked=t.mock.method(Server.prototype,'listen',function(path){
    address=path;
    process.nextTick(()=>this.emit('error',Error('listen failure')));
    return this;
  });
  await assert.rejects(start(),/listen failure/);
  mocked.mock.restore();
  assert.ok(address);
  if(win32)assert.ok(address.startsWith('\\\\.\\pipe\\testlab-write-'));
  else assert.equal(existsSync(dirname(address)),false);
  const guard=await start();
  await guard.close();
});

test('early process exit releases the transport and allows another writer',async t=>{
  const {params,start}=fixture(t);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {writeSync} from 'node:fs';
    import {createWriteGuard,validateWriteScope} from ${JSON.stringify(moduleURL.href)};
    const projects=['android'];
    const {path}=await createWriteGuard({...${JSON.stringify(params)},
      writeScope:validateWriteScope({projects,accountTag:'1234567890abcdef'},projects)});
    writeSync(1,path);
    process.exit(23);
  `],{encoding:'utf8',timeout:10000});
  assert.equal(child.status,23,child.stderr);
  assert.match(child.stdout,/testlab-write-/);
  if(win32){
    assert.ok(child.stdout.startsWith('\\\\.\\pipe\\testlab-write-'));
    const client=createConnection(child.stdout);
    try{await assert.rejects(once(client,'connect'),{code:'ENOENT'});}
    finally{client.destroy();}
  }else assert.equal(existsSync(dirname(child.stdout)),false);
  assert.equal(existsSync(params.dir),true);
  const next=await start();
  await next.close();
});

for(const scenario of ['explicit','non-daily','disconnect','rejected begin','started',
  'preflight','wrong account','wrong outcome','extra fields']){
  test('daily no-write evidence requires an explicit unverified close before any begin · '+scenario,async t=>{
    const {params,start}=fixture(t);
    const {runId,environment,storageRoot}=params;
    const device='registered-device',accountTag='1234567890abcdef';
    const guard=await start({dailySeries:scenario!=='non-daily',registeredDevices:{android:device}});
    const client=createConnection({path:guard.path,allowHalfOpen:scenario==='rejected begin'});
    const exchange=async(message,expected)=>{
      const response=once(client,'data',{signal:AbortSignal.timeout(5000)});
      client.write(JSON.stringify(message)+'\n');
      assert.equal(String((await response)[0]),expected+'\n');
    };
    const identity={runId,environment,platform:'android',serial:'fixture',app:'org.test',mode:'write',retry:0};
    try{
      await once(client,'connect');
      if(scenario==='preflight')await exchange({...identity,op:'preflight'},'available');
      else if(scenario==='wrong account')await exchange({...identity,accountTag:'aaaaaaaaaaaaaaaa'},'identity');
      else {
        await exchange({...identity,accountTag},'authorized');
        if(scenario==='rejected begin'){
          await exchange({op:'begin',baseline:123},'ROUNDTRIP_BASELINE');
          // Unix sockets allow a late close message after rejection. Windows
          // pipes need not support a half-close. Neither proves no begin.
          if(!win32){
            const closed=once(client,'close',{signal:AbortSignal.timeout(5000)});
            client.end(JSON.stringify({outcome:'unverified'})+'\n');
            await closed;
          }
        }else if(scenario!=='disconnect'){
          if(scenario==='started')await exchange({op:'begin'},'begin');
          await exchange({outcome:scenario==='wrong outcome'?'verified':'unverified',
            ...(scenario==='extra fields'&&{confirmed:true})},'closed');
        }
      }
    }finally{
      client.destroy();
      await guard.close();
    }
    const digest=value=>createHash('sha256').update(value).digest('hex');
    const db=new DatabaseSync(join(storageRoot,'test-data-locks',digest(accountTag)+'.sqlite'),{readOnly:true});
    try{
      const has=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      const rows=has('write_not_started')?db.prepare('SELECT run,target,device,at FROM write_not_started').all():[];
      assert.equal(rows.length,scenario==='explicit'?1:0);
      if(rows.length){
        assert.equal(rows[0].run,runId);
        assert.equal(rows[0].target,digest(JSON.stringify([environment,identity.platform,identity.app])));
        assert.equal(rows[0].device,digest(device));
        assert.ok(Number.isFinite(Date.parse(rows[0].at)));
      }
      assert.equal(db.prepare('SELECT run FROM pending').get()?.run,scenario==='started'?runId:undefined);
      if(has('recovery_proof'))assert.equal(db.prepare('SELECT run FROM recovery_proof').get(),undefined);
    }finally{db.close();}
  });
}
