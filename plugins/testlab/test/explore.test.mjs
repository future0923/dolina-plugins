import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {draft,keepAwake,manualPrecondition} from '../packages/plugin/dist/explore.mjs';
import {inspect,openDevice} from '../packages/plugin/templates/project/kit/device.mjs';

test('the signed service includes every kit file used in new projects',()=>{
  const manifest=JSON.parse(readFileSync('packages/plugin/dolina-plugin.json'));
  for(const name of ['device.mjs','device.d.mts','index.ts','package.json','webview-android.mjs','webview-hybrid.mjs','webview-ios.mjs','webview-pixels.mjs','webview-timeline.mjs']) {
    const file='templates/project/kit/'+name;
    assert.ok(manifest.files.includes(file), file);
    if(process.env.TESTLAB_STAGED_PLUGIN) {
      assert.deepEqual(readFileSync(process.env.TESTLAB_STAGED_PLUGIN+'/'+file),readFileSync('packages/plugin/'+file));
    }
  }
});

test('present only unique visible selectors and never persist a password or device ref',()=>{
  const tree={nodes:[
    {identifier:'login.phone',ref:'e99',type:'TextField'},
    {identifier:'login.code',password:true,ref:'e71',text:'secret',label:'secret'},
    {label:'same',ref:'e7'},{label:'same',ref:'e9'},
    {text:'hidden',visibleToUser:false,ref:'e6'},
  ]};
  const items=inspect(tree);
  assert.equal(items.length,2);
  assert.doesNotMatch(JSON.stringify(items),/secret|e99|e71/);
  const actions=items.map(item=>({...item,action:'type',outcome:'done'}));
  actions.push({action:'tap',outcome:'unknown'}, {action:'tap',outcome:'done',locator:{strategy:'id',value:'never'}});
  const service={db:{prepare:()=>({get:()=>({body:JSON.stringify({state:'ended',actions})})})}};
  const {code,review}=draft(service,{sessionId:'test'});
  assert.match(review,/绑定身份/);
  assert.match(code,/device.fill\(.*login.phone.*inputs\[0\]/);
  assert.match(code,/device.fill\(.*login.code.*inputs\[1\]/);
  assert.doesNotMatch(code,/never|secret|e99|e71/);
});

test('reports a safe login precondition without exposing page values',()=>{
  const result=manualPrecondition({nodes:[
    {label:'手机号码登录'},
    {label:'请输入手机号'},
    {label:'请输入验证码'},
    {label:'secret-token-should-not-leak'},
  ]});
  assert.deepEqual(result,{
    kind:'login',
    status:'required',
    message:'当前应用未登录。用户已提供测试账号时直接用 explore_act 在设备上输入并登录，只询问缺少的登录信息。',
  });
  assert.doesNotMatch(JSON.stringify(result),/secret-token|手机号登录/);
  assert.equal(manualPrecondition({nodes:[{label:'首页'},{label:'退出登录'}]}),undefined);
  assert.equal(manualPrecondition({nodes:[{label:'首页'},{label:'登录'}]}),undefined);
  assert.equal(manualPrecondition({nodes:[{label:'首页'}]}),undefined);
});

test('a fresh capture precedes mutations, stale targets and uncertain writes are not retried',async()=>{
  let dir,stops=0;
  const calls=[];
  const node={ref:'e90',identifier:'tap',rect:{x:10,y:20,width:10,height:10}};
  const tree={viewport:{width:30,height:50},nodes:[node]};
  const sdk={
    ensureDaemon:async({stateDir})=>{dir=stateDir;return {started:true};},
    stopDaemon:async()=>{stops++;},
    createAgentDeviceClient:()=>({
      apps:{open:async opts=>assert.equal(opts.serial,'emulator-1')},
      capture:{snapshot:async()=>tree},
      interactions:{press:async opts=>{calls.push(opts.ref);throw Error('timeout');}},
      sessions:{close:async()=>{}},
    }),
  };
  const d=await openDevice({platform:'android',serial:'emulator-1',app:'app',sdk});
  try {
    assert.deepEqual(await d.act('tap','tap',undefined,false),{outcome:'unknown',point:[0.5,0.5]});
    tree.nodes.push({...node,ref:'e91'});
    assert.equal((await d.act('tap','tap',undefined,false)).outcome,'stale');
    assert.deepEqual(calls,['@e90']);
  } finally { await Promise.all([d.close(),d.close()]); }
  assert.equal(stops,1);
  assert.equal(existsSync(dir),false);
});

test('exploration drafts replay scroll and system back without refs',()=>{
  const actions=[{action:'scroll',direction:'up',outcome:'done'},{action:'back',outcome:'done'}];
  const service={db:{prepare:()=>({get:()=>({body:JSON.stringify({state:'ended',actions})})})}};
  const {code}=draft(service,{sessionId:'test'});
  assert.match(code,/await device\.scroll\("up"\);\n  await device\.back\(\);/);
});

test('device scroll and back reach the driver and reject unknown directions',async()=>{
  const calls=[];
  const sdk={
    ensureDaemon:async()=>({started:false}),
    createAgentDeviceClient:()=>({
      apps:{open:async()=>{}},sessions:{close:async()=>{}},
      interactions:{scroll:async o=>calls.push(['scroll',o.direction])},
      command:{back:async()=>calls.push(['back'])},
      capture:{snapshot:async()=>({nodes:[]})},
    }),
  };
  const device=await openDevice({sdk,platform:'android',serial:'emulator-1',app:'sample.app',screenshots:false});
  try {
    assert.deepEqual(await device.scroll('left'),{outcome:'done'});
    assert.deepEqual(await device.back(),{outcome:'done'});
    await assert.rejects(device.scroll('sideways'),/INVALID_SCROLL/);
    assert.deepEqual(calls,[['scroll','left'],['back']]);
  } finally { await device.close(); }
});

test('every Android exploration action rechecks the screen, iOS does not',async()=>{
  const seen=[];
  const service={ensureAndroidScreen:async serial=>seen.push(serial)};
  await keepAwake({platform:'android',serial:'MJI1',service});
  await keepAwake({platform:'ios',serial:'SIM1',service});
  assert.deepEqual(seen,['MJI1']);
  await assert.rejects(keepAwake({platform:'android',serial:'MJI1',service:{ensureAndroidScreen:async()=>{throw Error('DEVICE_LOCKED · x');}}}),/DEVICE_LOCKED/);
});

test('exploration and replay agree on native WebView evidence without inferring app failure',async()=>{
  const {describeSnapshot}=await import('../packages/plugin/dist/explore.mjs');
  const {stateIn}=await import('../packages/plugin/templates/project/kit/device.mjs');
  const tree={nodes:[
    {type:'android.webkit.WebView',index:1,label:'private',ref:'w1'},
    {type:'WebView',index:2,parentIndex:1,ref:'w2'},
    {type:'XCUIElementTypeWebView',visible:false,index:3},
  ]};
  const expected={state:'stable',webViews:2};
  assert.deepEqual(describeSnapshot(tree).observation,expected);
  assert.deepEqual(stateIn(tree,'absent').observation,expected);
  assert.equal(stateIn(tree,'absent').status,'missing');
  assert.deepEqual(describeSnapshot({...tree,truncated:true}).observation,{...expected,state:'incomplete'});
  assert.deepEqual(describeSnapshot({nodes:[]}).observation,{state:'empty',webViews:0});
  const ready={nodes:[...tree.nodes,{index:4,type:'Button',identifier:'next',ref:'button'}]};
  const item=describeSnapshot(ready).elements.find(e=>e.locator.value==='next');
  assert.equal(stateIn(ready,item.locator).status,'ready');
  assert.equal(item.enabled,true);
  assert.equal(describeSnapshot({...ready,postGestureOutcome:'loading'}).elements.some(e=>e.enabled),false);
});
