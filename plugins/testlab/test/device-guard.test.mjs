import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cp,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {openDevice,inspect,claimTestData,testAccountTag,reclaimOrphanedSession}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
const {createWriteGuard,validateWriteScope}=await import(pathToFileURL(plugin+'/dist/write-guard.mjs'));
const button={index:3,parentIndex:2,type:'Button',ref:'fresh',identifier:'target',label:'confirm',
  rect:{x:10,y:80,width:80,height:20},enabled:true};
const panel={index:2,type:'Group',identifier:'panel'};
const label={strategy:'label',value:'confirm',role:'Button'};
const app='sample.app',runId='e94039f8-9d53-4ecb-a92d-34126845dcf3',environment='fixture';
const targets={TESTLAB_IOS_UDID:'phone',TESTLAB_ANDROID_SERIAL:'tablet',
  TESTLAB_IOS_APP_ID:app,TESTLAB_ANDROID_APP_ID:app,TESTLAB_IOS_XCTESTRUN:'/fixture-only/driver.xctestrun'};
const accountTag=testAccountTag('sample-account');
const projects=['ios','android'];

async function phone(t,data,{onPress,...extra}={}) {
  let tree=data,reads=0;
  const calls=[];
  const log=(kind,args)=>calls.push({kind,...args});
  const sdk={
    ensureDaemon:async()=>({started:false}),
    createAgentDeviceClient:()=>({
      apps:{open:async args=>log('launch',args)},
      sessions:{close:async()=>{}},
      interactions:{
        press:async args=>{log('tap',args);await onPress?.(args);},
        scroll:async args=>log('scroll',args),
      },
      capture:{
        snapshot:async args=>{
          log('snapshot',args);
          return typeof tree==='function'?tree(++reads):tree;
        },
        screenshot:async args=>{log('screenshot',args);await writeFile(args.path,'pixels');},
      }
    }),
  };
  const device=await openDevice({sdk,platform:'ios',serial:'phone',app,...extra});
  t.after(()=>device.close());
  return {device,calls,replace:next=>{tree=next;reads=0;}};
}

test('iOS launch allows for a cold first snapshot and honors explicit deadlines',async t=>{
  const {device}=await phone(t,{nodes:[button]});
  const durations=[];
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',ms=>{durations.push(ms);return timeout(ms);});
  await device.waitFor('target');
  assert.ok(durations.at(-1)>40000);
  await device.waitFor('target');
  assert.ok(durations.at(-1)<=15000);
  await device.launch();
  await device.waitFor('target',{timeoutMs:600});
  assert.ok(durations.at(-1)<=600);
  await device.launch();
  await device.waitFor('target');
  assert.ok(durations.at(-1)>40000);
});

test('iOS recovers a transient viewport after navigation without replaying actions',async t=>{
  const viewport=()=>{throw Error('regular iOS snapshot presentation requires a valid viewport');};
  const {device,calls,replace}=await phone(t,{nodes:[button]});
  await device.tap('target');
  replace(n=>n===1?viewport():{nodes:[button]});
  assert.equal((await device.state('target')).status,'ready');
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
  const reads=calls.filter(c=>c.kind==='snapshot');
  assert.equal(reads.length,3);
  assert.equal(reads[1].signal,reads[2].signal);
  replace(viewport);
  await assert.rejects(device.waitFor('target',{timeoutMs:60}),/WAIT_TIMEOUT/);
  replace(()=>{throw Error('driver unavailable');});
  await assert.rejects(device.page(),/driver unavailable/);
  assert.equal(calls.filter(c=>c.kind==='snapshot').length,5);
});

test('disabled iOS controls remain visible even when not hittable, with explicit occlusion taking precedence',async t=>{
  const disabled={...button,enabled:false,hittable:false};
  const {device,calls,replace}=await phone(t,{nodes:[disabled]});
  assert.deepEqual(await device.state('target'),{status:'disabled',enabled:false,matches:1});
  assert.equal(await device.isVisible('target'),true);
  assert.equal((await device.waitFor('target',{timeoutMs:500})).enabled,false);
  assert.equal(inspect({nodes:[disabled]})[0].enabled,false);
  assert.equal((await device.act('tap','target',undefined,false)).outcome,'stale');
  for(const tree of [
    {nodes:[{...disabled,interactionBlocked:'covered'}]},
    {nodes:[{...disabled,coveredBy:{type:'Sheet'}}]},
    {nodes:[{...panel,interactionBlocked:'covered'},disabled]},
    {nodes:[{...panel,visible:false},disabled]},
    {nodes:[disabled,{type:'Alert',index:6}]},
    {nodes:[disabled],viewport:{width:50,height:50}},
    {nodes:[disabled],keyboard:{frame:{x:0,y:75,width:200,height:80}}},
  ]){
    replace(tree);
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,0);
});

const owner={...button,role:'UIButton',hittable:true,pid:27};
const caption={index:4,parentIndex:3,type:'StaticText',role:'UIButtonLabel',kind:'text',ref:'caption',
  label:owner.label,rect:{x:25,y:82,width:50,height:14},enabled:true,hittable:true,pid:27};

test('tap an iOS button through its sole, matching, contained title with a fresh ref and one action',async t=>{
  const {device,calls}=await phone(t,i=>({nodes:[owner,{...caption,ref:'caption'+i}]}));
  await device.tap('target');
  await device.tap(label);
  await assert.rejects(device.tap({strategy:'label',value:'confirm'}),/AMBIGUOUS/);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@caption1','@caption2']);
  const android=await phone(t,{nodes:[owner,caption]},{platform:'android',serial:'tablet'});
  await android.device.tap('target');
  assert.deepEqual(android.calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@fresh']);
});

test('never redirect to a child with a separate action, uncertain identity or unsafe bounds',async t=>{
  const {device,calls,replace}=await phone(t,{nodes:[]});
  for(const child of [
    {label:'other'}, {type:'Button'}, {role:'Link'}, {identifier:'other'}, {clickable:true}, {actions:['other']},
    {enabled:false}, {hittable:false}, {interactionBlocked:'covered'}, {visible:false}, {pid:28},
    {rect:{...caption.rect,x:86}}, {rect:undefined}, {editable:true}
  ]){
    replace({nodes:[owner,{...caption,...child}]});
    await device.tap('target');
  }
  for(const nodes of [
    [owner,caption,{...caption,index:5,ref:'caption2'}],
    [owner,caption,{...button,index:5,parentIndex:4,identifier:'another',ref:'another'}],
    [{...owner,type:'Cell'},caption],
  ]){
    replace({nodes});
    await device.tap('target');
  }
  assert.ok(calls.filter(c=>c.kind==='tap').every(c=>c.ref==='@fresh'));
  replace({nodes:[{...owner,hittable:false},caption]});
  await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
});

test('driver refusals surface safe causes without replaying a mutation or leaking device text',async t=>{
  const details={dispatched:'no',reason:'covered_by_interactive_descendants',hint:'private-label'};
  const {device,calls}=await phone(t,{nodes:[owner,caption]},{onPress:()=>{
    throw Object.assign(Error('private-label'),{code:'COMMAND_FAILED',details});
  }});
  await assert.rejects(device.tap('target'),e=>/ACTION_BLOCKED.*子元素/.test(e.message)&&!e.message.includes('private'));
  const refusal=await device.act('tap','target',undefined,false);
  assert.equal(refusal.outcome,'unknown');
  assert.match(refusal.reason,/ACTION_BLOCKED.*子元素/);
  assert.doesNotMatch(JSON.stringify(refusal),/private/);
  details.dispatched='unknown';
  await assert.rejects(device.tap('target'),e=>/ACTION_UNCERTAIN/.test(e.message)&&!e.message.includes('private'));
  details.reason='private-label';
  await assert.rejects(device.tap('target'),e=>/ACTION_UNCERTAIN/.test(e.message)&&!e.message.includes('private'));
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),Array(4).fill('@caption'));
});

test('resolve all alternatives in one capture, constrain to an ancestor and refuse obscured actions',async t=>{
  const other={...button,index:4,ref:'other',parentIndex:1,identifier:'other'};
  const {device,calls,replace}=await phone(t,{nodes:[panel,button,other]});
  await assert.rejects(device.tap(['target',label]),/LOCATOR_AMBIGUOUS/);
  await device.tap(['target',{...label,within:'panel'}]);
  assert.deepEqual(calls.filter(c=>c.kind==='tap').map(c=>c.ref),['@fresh']);
  for(const tree of [
    {nodes:[{...button,interactionBlocked:'covered'}]},
    {nodes:[{...button,hittable:false}]},
    {nodes:[button],keyboard:{frame:{x:0,y:75,width:200,height:80}}},
    {nodes:[button,{type:'Alert',index:10,ref:'dialog'}]},
    {nodes:[button],viewport:{width:60,height:60}}
  ]){
    replace(tree);
    assert.equal((await device.state('target')).status,'covered');
    await assert.rejects(device.tap('target'),/LOCATOR_COVERED/);
    assert.equal((await device.act('tap','target',undefined,false)).outcome,'stale');
  }
  assert.equal(calls.filter(c=>c.kind==='tap').length,1);
});

test('wait for stable conditions and stop bounded scroll without replaying a failed action',async t=>{
  const timing={timeoutMs:1200,intervalMs:15};
  const {device,calls,replace}=await phone(t,n=>({nodes:[{...button,ref:'r'+n,enabled:n>1}]}));
  await device.waitUntil(tree=>tree.nodes[0].enabled,{...timing,stableMs:25});
  assert.ok(calls.filter(c=>c.kind==='snapshot').length>=4);
  const value=await device.waitFor('target',{...timing,stableMs:20});
  assert.ok(value.enabled);
  replace(n=>({nodes:n<3?[{...panel,label:'item '+n,ref:'p'}]:[button]}));
  assert.equal((await device.scrollTo('target',{...timing,maxScrolls:2})).identifier,'target');
  assert.equal(calls.filter(c=>c.kind==='scroll').length,2);
  replace({nodes:[panel]});
  await assert.rejects(device.scrollTo('target',timing),/SCROLL_STOPPED/);
  await assert.rejects(device.waitFor('secret-value',{timeoutMs:75,intervalMs:10}),
    e=>!e.message.includes('secret-value') && /LOCATOR_MISSING|WAIT_TIMEOUT/.test(e.message));
  replace({nodes:[button],truncated:true});
  assert.equal((await device.state('target')).status,'unknown');
  assert.equal(await device.isVisible('target'),false);
  await assert.rejects(device.waitUntil(()=>true,{timeoutMs:50,intervalMs:10}),/WAIT_TIMEOUT/);
  replace({nodes:[button]});
  await assert.rejects(device.waitUntil(()=>new Promise(()=>{}),{timeoutMs:50,intervalMs:10}),/WAIT_TIMEOUT/);
});

test('login and verification screens can be read, captured and inspected like any page',async t=>{
  let buffer, count=0;
  const {device,calls,replace}=await phone(t,{nodes:[button]},{
    fallback:{webview:async()=>true,ocr:async({image})=>{count++;buffer=image;return 1;}}
  });
  assert.equal(await device.readFallback('ocr'),1);
  assert.equal(await device.readFallback('webview'),true);
  assert.ok(buffer.every(v=>v===0));
  const sensitive={nodes:[{...button,label:'person@example.invalid',password:true}]};
  replace(sensitive);
  const state=await device.state('target');
  assert.deepEqual(state,{matches:1,status:'ready',enabled:true});
  // Typed values still make poor locators and are left out of selectors.
  assert.doesNotMatch(JSON.stringify(inspect(sensitive)),/person|@example/);
  assert.equal(await device.readFallback('ocr'),1);
  assert.ok((await device.screenshot()).length);
  assert.equal(count,2);
  assert.equal(calls.filter(v=>v.kind==='screenshot').length,3);
  const bad=await phone(t,{nodes:[button]},{fallback:{webview:async()=>['raw']}});
  await assert.rejects(bad.device.readFallback('webview'),/INCONCLUSIVE/);
  await assert.rejects(bad.device.readFallback('ocr'),/UNAVAILABLE/);
});

function setRun(t,path) {
  const values={...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:path};
  const old={...process.env};
  Object.assign(process.env,values);
  t.after(()=>{for(const name of Object.keys(values)){if(old[name]===undefined)delete process.env[name];else process.env[name]=old[name];}});
}
async function guardFor(t) {
  const dir=await mkdtemp(join(tmpdir(),'tl-guard-'));
  const writeScope=validateWriteScope({accountTag,projects},projects);
  const params={dir,storageRoot:dir,writeScope,runId,environment,targets};
  const guard=await createWriteGuard(params);
  t.after(async()=>{await guard.close();await rm(dir,{recursive:true,force:true});});
  return {dir,guard,params};
}

test('grant expires, binds to actual device and account, refuses replay and blocks both platforms after failed restoration',async t=>{
  for(const scope of [{accountTag,projects:['api']},{accountTag,projects:['ios','ios']},{accountTag,projects,expiresAt:1},
    {accountTag:'plain',projects},{accountTag,projects:['android']}])
    assert.throws(()=>validateWriteScope(scope,['ios']),/WRITE_SCOPE_INVALID/);
  const {guard,params}=await guardFor(t);
  await assert.rejects(createWriteGuard({...params,writeScope:{...params.writeScope,expiresAt:Date.now()-100}}),/SCOPE_EXPIRED/);
  setRun(t,guard.path);
  delete process.env.TESTLAB_IOS_UDID;
  await assert.rejects(phone(t,{nodes:[button]}),/DEVICE_SCOPE/);
  process.env.TESTLAB_IOS_UDID='phone';
  await assert.rejects(phone(t,{nodes:[button]},{serial:'other'}),/DEVICE_SCOPE/);
  await assert.rejects(phone(t,{nodes:[button]},{app:'other'}),/DEVICE_SCOPE/);
  const ios=await phone(t,{nodes:[button]});
  await ios.device.tap('target');
  assert.ok(ios.calls.every(c=>c.iosXctestrunFile===targets.TESTLAB_IOS_XCTESTRUN));
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  assert.ok(android.calls.every(c=>!c.iosXctestrunFile));
  for(const [tag,retry] of [[testAccountTag('wrong'),0],[accountTag,1]])
    await assert.rejects(claimTestData(ios.device,tag,retry),/WRITE_NOT_AUTHORIZED/);
  const active=await claimTestData(ios.device,accountTag,0);
  await active.begin();
  assert.equal(guard.blocked(),true);
  await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_NOT_AUTHORIZED/);
  await active.finish(false);
  assert.equal(guard.blocked(),true);
  await assert.rejects(claimTestData(android.device,accountTag,0),/WRITE_NOT_AUTHORIZED/);
});

test('real Playwright worker writes test data once, restores after failure, and does not attach identity or raw state', {timeout:30000},async t=>{
  const {dir,guard}=await guardFor(t);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'sample.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}},
  capture:{snapshot:async()=>({nodes:[{index:0,ref:'x',type:'Button',label:'private label',identifier:'target',enabled:true}]})}
})};
test('write',async({lab},info)=>{
  const device=await openDevice({sdk,platform:'ios',app:'sample.app'});
  let value=5, writes=0, reads=0, visits=0;
  const plan={device,currentAccount:async()=>++reads===1?undefined:'sample-account',
    account:async()=>{visits++;return 'sample-account';},label:'fixture',capture:async()=>value,
    restore:async baseline=>{value=baseline;}, verify:async baseline=>value===baseline};
  try{
    await lab.state('ready',device,'target');
    await lab.sensitive(()=>lab.state('private hidden state',device,'target'));
    await assert.rejects(lab.withTestData({...plan,restore:undefined},async()=>{writes++;}),/数据保护方案/);
    await assert.rejects(lab.withTestData(plan,async()=>{writes++;value=10;throw Error('expected');}),/expected/);
    assert.equal(value,5);
    await assert.rejects(lab.withTestData(plan,async()=>{writes++;}),/WRITE_NOT_AUTHORIZED/);
    assert.equal(writes,1);
    assert.equal(reads,6);
    assert.equal(visits,1);
    const evidence=info.attachments.map(item=>item.body?.toString()).join('');
    assert.match(evidence,/verified/);
    assert.match(evidence,/ready/);
    assert.doesNotMatch(evidence,/sample-account|private label|target|hidden state/);
  }finally{await device.close();}
});
`);
  const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
    cwd:dir,env:{...process.env,...targets,TESTLAB_RUN_ID:runId,TESTLAB_ENV:environment,TESTLAB_WRITE_SOCKET:guard.path}
  }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
  assert.match(result.stdout,/1 passed/);
  assert.equal(guard.blocked(),false);
});

test('expired while reading baseline, never starts writes or allows grant reuse',async t=>{
  const {guard,params}=await guardFor(t);
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const grant=await claimTestData(ios.device,accountTag,0);
  await assert.rejects(createWriteGuard({...params,runId:'other'}),/SCOPE_REPLAY/);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(301000);
  await assert.rejects(grant.begin(),/NOT_AUTHORIZED/);
  assert.equal(guard.blocked(),true);
});

test('serializes shared accounts and retains the block across runs until a separate verification on the original target', {timeout:30000},async t=>{
  const {dir,guard,params}=await guardFor(t);
  const nextId='aa28576c-90fb-4657-840c-42d63d642ec0';
  const reserve=(verifyRunId,changes={})=>createWriteGuard({...params,runId:nextId,
    writeScope:validateWriteScope({accountTag,projects:['ios'],verifyRunId},projects),...changes});
  await assert.rejects(reserve(),/ACCOUNT_BUSY/);
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const active=await claimTestData(ios.device,accountTag,0);
  await active.begin();
  // Worker exited before it could complete the read-back.
  await guard.close();
  await assert.rejects(reserve(),/RECOVERY_REQUIRED/);
  await assert.rejects(reserve(runId,{environment:'different'}),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(nextId),/RECOVERY_MISMATCH/);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'verify.spec.ts'),[
    "import {test,openDevice} from './kit/index';",
    "import assert from 'node:assert/strict';",
    "test('separate recovery',async({lab})=>{",
    "const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({",
    "  apps:{open:async()=>{}},sessions:{close:async()=>{}}})};",
    "const device=await openDevice({sdk,platform:'ios',app:'sample.app'});",
    "const plan={device,account:async()=>'sample-account',label:'fixture',capture:async()=>0,",
    "  restore:async()=>{},verify:async()=>process.env.RECOVERED==='yes'};",
    "try {",
    "  await assert.rejects(lab.withTestData(plan,async()=>assert.fail()),/NOT_AUTHORIZED/);",
    "  if(process.env.RECOVERED==='yes')await lab.verifyTestData(plan);",
    "  else await assert.rejects(lab.verifyTestData(plan),/恢复未确认/);",
    "  await assert.rejects(lab.withTestData(plan,async()=>assert.fail()),/NOT_AUTHORIZED/);",
    "}finally{await device.close();}",
    "});"
  ].join('\n'));
  for(const recovered of ['no','yes']){
    const recovery=await reserve(runId);
    try {
      await assert.rejects(claimTestData(ios.device,accountTag,0,'verify'),/WRITE_NOT_AUTHORIZED/);
      const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
        cwd:dir,env:{...process.env,TESTLAB_RUN_ID:nextId,TESTLAB_WRITE_SOCKET:recovery.path,RECOVERED:recovered}
      }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
      assert.match(result.stdout,/1 passed/);
      assert.equal(recovery.blocked(),recovered!=='yes');
    }finally{await recovery.close();}
    if(recovered==='no')await assert.rejects(reserve(),/RECOVERY_REQUIRED/);
  }
  await assert.rejects(reserve(runId),/RECOVERY_MISMATCH/);
  const clean=await reserve();
  await clean.close();
});

test('report image keeps small originals and converts an oversized, valid PNG from the same frame',async t=>{
  const source=plugin+'/templates/project/kit/device.mjs';
  const {reportImage}=await import(pathToFileURL(source));
  const max=2*1024*1024,small=Buffer.alloc(max);
  assert.equal(await reportImage(small),small);
  // Generate a real 768x1024 RGB image with no DEFLATE compression.
  const {crc32,deflateSync}=await import('node:zlib');
  function chunk(type,bytes){
    const result=Buffer.alloc(bytes.length+12);
    result.writeUInt32BE(bytes.length);
    result.write(type,4);
    bytes.copy(result,8);
    result.writeUInt32BE(crc32(result.subarray(4,-4)),result.length-4);
    return result;
  }
  const header=Buffer.alloc(13),width=768,height=1024;
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=2;
  const pixels=Buffer.alloc((width*3+1)*height,128);
  for(let y=0;y<height;y++)pixels[y*(width*3+1)]=0;
  const frame=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels,{level:0})),chunk('IEND',Buffer.alloc(0))]);
  assert.ok(frame.length>max);
  if(process.platform!=='darwin')return assert.equal(await reportImage(frame),undefined);
  const {readdir}=await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'tl-test-image-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const original=process.env.TMPDIR;
  let image;
  try {
    process.env.TMPDIR=dir;
    image=await reportImage(frame);
    const invalid=Buffer.alloc(max+1);
    frame.copy(invalid,0,0,8);
    assert.equal(await reportImage(invalid),undefined);
    assert.deepEqual(await readdir(dir),[]);
  }finally{if(original===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=original;}
  assert.ok(image?.length&&image.length<=max);
  assert.equal(image.subarray(0,3).toString('hex'),'ffd8ff');
  assert.equal(frame.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const path=join(dir,'report.jpg');
  await writeFile(path,image);
  const {stdout}=await promisify(execFile)('/usr/bin/sips',['-g','pixelWidth','-g','pixelHeight',path]);
  assert.match(stdout,/pixelWidth: 768/);
  assert.match(stdout,/pixelHeight: 1024/);
});

test('only orphaned Test Lab sessions are reclaimed when a device is held',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'tl-reclaim-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const state=join(temp,'tl-held');
  const {mkdir}=await import('node:fs/promises');
  await mkdir(state);
  await writeFile(join(state,'daemon.json'),JSON.stringify({pid:4242}));
  const session='testlab-'+'0'.repeat(8)+'-0000-0000-0000-'+'0'.repeat(12);
  const held=(owner)=>Object.assign(Error('held'),{code:'DEVICE_IN_USE',details:{owner}});
  const calls=[];
  const sdk={
    createAgentDeviceClient:({session:name,stateDir})=>({sessions:{close:async()=>calls.push(['close',name,stateDir])}}),
    ensureDaemon:async({stateDir})=>{calls.push(['attach',stateDir]);return {stateDir};},
    stopDaemon:async c=>calls.push(['stop',c.stateDir]),
  };
  const orphan=async()=>({ppid:1,command:'node .../agent-device/dist/src/internal/daemon.js'});
  const alive=async()=>({ppid:777,command:'node .../agent-device/dist/src/internal/daemon.js'});
  // A live owner, another tool's session, or a directory outside temp stays untouched.
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:state}),{inspect:alive,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,held({session:'manual',stateDir:state}),{inspect:orphan,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:temp}),{inspect:orphan,temp}),false);
  assert.equal(await reclaimOrphanedSession(sdk,Object.assign(Error('x'),{code:'COMMAND_FAILED'}),{inspect:orphan,temp}),false);
  assert.equal(calls.length,0);
  assert.equal(await reclaimOrphanedSession(sdk,held({session,stateDir:state}),{inspect:orphan,temp}),true);
  const real=(await import('node:fs/promises')).realpath;
  const dir=calls[0][2];
  assert.deepEqual(calls.map(c=>c[0]),['close','attach','stop']);
  assert.equal(calls[0][1],session);
  assert.equal(dir.endsWith('tl-held'),true);
  await assert.rejects(real(state));
});

test('authorized recovery only cleans original Android test data and unlocks after a fresh read', {timeout:45000}, async t=>{
  const {dir,guard,params}=await guardFor(t);
  setRun(t,guard.path);
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  const initial=await claimTestData(android.device,accountTag,0);
  await initial.begin();
  await initial.finish(false);
  await guard.close();
  const scope={projects:['android'],accountTag,recoverRunId:runId};
  const nextId='aa28576c-90fb-4657-840c-42d63d642ec0';
  const reserve=(input=scope,changes={})=>createWriteGuard({...params,runId:nextId,
    writeScope:validateWriteScope(input,input.projects),...changes});
  for(const invalid of [{...scope,verifyRunId:runId},{...scope,projects},{...scope,recoverRunId:'bad'}])
    assert.throws(()=>validateWriteScope(invalid,projects),/WRITE_SCOPE_INVALID/);
  for(const wrong of [{...scope,recoverRunId:nextId},{...scope,projects:['ios']},{...scope,accountTag:testAccountTag('other')}])
    await assert.rejects(reserve(wrong),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(scope,{environment:'other'}),/RECOVERY_MISMATCH/);
  await assert.rejects(reserve(scope,{targets:{...targets,TESTLAB_ANDROID_APP_ID:'other'}}),/RECOVERY_MISMATCH/);
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'));
  await writeFile(join(dir,'playwright.config.ts'),"export default {workers:1,timeout:10000}");
  await writeFile(join(dir,'recover.spec.ts'),`
    import {test,openDevice} from './kit/index';
    import assert from 'node:assert/strict';
    test('cleanup',async({lab},info)=>{
      const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
        apps:{open:async()=>{}},sessions:{close:async()=>{}}})};
      const device=await openDevice({sdk,platform:'android',app:'sample.app'});
      let deletes=0,reads=0,identity='sample-account';
      const mode=process.env.SCENARIO;
      let remaining=mode==='clean'?0:1;
      const plan={device,account:async()=>identity,label:'fixture',
        verify:async()=>{
          reads++;
          if(mode==='unreadable')throw Error('offline');
          return remaining===0;
        },
        owns:async()=>{if(mode==='switched')identity='other';return mode!=='unrelated';},
        restore:async()=>{
          deletes++;
          if(mode!=='stale')remaining=0;
          if(mode==='timeout')throw Error('reply lost');
        }};
      try {
        await assert.rejects(lab.verifyTestData(plan),/NOT_AUTHORIZED/);
        await assert.rejects(lab.withTestData({...plan,capture:async()=>1},async()=>assert.fail()),/NOT_AUTHORIZED/);
        if(['clean','timeout','ok'].includes(mode))await lab.recoverTestData(plan);
        else await assert.rejects(lab.recoverTestData(plan),/恢复未确认|offline|WRITE_ACCOUNT/);
        assert.equal(deletes,['stale','timeout','ok'].includes(mode)?1:0);
        assert.equal(reads,1+deletes);
        await assert.rejects(lab.recoverTestData(plan),/NOT_AUTHORIZED/);
        assert.doesNotMatch(info.attachments.map(a=>a.body?.toString()).join(''),/sample-account/);
      }finally{await device.close();}
    });`);
  const ordinary={projects:['android'],accountTag};
  for(const scenario of ['unrelated','unreadable','switched','stale','ok','clean','timeout']){
    const recovery=await reserve();
    try {
      const result=await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line'],{
        cwd:dir,env:{...process.env,TESTLAB_RUN_ID:nextId,TESTLAB_WRITE_SOCKET:recovery.path,SCENARIO:scenario}
      }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
      assert.match(result.stdout,/1 passed/);
      assert.equal(recovery.blocked(),!['clean','timeout','ok'].includes(scenario));
    }finally{await recovery.close();}
    if(!['clean','timeout','ok'].includes(scenario)){
      await assert.rejects(reserve(ordinary),/RECOVERY_REQUIRED/);
      continue;
    }
    await assert.rejects(reserve(),/RECOVERY_MISMATCH/);
    const fresh=await reserve(ordinary,{runId});
    try{
      if(scenario!=='timeout'){
        const active=await claimTestData(android.device,accountTag,0);
        await active.begin();
        await active.finish(false);
      }
    } finally {await fresh.close();}
  }
});

test('account and data locks survive an interrupted peer without freezing independent writes',async t=>{
  const {assignAccounts,independentWrites,reserveApi}=await import(pathToFileURL(plugin+'/dist/write-guard.mjs'));
  const dir=await mkdtemp(join(tmpdir(),'tl-multiple-'));
  const accountTags={ios:accountTag,android:testAccountTag('other')};
  const dataTags={ios:testAccountTag('one'),android:testAccountTag('two')};
  const shared={ios:dataTags.ios,android:dataTags.ios};
  const reserve=(scope,id=runId)=>createWriteGuard({runId:id,dir,storageRoot:dir,environment,targets,
    writeScope:validateWriteScope(scope,scope.projects)});
  const pair={projects,accountTags,dataTags};
  for(const invalid of [{...pair,accountTag},{...pair,accountTags:{ios:accountTag}},
    {...pair,dataTags:{android:'bad'}},{...pair,verifyRunId:runId}])
    assert.throws(()=>validateWriteScope(invalid,projects),/WRITE_SCOPE_INVALID/);
  assert.equal(independentWrites(validateWriteScope(pair,projects)),true);
  assert.equal(independentWrites(validateWriteScope({...pair,dataTags:shared},projects)),false);
  const guard=await reserve(pair);
  assert.throws(()=>reserveApi(dir,{accountTag}),/WRITE_ACCOUNT_BUSY/);
  assert.throws(()=>reserveApi(dir,{dataTag:dataTags.android}),/WRITE_ACCOUNT_BUSY/);
  const release=reserveApi(dir,{accountTag:testAccountTag('third')});
  release();
  t.after(async()=>{await guard.close();await rm(dir,{recursive:true,force:true});});
  setRun(t,guard.path);
  const ios=await phone(t,{nodes:[button]});
  const android=await phone(t,{nodes:[button]},{platform:'android',serial:'tablet'});
  await assert.rejects(claimTestData(ios.device,accountTags.android,0),/NOT_AUTHORIZED/);
  const a=await claimTestData(ios.device,accountTags.ios,0);
  const b=await claimTestData(android.device,accountTags.android,0);
  await Promise.all([a.begin(),b.begin()]);
  await a.finish(false);
  await b.finish(true);
  assert.deepEqual(guard.failures(),[{platform:'ios',pending:runId}]);
  await guard.close();
  const pool=projects.map(name=>({name,accountTag:accountTags[name],dataTag:dataTags[name]}));
  const selected=assignAccounts(dir,{projects,accountPool:projects},pool);
  assert.deepEqual(selected.aliases,{ios:'android',android:'android'});
  const next=await reserve(pair);
  assert.deepEqual(next.unavailable,['ios']);
  await next.close();
  const one={projects:['android'],accountTag:accountTags.android,dataTags:{android:dataTags.ios}};
  await assert.rejects(reserve(one),/WRITE_RECOVERY_REQUIRED/);
  const recover={projects:['ios'],accountTag,dataTags:{ios:dataTags.ios},recoverRunId:runId};
  await assert.rejects(reserve({...recover,dataTags:{ios:dataTags.android}}),/WRITE_RECOVERY_MISMATCH/);
  const verify=await reserve(recover);
  try {
    process.env.TESTLAB_WRITE_SOCKET=verify.path;
    const claim=await claimTestData(ios.device,accountTag,0,'recover');
    await claim.begin();await claim.finish(true);
    assert.deepEqual(verify.failures(),[]);
  } finally {await verify.close();}
  const clean=await reserve(one);
  await clean.close();
});

test('reuse a settled page, navigate only once and stop on a known alternate state',async t=>{
  const {stateIn}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const loaded={nodes:[button,{...button,index:9,identifier:'action',ref:'action'},
    {...button,index:10,identifier:'action',ref:'other',rect:{...button.rect,y:250}}]};
  const {device,calls,replace}=await phone(t,loaded);
  const ready=tree=>stateIn(tree,'target').status==='ready';
  const from=tree=>stateIn(tree,'initial').status==='ready';
  const initial={nodes:[{...button,identifier:'initial'}]};
  let actions=0;
  const route={from,navigate:async()=>{actions++;replace(loaded);},timeoutMs:500,intervalMs:10};
  assert.equal(await device.ensurePage(ready,route),loaded);
  assert.equal(actions,0);
  assert.equal(calls.filter(v=>v.kind==='snapshot').length,1);
  await device.tap({strategy:'id',value:'action',sameRowAs:'target'});
  assert.equal(calls.filter(c=>c.kind==='tap').at(-1).ref,'@action');
  replace(i=>i===1?{...initial,postGestureOutcome:'loading'}:initial);
  assert.equal(await device.ensurePage(ready,route),loaded);
  assert.equal(actions,1);
  replace({...initial,nodes:[...initial.nodes,{...button,identifier:'blocked'}]});
  await assert.rejects(device.ensurePage(ready,{...route,stopWhen:t=>stateIn(t,'blocked').status==='ready'}),/WAIT_BLOCKED/);
  assert.equal(actions,1);
  replace({...loaded,nodes:[...loaded.nodes,{...button,index:11}]});
  await assert.rejects(device.tap({strategy:'id',value:'action',sameRowAs:'target'}),/AMBIGUOUS/);
});

test('write preflight does not consume the lease and distinguishes mode, identity and expiration',async t=>{
  const {preflightTestData}=await import(pathToFileURL(plugin+'/templates/project/kit/device.mjs'));
  const {guard}=await guardFor(t);
  setRun(t,guard.path);
  const {device}=await phone(t,{nodes:[button]});
  await assert.rejects(preflightTestData(device,0,'recover'),/WRITE_TARGET/);
  await preflightTestData(device,0);
  await assert.rejects(claimTestData(device,testAccountTag('different'),0),/WRITE_ACCOUNT/);
  const claim=await claimTestData(device,accountTag,0);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(301000);
  await assert.rejects(claim.begin(),/WRITE_SCOPE_EXPIRED/);
  assert.equal(guard.pendingRun(),undefined);
});
