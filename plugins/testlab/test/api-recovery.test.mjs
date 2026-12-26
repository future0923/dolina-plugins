import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {duplexPair} from 'node:stream';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync,mkdirSync,readdirSync,cpSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=process.env.TESTLAB_STAGED_PLUGIN||realpathSync('packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,name+'.mjs')));
const {Runs}=await load('dist/runs');
const {accountFile}=await load('dist/http');
const {serveClient}=await load('dist/protocol');
const {testAccountTag}=await load('templates/project/kit/device');
const {reserveApi,assignAccounts}=await load('dist/write-guard');
const identity='synthetic-owner',target='synthetic-object',token='synthetic-credential';
const profile={authorization:'Bearer '+token,accountTag:testAccountTag(identity),dataTag:testAccountTag(target)};
const proof=()=>({id:randomUUID(),target,readPath:'/state',before:false,after:true,previous:null,
  fields:{owner:'data.user',target:'data.item',value:'data.enabled',id:'data.receipt',status:'data.phase'},
  ready:'initial',applied:'done',rejected:'refused'});

async function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-operation-')));
  const tests=join(root,'suite'),data=join(root,'store');
  mkdirSync(tests);
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  writeFileSync(join(tests,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  const state={user:identity,item:target,enabled:false,receipt:null,phase:'initial'};
  const log=[],control={mode:'drop'};
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!==profile.authorization){res.writeHead(401).end();return;}
    const key=req.headers['idempotency-key'];
    log.push([req.method,req.url,key]);
    if(req.method==='GET'){
      control.onRead?.();
      res.setHeader('Content-Type','application/json');
      res.writeHead(control.readStatus??200);
      res.end(JSON.stringify({data:state,token}));
      return;
    }
    for await(const chunk of req)void chunk;
    if(control.mode!=='stale'){
      state.receipt=key??'no-key';
      state.phase=control.mode==='reject'?'refused':control.mode==='pending'?'queued':'done';
      if(state.phase==='done')state.enabled=req.method!=='DELETE';
    }
    control.onWrite?.();
    if(control.mode==='hold')return;
    if(control.mode==='normal')res.writeHead(200).end('{}');
    else if(control.mode==='reject')res.writeHead(503).end('{}');
    else req.socket.destroy();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const baseURL='http://127.0.0.1:'+server.address().port+'/';
  const config=JSON.stringify({fixture:{baseURL}});
  const binding=createHash('sha256').update(config).digest('hex');
  writeFileSync(join(tests,'testlab.environments.json'),config);
  const services=[];
  const connect=async()=>{
    const service=new Runs(tests,data);services.push(service);
    const [client,socket]=duplexPair();
    serveClient(socket,service);
    const rpc=async(method,params)=>{
      const response=once(client,'data');
      client.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
      return JSON.parse((await response)[0]).result;
    };
    await rpc('initialize');
    const call=async(method,operation,extra={},source='owner',digest=binding)=>{
      const result=await rpc('tools/call',{name:method==='GET'?'http_request':'http_mutate',
        arguments:{environment:'fixture',path:method==='GET'?'/state':'/item',account:'main',authenticated:true,method,operation,...extra},
        _meta:{'dolina/sourceConversation':source,'dolina/environmentDigest':digest}});
      const text=result.content[0].text;
      if(result.isError)throw Error(text);
      return JSON.parse(text);
    };
    service.stop=()=>{client.destroy();socket.destroy();service.db.close();services.splice(services.indexOf(service),1);};
    return {service,call};
  };
  const {service,call}=await connect();
  const accounts=(main=profile)=>writeFileSync(accountFile(service),JSON.stringify({fixture:{baseURL,profiles:{main,
    other:{...profile,accountTag:testAccountTag('other')},free:{...profile,accountTag:testAccountTag('free'),dataTag:testAccountTag('free-data')}
  }}}),{mode:0o600});
  accounts();
  t.after(()=>{server.close();server.closeAllConnections();for(const s of [...services])s.stop();rmSync(root,{recursive:true,force:true});});
  return {call,connect,service,tests,data,accounts,state,log,control,baseURL,binding,writes:()=>log.filter(([m])=>m!=='GET')};
}

test('api recovery never replays a committed write after loss of its response or service restart',async t=>{
  const f=await fixture(t),op=proof();
  const result=await f.call('POST',op);
  assert.deepEqual(result.receipt,{state:'applied',response:'lost',replayed:false});
  assert.deepEqual(f.log.map(([m])=>m),['GET','POST','GET']);
  f.service.stop();
  const {call}=await f.connect();
  const again=await call('POST',op);
  assert.deepEqual(again.receipt,{state:'applied',response:'lost',replayed:true});
  await assert.rejects(call('POST',op,{body:{changed:true}}),/CONFLICT/);
  const cleanup={...op,id:randomUUID(),previous:op.id,before:true,after:false};
  assert.equal((await call('DELETE',cleanup)).receipt.state,'applied');
  assert.equal(f.state.enabled,false);
  assert.deepEqual(f.writes(),[['POST','/item',op.id],['DELETE','/item',cleanup.id]]);
  const db=join(f.data,'test-data-locks');
  for(const file of readdirSync(db)){
    const bytes=readFileSync(join(db,file)).toString('latin1');
    for(const secret of [token,target,identity,op.id,'/state','/item'])assert.ok(!bytes.includes(secret));
  }
});

for(const mode of ['pending','stale'])test('api recovery keeps '+mode+' evidence unresolved across requests and resource owners',async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode=mode;
  assert.equal((await f.call('POST',op)).receipt.state,'unconfirmed');
  assert.equal((await f.call('GET')).status,200);
  f.service.stop();
  const {call}=await f.connect();
  await assert.rejects(call('POST',proof()),/RECOVERY_REQUIRED/);
  await assert.rejects(call('POST',undefined,{account:'other'}),/RECOVERY_REQUIRED/);
  assert.throws(()=>reserveApi(f.data,profile)(),/RECOVERY_REQUIRED/);
  assert.throws(()=>assignAccounts(f.data,{projects:['ios']},[profile]),/WRITE_ACCOUNT_BUSY/);
  assert.equal((await call('POST',op)).receipt.state,'unconfirmed');
  await assert.rejects(call('GET',op,{},'different'),/CONFLICT/);
  await assert.rejects(call('GET',{...op,after:'other'}),/CONFLICT/);
  await assert.rejects(call('GET',op,{path:'/anything'}),/READ_PATH/);
  await assert.rejects(call('GET',op,{},'owner','bad'),/变化|CONFLICT/);
  Object.assign(f.state,{receipt:op.id,phase:'done',enabled:true});
  for(const [key,value] of [['item','other'],['user','other'],['enabled',false],['receipt','other']]){
    const old=f.state[key];f.state[key]=value;
    assert.equal((await call('GET',op)).receipt.state,'unconfirmed');
    f.state[key]=old;
  }
  f.control.readStatus=202;
  assert.equal((await call('GET',op)).receipt.state,'unconfirmed');
  f.control.readStatus=200;
  assert.equal((await call('GET',op)).receipt.state,'applied');
  reserveApi(f.data,profile)();
  assert.equal(f.writes().length,1);
});

test('api recovery distinguishes explicit rejection from waiting and checks the original baseline before cleanup',async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode='reject';
  assert.deepEqual((await f.call('POST',op)).receipt,{state:'rejected',response:'503',replayed:false});
  assert.equal((await f.call('POST',op)).receipt.state,'rejected');
  assert.equal(f.writes().length,1);
  f.control.mode='normal';
  const next={...proof(),previous:op.id};
  assert.equal((await f.call('POST',next)).receipt.state,'applied');
  await assert.rejects(f.call('DELETE',{...proof(),previous:op.id,before:true,after:false}),/BASELINE/);
  assert.equal(f.writes().length,2);
  assert.equal((await f.call('DELETE',{...proof(),previous:next.id,before:true,after:false})).receipt.state,'applied');
  assert.equal(f.state.enabled,false);
});

test('api recovery refuses revoked, malformed or mismatched operations before dispatch',async t=>{
  const f=await fixture(t),op=proof();
  for(const invalid of [{before:true},{previous:op.id},{applied:'initial'},{fields:{...op.fields,id:op.fields.status}}])
    await assert.rejects(f.call('POST',{...op,...invalid}),/INVALID/);
  await assert.rejects(f.call('POST',op,{authenticated:false}),/SCOPE/);
  await assert.rejects(f.call('POST',op,{},''),/SCOPE/);
  await assert.rejects(f.call('POST',{...op,readPath:'//invalid'}),/环境/);
  await assert.rejects(f.call('POST',op,{path:'/../outside#fragment'}),/环境/);
  f.control.onRead=()=>f.accounts({...profile,authorization:undefined});
  await assert.rejects(f.call('POST',op),/REVOKED/);
  assert.equal(f.writes().length,0);
  reserveApi(f.data,profile)();
});

test('api recovery blocks competing writes while checking the remote baseline',async t=>{
  const f=await fixture(t),op=proof();
  f.control.onRead=()=>assert.throws(()=>reserveApi(f.data,profile)(),/WRITE_ACCOUNT_BUSY/);
  const other=await f.connect();
  const results=await Promise.allSettled([f.call('POST',op),other.call('POST',op)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/WRITE_ACCOUNT_BUSY/);
  assert.equal(f.writes().length,1);
});

async function projectRun(f,op,body,options={}){
  cpSync(join(plugin,'templates/project/kit'),join(f.tests,'kit'),{recursive:true});
  mkdirSync(join(f.tests,'helpers'),{recursive:true});
  writeFileSync(join(f.tests,'helpers','change.ts'),[
    "export async function change(lab,authorization,operation){",
    "  return lab.apiMutation({label:'提交测试变更',authorization,method:'POST',path:'/item',operation});",
    "}"
  ].join('\n'));
  writeFileSync(join(f.tests,'case.spec.ts'),[
    "import {test} from './kit/index';",
    "import {change} from './helpers/change';",
    "test('receipt',async({lab})=>{",
    "  const request=async()=>'Bearer '+'synthetic-'+'credential';",
    "  const operation="+JSON.stringify(op)+";",
    body,
    "});"
  ].join('\n'));
  const {runId}=f.service.start({requestId:randomUUID(),projects:['api'],purpose:'debug',environment:'fixture',apiAccount:'main',...options},undefined,'owner');
  const result=await f.service.status({runId,waitFor:'completion',waitMs:20000});
  const report=f.service.report(runId);
  assert.ok(!JSON.stringify(report).includes(token));
  return {result,report};
}

test('api recovery project helper preserves the original assertion and a single attempt after a dropped response',async t=>{
  const f=await fixture(t),op=proof();
  const {result,report}=await projectRun(f,op,[
    "await change(lab,request,operation);",
    "await change(lab,request,operation);",
    "await lab.check({label:'真实业务断言',expected:42,actual:41});"
  ].join('\n'));
  assert.equal(result.state,'failed',JSON.stringify(report.errors));
  assert.equal(f.writes().length,1,JSON.stringify(report.cases).slice(-1300));
  assert.match(JSON.stringify(report.cases),/真实业务断言/);
  assert.match(JSON.stringify(report.cases),/"response":"lost"/);
  assert.match(JSON.stringify(report.cases),/"phase":"submission"/);
  const {lookup}=await load('dist/code-index');
  assert.equal(lookup(f.service,{helper:'helpers/change.ts#change'}).matches[0].affectedCount,1);
  const receipt=(await f.call('GET',op)).receipt;
  assert.equal(receipt.state,'applied');
  assert.equal(f.writes().length,1);
});

test('api recovery project helper shares its unresolved result with the original conversation after shutdown',async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode='pending';
  const {result}=await projectRun(f,op,"await change(lab,request,operation);");
  assert.notEqual(result.state,'passed');
  assert.equal(f.writes().length,1);
  assert.throws(()=>reserveApi(f.data,profile)(),/WRITE_RECOVERY_REQUIRED/);
  f.service.stop();
  const {call}=await f.connect();
  await assert.rejects(call('POST',undefined),/WRITE_RECOVERY_REQUIRED/);
  Object.assign(f.state,{phase:'done',enabled:true});
  assert.equal((await call('GET',op)).receipt.state,'applied');
  reserveApi(f.data,profile)();
  f.control.mode='normal';
  assert.equal((await call('DELETE',{...proof(),previous:op.id,before:true,after:false})).receipt.state,'applied');
  assert.deepEqual(f.writes().map(([m])=>m),['POST','DELETE']);
});

test('api recovery persists before dispatch and verifies after a service is killed during a real HTTP write',{timeout:15000},async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode='hold';
  const committed=new Promise(resolve=>{f.control.onWrite=resolve;});
  const params={name:'http_mutate',arguments:{environment:'fixture',account:'main',authenticated:true,method:'POST',path:'/item',operation:op},
    _meta:{'dolina/sourceConversation':'owner','dolina/environmentDigest':f.binding}};
  const child=spawn(process.execPath,['--input-type=module','-e',[
    'import {duplexPair} from "node:stream"',
    'import {serveClient} from '+JSON.stringify(pathToFileURL(join(plugin,'dist/protocol.mjs')).href),
    'const [a,b]=duplexPair()',
    'serveClient(b,'+JSON.stringify({dir:f.service.dir,tests:f.tests})+')',
    'a.once("data",()=>a.write('+JSON.stringify(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params})+'\n')+'))',
    'a.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize"})+"\\n")',
  ].join(';')],{stdio:['ignore','ignore','inherit']});
  const stopped=once(child,'exit');
  t.after(()=>child.kill('SIGKILL'));
  await Promise.race([committed,stopped.then(()=>assert.fail('writer exited before dispatch'))]);
  child.kill('SIGKILL');
  await stopped;
  assert.throws(()=>reserveApi(f.data,profile)(),/RECOVERY_REQUIRED/);
  assert.deepEqual((await f.call('GET',op)).receipt,{state:'applied',response:'unknown',replayed:true});
  assert.equal((await f.call('POST',op)).receipt.state,'applied');
  assert.equal(f.writes().length,1);
});

test('api recovery keeps independent data available after revocation and rejects foreign cleanup',async t=>{
  const f=await fixture(t),op=proof();
  f.control.onWrite=()=>f.accounts({...profile,authorization:undefined});
  assert.equal((await f.call('POST',op)).receipt.state,'unconfirmed');
  await assert.rejects(f.call('GET',op),/SCOPE/);
  assert.throws(()=>reserveApi(f.data,profile)(),/RECOVERY_REQUIRED/);
  reserveApi(f.data,{accountTag:testAccountTag('free'),dataTag:testAccountTag('free-data')})();
  delete f.control.onWrite;
  f.accounts();
  assert.equal((await f.call('GET',op)).receipt.state,'applied');
  const clean={...proof(),previous:op.id,before:true,after:false};
  await assert.rejects(f.call('DELETE',clean,{},'different'),/BASELINE/);
  f.state.receipt=randomUUID();
  await assert.rejects(f.call('DELETE',{...clean,previous:f.state.receipt}),/BASELINE/);
  assert.equal(f.writes().length,1);
});

test('api recovery caught pending result cannot give a helper or independent assertion a false pass',async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode='pending';
  const {result,report}=await projectRun(f,op,[
    'try {await change(lab,request,operation)}catch{}',
    "await lab.check({label:'独立条件',actual:1,expected:1});"
  ].join('\n'));
  assert.equal(f.writes().length,1);
  assert.match(JSON.stringify(report.cases),/独立条件/);
  assert.notEqual(result.state,'passed');
  assert.equal(report.acceptance.allVerified,false);
  const {lookup}=await load('dist/code-index');
  const helper=lookup(f.service,{helper:'helpers/change.ts#change'}).matches[0];
  assert.ok(!helper.evidence.some(e=>e.state==='debug_passed'||e.state==='passed'));
});

test('api recovery project helper stops on local account removal during the baseline',async t=>{
  const f=await fixture(t);
  f.control.onRead=()=>f.accounts({...profile,authorization:undefined});
  const {result}=await projectRun(f,proof(),'await change(lab,request,operation)');
  assert.notEqual(result.state,'passed');
  assert.equal(f.writes().length,0);
  reserveApi(f.data,profile)();
});

test('api recovery holds the original scope when the environment changes during verification',async t=>{
  const f=await fixture(t),op=proof();
  const file=join(f.tests,'testlab.environments.json'),original=readFileSync(file);
  f.control.onRead=()=>{if(f.writes().length)writeFileSync(file,'{}');};
  assert.equal((await f.call('POST',op)).receipt.state,'unconfirmed');
  assert.throws(()=>reserveApi(f.data,profile)(),/RECOVERY_REQUIRED/);
  delete f.control.onRead;
  writeFileSync(file,original);
  assert.equal((await f.call('GET',op)).receipt.state,'applied');
  assert.equal(f.writes().length,1);
});

test('api recovery project helper completes a business check and guarded cleanup once after two lost responses',async t=>{
  const f=await fixture(t),op=proof();
  const cleanup={...proof(),previous:op.id,before:true,after:false};
  const {result,report}=await projectRun(f,op,[
    'await change(lab,request,operation);',
    "const read=async()=>{const r=await fetch("+JSON.stringify(f.baseURL+"state")+",{headers:{authorization:await request()}});return (await r.json()).data.enabled};",
    "await lab.check({label:'效果核实',actual:await read(),expected:true});",
    "await lab.apiMutation({label:'恢复初始状态',authorization:request,method:'DELETE',path:'/item',operation:"+JSON.stringify(cleanup)+"});",
    "await lab.check({label:'清理核实',actual:await read(),expected:false});"
  ].join('\n'));
  assert.equal(result.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.acceptance.allVerified,true);
  assert.equal(f.state.enabled,false);
  assert.deepEqual(f.writes(),[['POST','/item',op.id],['DELETE','/item',cleanup.id]]);
  const {lookup}=await load('dist/code-index');
  const helper=lookup(f.service,{helper:'helpers/change.ts#change'}).matches[0];
  assert.equal(helper.evidence[0]?.state,'debug_passed');
  assert.equal((await f.call('GET',cleanup)).receipt.state,'applied');
});

test('api recovery isolates the same operation number across project roots with shared account metadata',async t=>{
  const f=await fixture(t),op=proof();
  f.control.mode='pending';
  await f.call('POST',op);
  const other=join(f.tests,'peer');
  mkdirSync(other);
  writeFileSync(join(other,'playwright.config.ts'),'export default {}');
  const s=new Runs(other,f.data);
  const [client,socket]=duplexPair();
  t.after(()=>{client.destroy();socket.destroy();s.db.close();});
  cpSync(accountFile(f.service),accountFile(s));
  cpSync(join(f.tests,'testlab.environments.json'),join(other,'testlab.environments.json'));
  serveClient(socket,s);
  const rpc=async(method,params)=>{
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  };
  await rpc('initialize');
  Object.assign(f.state,{phase:'done',enabled:true});
  const peer=await rpc('tools/call',{name:'http_request',arguments:{path:op.readPath,account:'main',authenticated:true,operation:op,environment:'fixture'},
    _meta:{'dolina/sourceConversation':'owner','dolina/environmentDigest':f.binding}});
  assert.match(peer.content[0].text,/CONFLICT/);
  assert.throws(()=>reserveApi(f.data,profile)(),/WRITE_RECOVERY_REQUIRED/);
  assert.equal((await f.call('GET',op)).receipt.state,'applied');
  assert.equal(f.writes().length,1);
});
