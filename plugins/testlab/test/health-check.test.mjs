import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {duplexPair} from 'node:stream';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {healthCheck,environmentSummary}=await import(pathToFileURL(join(pkg,'dist/http.mjs')));
const {validateSuite}=await import(pathToFileURL(join(pkg,'dist/team-files.mjs')));
const {serveClient}=await import(pathToFileURL(join(pkg,'dist/protocol.mjs')));

const args={environment:'qa',health:true,path:'/v1/ready'};
const name='testlab.environments.json';
async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'testlab-health-'));
  const calls=[];
  const server=createServer((req,res)=>{
    calls.push({method:req.method,path:req.url,authorization:req.headers.authorization,cookie:req.headers.cookie});
    if (req.url==='/api/hang') return;
    if (req.url==='/api/reset') return req.socket.destroy();
    const status=Number(req.url.split('/').at(-1))||200;
    res.writeHead(status,{'Location':'/unexpected','Set-Cookie':'private=hidden'});
    res.write('sensitive');
    if (req.url!=='/api/stream') res.end();
  });
  t.after(()=>{
    server.close();
    server.closeAllConnections();
    rmSync(dir,{recursive:true,force:true});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const baseURL='http://127.0.0.1:'+server.address().port+'/api/';
  function configure(healthPath,base=baseURL) {
    const content=JSON.stringify({qa:{baseURL:base,healthPath}});
    writeFileSync(join(dir,name),content);
    return createHash('sha256').update(content).digest('hex');
  }
  return {dir,calls,configure,baseURL};
}

test('health checks are opt-in, advertised without probing, and team-safe',async t=>{
  const {dir,calls,configure,baseURL}=await fixture(t);
  const suite=healthPath=>validateSuite({flows:[],files:[
    {path:'health.spec.ts',content:'export const value = 1;'},
    {path:name,content:JSON.stringify({qa:{baseURL,healthPath}})}
  ]});
  const binding=configure();
  suite();
  assert.deepEqual(await environmentSummary(dir),{state:'configured',names:['qa'],accounts:[{name:'qa',authentication:'none',fixtures:[]}]});
  await assert.rejects(healthCheck(dir,args,binding),/HEALTH_CHECK_CONFIG/);
  suite(args.path);
  configure(args.path);
  assert.deepEqual((await environmentSummary(dir)).healthChecks,[{environment:'qa',path:args.path}]);
  for (const path of [null,{},'','/','/a//b','/./ok','/a/../b','/%2e%2e','//example.invalid','http://example.invalid',
    '/path?secret=hidden','/path#hash','/a\\b','/a\nb','/'+'x'.repeat(256)]) {
    assert.throws(()=>suite(path));
    const digest=configure(path);
    assert.equal((await environmentSummary(dir)).healthChecks,undefined);
    await assert.rejects(healthCheck(dir,{...args,path},digest),/HEALTH_CHECK_SCOPE/);
  }
  assert.equal(calls.length,0);
});

test('only the approved exact anonymous health path can be probed',async t=>{
  const {dir,calls,configure,baseURL}=await fixture(t);
  const binding=configure(args.path);
  for (const extra of [{method:'POST'},{method:null},{body:{}},{headers:{}},{operation:{}},{authenticated:true},{account:'main'},
    {authenticated:'false'},{health:false},{health:'true'},{health:undefined},{environment:'other'},{path:'/unlisted'}]) {
    await assert.rejects(healthCheck(dir,{...args,...extra},binding),/HEALTH_CHECK_/);
  }
  for (const value of [undefined,null,'','wrong']) await assert.rejects(healthCheck(dir,args,value),/HEALTH_CHECK_/);
  configure(args.path,baseURL+'nested');
  await assert.rejects(healthCheck(dir,args,binding),/HEALTH_CHECK_CONFIG/);
  for (const base of [baseURL+'?private',baseURL.replace('://','://private@'),'invalid private']) {
    await assert.rejects(healthCheck(dir,args,configure(args.path,base)),error=>
      error.message.includes('HEALTH_CHECK_CONFIG')&&!error.message.includes('private'));
  }
  writeFileSync(join(dir,name),'private');
  await assert.rejects(healthCheck(dir,args,createHash('sha256').update('private').digest('hex')),error=>
    error.message.includes('HEALTH_CHECK_CONFIG')&&!error.message.includes('private'));
  assert.equal(calls.length,0);
});

test('probe keeps base path, cancels streaming bodies, never follows redirects and returns only host evidence',async t=>{
  const {dir,calls,configure}=await fixture(t);
  for (const [status,classification] of [[200,'ok'],[204,'ok'],[302,'redirect'],[401,'auth_required'],[403,'auth_required'],
    [404,'client_error'],[503,'server_error']]) {
    const method=status===204?'HEAD':undefined;
    const path=status===200?'/stream':'/'+status;
    const result=await healthCheck(dir,{...args,path,method},configure(path));
    assert.deepEqual(result,{source:'host',classification,status,elapsedMs:result.elapsedMs});
    assert.ok(Number.isInteger(result.elapsedMs)&&result.elapsedMs>=0);
    assert.deepEqual(calls.splice(0),[{method:method??'GET',path:'/api'+path,authorization:undefined,cookie:undefined}]);
  }
});

test('transport errors and bounded timeouts stay distinct and redact the underlying error',async t=>{
  const {dir,calls,configure}=await fixture(t);
  for (const [path,classification] of [['/reset','network_error'],['/hang','timeout']]) {
    const result=await healthCheck(dir,{...args,path},configure(path));
    assert.deepEqual(result,{source:'host',classification,elapsedMs:result.elapsedMs});
    assert.ok(Number.isInteger(result.elapsedMs)&&result.elapsedMs>=0);
    assert.equal(calls.splice(0).length,1);
  }
});

test('MCP health mode preserves external approval, restricts arguments and leaves regular GET intact',async t=>{
  const {dir,calls,configure}=await fixture(t);
  const binding=configure(args.path);
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();});
  serveClient(socket,{project:dir,tests:dir,dir});
  let id=0;
  async function rpc(method,params={}) {
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',method,params,id:++id})+'\n');
    return JSON.parse((await response)[0]).result;
  }
  await rpc('initialize');
  const {tools}=await rpc('tools/list');
  const tool=tools.find(item=>item.name==='http_request');
  assert.equal(tool.annotations.dolina.category,'external');
  assert.equal(tool.annotations.readOnlyHint,false);
  assert.equal(tool._meta['dolina/environmentRoot'],'project');
  const {target}=JSON.parse(readFileSync(join(pkg,'dolina-plugin.json'),'utf8')).contributes.tools.testlab.http_request;
  assert.deepEqual([target.argument,target.file,target.url],['environment',name,'baseURL']);
  assert.equal(tool.inputSchema.properties.health.type,'boolean');
  assert.deepEqual(tool.inputSchema.properties.method.enum,['GET','HEAD']);
  assert.deepEqual(tool.inputSchema.required,['environment','path']);
  assert.equal(tools.find(item=>item.name==='http_mutate').inputSchema.properties.health,undefined);
  const request=(input,digest)=>rpc('tools/call',{name:tool.name,arguments:input,
    _meta:{'dolina/sourceConversation':'isolated','dolina/environmentDigest':digest}});
  for (const extra of [{health:'true'},{health:1},{health:null},{method:'POST'},{account:'main'},{authenticated:true},
    {operation:{}},{path:'/unlisted'},{body:{}},{headers:{}}]) {
    assert.equal((await request({...args,...extra},binding)).isError,true);
  }
  assert.equal((await request(args)).isError,true);
  assert.equal((await request(args,'stale')).isError,true);
  assert.equal(calls.length,0);
  const receipt=await request(args,binding);
  const result=JSON.parse(receipt.content[0].text);
  assert.deepEqual(result,{source:'host',classification:'ok',status:200,elapsedMs:result.elapsedMs});
  assert.ok(Number.isInteger(result.elapsedMs)&&result.elapsedMs>=0);
  assert.doesNotMatch(JSON.stringify(receipt),/sensitive|hidden|unexpected|127\.0\.0\.1|ready|isolated/);
  assert.deepEqual(calls.splice(0),[{method:'GET',path:'/api/v1/ready',authorization:undefined,cookie:undefined}]);
  for (const health of [undefined,false]) {
    const normal=await request({environment:'qa',path:'/201',health},binding);
    const value=JSON.parse(normal.content[0].text);
    assert.equal(value.status,201);
    assert.equal(value.body,'sensitive');
  }
  assert.deepEqual(calls.map(item=>item.path),['/api/201','/api/201']);
});
