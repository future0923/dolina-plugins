import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {createServer} from 'node:net';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const root=process.env.TESTLAB_STAGED_PLUGIN;
const load=name=>import(root ? pathToFileURL(join(root,'dist',name)) : '../packages/plugin/dist/'+name);
const {serveClient}=await load('protocol.mjs');
const {writePrivate}=await load('team.mjs');
const {readErrorCode}=await load('workspace.mjs');

test('only known temporary MySQL errors are eligible for recovery',()=>{
  assert.equal(readErrorCode({mysqlCode:'EHOSTUNREACH'}),'team_database');
  assert.equal(readErrorCode({mysqlCode:'ER_CON_COUNT_ERROR'}),'busy');
  for (const mysqlCode of ['HANDSHAKE_SSL_ERROR','ER_ACCESS_DENIED_ERROR','unknown',undefined])
    assert.equal(readErrorCode({mysqlCode,message:'ETIMEDOUT'}),undefined);
});

test('managed read reports a dropped TCP connection once, writes and login never opt in',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'testlab-read-'));
  const paths={dir,shared:join(dir,'db')};
  let attempts=0;
  const relay=createServer(s=>{attempts++; s.destroy();});
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();relay.close();rmSync(dir,{recursive:true,force:true});});
  serveClient(socket,{paths});
  let id=0;
  async function rpc(method,params) {
    const result=once(client,'data');
    client.write(JSON.stringify({id:++id,jsonrpc:'2.0',method,params})+'\n');
    return JSON.parse((await result)[0]).result;
  }
  await rpc('initialize');
  const call=(name,args,managed=true)=>rpc('tools/call',{name,arguments:args,_meta:{'dolina/managedRead':managed}});
  const connection='a'.repeat(64);
  writePrivate(paths.shared,'mysql-'+connection+'.json',{host:'127.0.0.1',port:relay.address().port,
    user:'fixture',password:'not-a-real-password',database:'fixture',tls:'disabled'});
  writePrivate(dir,'mysql.local.json',{connection,session:{token:'fixture',actor:'user'}});
  const read=await call('workspace_snapshot',{section:'open'});
  assert.equal(read.isError,true);
  assert.deepEqual(read._meta,{'dolina/readError':'team_database'});
  assert.equal(attempts,1);
  assert.equal(JSON.parse(readFileSync(join(dir,'workspace-read.json'))).attempt,1);
  const write=await call('experience_clear',{token:'fixture'});
  assert.equal(write.isError,true);
  assert.equal(write._meta,undefined);
  assert.equal(attempts,2);
  await call('workspace_snapshot',{section:'open'},false);
  assert.equal(attempts,5);
  writePrivate(dir,'mysql.local.json',{connection,step:'login'});
  const login=await call('workspace_snapshot',{section:'open'});
  assert.equal(login.isError,true);
  assert.equal(login._meta,undefined);
  assert.equal(attempts,5);
});
