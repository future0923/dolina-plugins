import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,mkdirSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {classifyBuild,history,knownIssue,rememberBuild} from '../packages/plugin/dist/build-history.mjs';
import {detectXcodeTool,schemesFor} from '../packages/plugin/dist/xcode-tools.mjs';
import {repair} from '../packages/plugin/dist/environment.mjs';
import {accountFile,accountFor,httpRequest,environmentSummary} from '../packages/plugin/dist/http.mjs';
import {iosPlan} from '../packages/plugin/dist/ios-build.mjs';
import {signingIdentity} from '../packages/plugin/dist/signing.mjs';
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'testlab-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir};
}

test('project notes are bounded by project, team, checkout, toolchain, recipe, destination and time',t=>{
  const service=setup(t);
  const spec={repository:'/repo',commit:'a',scheme:'Sample',command:['private-build-command']};
  const code=classifyBuild("ld: building for 'iOS-simulator', but linking in object file built for 'iOS'");
  assert.equal(code,'simulator_sdk');
  const hit=(s=service,b=spec,target='simulator',v='x')=>knownIssue(s,b,target,v);
  rememberBuild(service,spec,'simulator','x',code);
  rememberBuild(service,spec,'simulator','x',code);
  assert.ok(hit());
  assert.equal(history(service,'/repo','a','x')[0].count,2);
  assert.equal(hit(setup(t)),undefined);
  assert.equal(hit({...service,team:{scope:'b'}}),undefined);
  for(const field of ['commit','repository','scheme','command'])assert.equal(hit(service,{...spec,[field]:'b'}),undefined);
  assert.equal(hit(service,spec,'iphone'),undefined);
  assert.equal(hit(service,spec,'simulator','y'),undefined);
  const file=join(service.dir,readdirSync(service.dir)[0]);
  const text=readFileSync(file,'utf8');
  assert.doesNotMatch(text,/private-build-command|\/repo/);
  writeFileSync(file,JSON.stringify([{...JSON.parse(text)[0],at:Date.now()-86400001}]));
  assert.equal(hit(),undefined);
  rememberBuild(service,spec,'simulator','x','installed');
  assert.equal(hit(),undefined);
  assert.equal(history(service,'/repo','a','x')[0].code,'installed');
  assert.equal(classifyBuild('No profiles for application'),'signing');
  assert.equal(classifyBuild('ld: symbol(s) not found for architecture x86_64'),'linker');
  assert.equal(classifyBuild('timed out'),undefined);
  assert.equal(signingIdentity('unknown',()=>assert.fail()),'unknown');
});

test('optional XcodeBuildMCP requires user action, detects CLI and falls back on incompatible output',async t=>{
  const s=setup(t);
  assert.throws(()=>repair(s,{id:'xcodebuildmcp',action:'start'},false),/用户/);
  assert.equal(await detectXcodeTool(s,[]),null);
  const path=join(s.dir,'tool');
  writeFileSync(path,'#!/bin/sh\necho 2.7.0\n',{mode:0o700});
  const tool=await detectXcodeTool(s,[path]);
  assert.equal(tool.version,'2.7.0');
  const result=await schemesFor('App.xcworkspace',tool,async bin=>bin===path?'bad':'{"workspace":{"schemes":["App"]}}');
  assert.equal(result.provider,'xcodebuild');
  assert.deepEqual(result.schemes,['App']);
});
test('build plans keep the signed device and the simulator destinations separate',async t=>{
  const {dir}=setup(t);
  mkdirSync(join(dir,'Sample.xcodeproj'));
  for(const physical of [false,true]){
    const run=async (_,args)=>args.includes('-list')?'{"project":{"schemes":["Sample"]}}':JSON.stringify([{buildSettings:{
      WRAPPER_EXTENSION:'app',FULL_PRODUCT_NAME:'Sample.app',PRODUCT_BUNDLE_IDENTIFIER:'org.example.sample',
      TARGET_BUILD_DIR:join(dir,'out'),PLATFORM_NAME:physical?'iphoneos':'iphonesimulator'}}]);
    const plan=await iosPlan(dir,{physical},'device',null,run,join);
    assert.equal(plan.command.includes('CODE_SIGNING_ALLOWED=NO'),!physical);
    assert.ok(plan.command.includes(physical?'platform=iOS,id=device':'platform=iOS Simulator,id=device'));
  }
});
test('test account is scoped to the environment, directory and local principal, responses redact secrets',async t=>{
  const s=setup(t);
  const server=createServer((req,res)=>res.end(JSON.stringify({echo:req.headers.authorization,token:'secret'})));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const baseURL='http://127.0.0.1:'+server.address().port+'/api';
  const config=JSON.stringify({qa:{baseURL}});
  const binding=createHash('sha256').update(config).digest('hex');
  writeFileSync(join(s.dir,'testlab.environments.json'),config);
  writeFileSync(accountFile(s),JSON.stringify({qa:{baseURL,authorization:'Bearer private',fixtures:{key:'sensitive'}}}),{mode:0o600});
  assert.doesNotMatch(JSON.stringify(await environmentSummary(s.dir,s)),/private|sensitive/);
  assert.equal(accountFor({...s,team:{scope:'other'}},'qa'),undefined);
  assert.equal(accountFor(s,'qa',baseURL+'/wrong'),undefined);
  const account=accountFor(s,'qa',baseURL);
  const args={environment:'qa',method:'POST',body:{demo:true},path:'/data',authenticated:true};
  await assert.rejects(httpRequest(s.dir,args,'wrong',account),/已变化/);
  await assert.rejects(httpRequest(s.dir,{...args,path:'/../other'},binding,account),/超出/);
  const response=await httpRequest(s.dir,args,binding,account);
  assert.equal(response.status,200);
  assert.doesNotMatch(response.body,/private|secret/);
  chmodSync(accountFile(s),0o644);
  assert.equal(accountFor(s,'qa'),undefined);
});

test('HTTP account aliases select only their own environment and do not expose credentials',async t=>{
  const s=setup(t);
  const calls=[];
  const server=createServer((req,res)=>{calls.push(req.headers.authorization);res.end(req.headers.authorization);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const baseURL='http://127.0.0.1:'+server.address().port+'/api';
  const config=JSON.stringify({qa:{baseURL}});
  const binding=createHash('sha256').update(config).digest('hex');
  writeFileSync(join(s.dir,'testlab.environments.json'),config);
  const profiles={alpha:{authorization:'Bearer firstSecret'},beta:{authorization:'Bearer otherSecret'}};
  writeFileSync(accountFile(s),JSON.stringify({qa:{baseURL,profiles}}),{mode:0o600});
  const summary=await environmentSummary(s.dir,s);
  assert.deepEqual(summary.accounts[0].profiles.map(a=>a.alias),['alpha','beta']);
  assert.doesNotMatch(JSON.stringify(summary),/Secret/);
  for(const name of ['alpha','beta','unknown','constructor']) {
    const account=accountFor(s,'qa',baseURL,name);
    const request=httpRequest(s.dir,{environment:'qa',path:'/test',authenticated:true,account:name},binding,account);
    if(!Object.hasOwn(profiles,name))await assert.rejects(request,/AUTH_REQUIRED/);
    else assert.doesNotMatch((await request).body,/Secret/);
  }
  assert.deepEqual(calls,['Bearer firstSecret','Bearer otherSecret']);
  assert.equal(accountFor(s,'other',baseURL,'alpha'),undefined);
  assert.equal(accountFor(s,'qa',baseURL+'/other','beta'),undefined);
});
