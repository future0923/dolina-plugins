import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {openDevice}=await import(pathToFileURL(pkg+'/templates/project/kit/device.mjs'));
const {assessRun,workflow}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
const rule={app:'sample',title:'“Sample”想要粘贴',kind:'paste',button:'不允许粘贴'};
const home={index:0,type:'Button',ref:'home',identifier:'target'};
const alert={index:1,type:'Alert',label:rule.title};
const button={index:3,type:'Button',parentIndex:2,label:rule.button,ref:'deny'};
const prompt=[alert,{index:2,parentIndex:1},button,{...button,index:4,ref:'outside',parentIndex:0}];
async function phone(t,tree,opts={}) {
  const calls=[];
  let current=tree;
  const sdk={
    ensureDaemon:async()=>({started:true}),stopDaemon:async()=>{},
    createAgentDeviceClient:()=>({
      apps:{open:async({relaunch})=>{calls.push(relaunch?'restart':'open');if(relaunch)current=[home];}},
      command:{back:async()=>{calls.push('back');current=[home];}},
      capture:{snapshot:async()=>({nodes:current})},
      interactions:{press:async({ref})=>{calls.push(ref);if(!opts.stuck)current=[home];}},
      sessions:{close:async()=>{}}
    })
  };
  const device=await openDevice({platform:'ios',app:'sample',serial:'abc',sdk,dialogs:opts.dialogs});
  t.after(()=>device.close());
  return {calls,device,replace:nodes=>{current=nodes;}};
}

test('only dismiss an explicitly recognized button in the alert, then re-read the page',async t=>{
  const {device,calls}=await phone(t,prompt,{dialogs:[rule]});
  await device.snapshot();
  assert.deepEqual(calls,['open']);
  await device.tap('target');
  assert.deepEqual(calls,['open','@deny','@home']);
});
test('no implicit consent or dismissal on unknown, ambiguous or out-of-scope dialogs',async t=>{
  const {device,calls,replace}=await phone(t,prompt,{dialogs:[rule]});
  for(const nodes of [
    [{...alert,label:'相机访问'},button],
    [{...alert,bundleId:'other'},...prompt.slice(1)],
    [...prompt,{...button,index:7,ref:'duplicate'}],
    [alert,{...button,parentIndex:0}],
    [alert,{...button,parentIndex:1,label:'允许粘贴'}],
    [alert,{...button,parentIndex:1,enabled:false}]
  ]) {
    replace(nodes);
    await assert.rejects(device.page(),/DIALOG_BLOCKED/);
  }
  assert.deepEqual(calls,['open']);
  const manual=await phone(t,prompt);
  assert.deepEqual((await manual.device.page()).nodes,prompt);
  assert.deepEqual(manual.calls,['open']);
});
test('a persistent prompt is never clicked repeatedly',async t=>{
  const {device,calls}=await phone(t,prompt,{dialogs:[rule],stuck:true});
  await assert.rejects(device.page(),/DIALOG_BLOCKED/);
  assert.deepEqual(calls,['open','@deny']);
});
test('reuse the session and prefer back or navigation to explicit cold recovery',async t=>{
  const {device,calls,replace}=await phone(t,[home]);
  assert.equal(await device.returnTo('target',{back:1,restart:true}),'current');
  replace([]);
  assert.equal(await device.returnTo('target',{back:1,restart:true}),'back');
  replace([]);
  assert.equal(await device.returnTo('target',{navigate:async()=>replace([home])}),'navigate');
  replace([]);
  await assert.rejects(device.returnTo('target'),/NAVIGATION_BLOCKED/);
  assert.equal(await device.returnTo('target',{restart:true}),'restart');
  assert.deepEqual(calls,['open','back','restart']);
});
test('selection, trials, retries and unresolved cleanup cannot be reported as full regression',()=>{
  const clean={steps:[],status:'passed',checks:[{label:'one',expected:true,actual:true}],observations:[]};
  const plan=workflow('regression',['one']);
  const result=(params,attempts=[clean])=>assessRun(new Map([['a',{caseId:'a',result:'passed',attempts}]]),{state:'passed'},1,[],params).acceptance;
  assert.ok(result(plan).fullRegression);
  assert.equal(result({...plan,projects:['uncovered']}).fullRegression,false);
  assert.equal(result(plan,[{...clean,checks:[{label:'one',actual:2,expected:1}]}]).fullRegression,false);
  assert.equal(result({...plan,purpose:'debug'}).fullRegression,false);
  assert.equal(result({...plan,previous:'retry'}).fullRegression,false);
  assert.equal(result({...plan,requiredChecks:[]}).fullRegression,false);
  assert.deepEqual(result({...plan,requiredChecks:['one','two']}).missingChecks,['two']);
  const pending={...clean,status:'failed',observations:[{kind:'restore',label:'cart',value:'pending'}]};
  const receipt=result(plan,[pending,clean]);
  assert.equal(receipt.allVerified,false);
  assert.equal(receipt.retried,1);
  assert.equal(receipt.unresolved[0].label,'cart');
  assert.throws(()=>workflow('explore',[]));
  assert.throws(()=>workflow('regression',['one','one']));
});

test('preflight inspects only kit files and test names, ignoring links and never executing suites',async t=>{
  const {authoring}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
  const {mkdtemp,cp,writeFile,symlink,rm,mkdir}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(resolve(tmpdir(),'tl-inspect-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await cp(pkg+'/templates/project/kit',root+'/kit',{recursive:true});
  await mkdir(root+'/tests');
  await symlink(tmpdir(),root+'/tests/elsewhere','dir');
  await writeFile(root+'/tests/feature.spec.ts','throw Error("unexpected execution")');
  const info=authoring(root);
  assert.deepEqual(info.specFiles,['tests/feature.spec.ts']);
  assert.equal(info.kit['index.ts'],'current');
  await writeFile(root+'/kit/index.ts','// customized');
  assert.equal(authoring(root).kit['index.ts'],'review');
  await rm(root+'/kit/device.mjs');
  await symlink(root+'/kit/index.ts',root+'/kit/device.mjs');
  assert.equal(authoring(root).kit['device.mjs'],'unreadable');
});

test('interrupted cleanup cannot be certified by a later restoration with the same label',()=>{
  const restoration=['pending','pending','verified'].map(value=>({label:'cart',value}));
  const attempts=[{steps:[],observations:[],checks:[{label:'cart'}],restoration,status:'passed'}];
  const cases=new Map([['cart',{caseId:'cart',attempts,result:'passed'}]]);
  const {acceptance}=assessRun(cases,{state:'passed'},1,[],workflow('regression',['cart']));
  assert.equal(acceptance.unresolved.length,1);
  assert.equal(acceptance.allVerified,false);
});

test('dashboard keeps debug records out of the formal rule matrix', async t=>{
  const {history}=await import(pathToFileURL(pkg+'/dist/workspace.mjs'));
  const {Runs}=await import(pathToFileURL(pkg+'/dist/runs.mjs'));
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(resolve(tmpdir(),'tl-matrix-'));
  const s=new Runs(root,resolve(root,'data'));
  t.after(()=>{s.db.close();return rm(root,{recursive:true,force:true});});
  for (const purpose of ['regression','debug']) {
    const at=new Date().toISOString();
    const args={projects:['ios'],environment:'test',purpose};
    s.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(purpose,purpose,JSON.stringify(args),'passed',process.pid,at,at);
    s.append(purpose,{kind:'case.begin',caseId:'a',project:'ios'});
    s.append(purpose,{kind:'check',caseId:'a',data:{label:purpose,rule:purpose,actual:1,expected:1}});
    s.append(purpose,{kind:'case.end',caseId:'a',result:'passed',outcome:'expected'});
  }
  const {runs,rules}=history(s);
  assert.deepEqual(runs.map(r=>r.runId),['regression']);
  assert.match(s.list('debug')[0].title,/调试/);
  assert.equal(s.list().length,2);
  assert.deepEqual(rules.map(rule=>rule.id),['regression']);
});

test('permission hints are scoped to visible prompts, read-only and never authorize an action',async t=>{
  const {device,calls,replace}=await phone(t,prompt,{dialogs:[]});
  for(const [kind,title] of [
    ['paste','“测试”想要从其他 App 粘贴'],['localNetwork','“测试”想要查找并连接本地网络上的设备'],
    ['network','是否允许“测试”使用无线局域网与蜂窝数据？'],['notifications','“Demo” Would Like to Send You Notifications'],
    ['camera','Allow Demo to take pictures?'],['microphone','允许访问麦克风？'],['location','允许访问你的位置？'],
    ['photos','允许访问相册？'],['contacts','允许读取联系人？'],['bluetooth','允许查找附近设备？'],
    ['tracking','Allow Demo to track your activity?'],['unknown','允许访问相机和麦克风？']
  ]){
    const nodes=[{...alert,label:title},{...button,label:'允许',parentIndex:1},home];
    replace(nodes);
    assert.equal((await device.permissionPrompt()).kind,kind);
    await assert.rejects(device.tap('target'),/DIALOG_BLOCKED/);
    replace([{...nodes[0],visible:false},...nodes.slice(1)]);
    assert.equal(await device.permissionPrompt(),undefined);
  }
  replace([{...home,text:'允许访问相机'},{resourceId:'com.google.android.permissioncontroller:id/permission_message',type:'android.widget.TextView',text:'Allow PrivateDemo to record audio?'}]);
  assert.deepEqual(await device.permissionPrompt(),{kind:'microphone',label:'麦克风'});
  await assert.rejects(device.page(),/DIALOG_BLOCKED.*麦克风/);
  replace([home,{type:'Button',text:'允许访问相机'}]);
  assert.equal(await device.permissionPrompt(),undefined);
  assert.deepEqual(calls,['open']);
});

test('an exploration draft hands a permission dialog to the dialogs rule and keeps replaying',async t=>{
  const {device}=await phone(t,[{...alert,label:'允许使用相机？'},{...button,label:'允许',parentIndex:1}]);
  const locator={strategy:'label',value:'允许'};
  const result=await device.act('tap',locator);
  assert.equal(result.permission,'camera');
  const {draft}=await import(pathToFileURL(pkg+'/dist/explore.mjs'));
  const actions=[{action:'tap',locator,...result},{action:'tap',locator:'later',outcome:'done'}];
  const service={db:{prepare:()=>({get:()=>({body:JSON.stringify({state:'ended',actions})})})}};
  const {code}=draft(service,{sessionId:'test'});
  assert.doesNotMatch(code,/允许/);
  assert.match(code,/dialogs 规则/);
  assert.match(code,/device\.tap\("later"\)|device\.tap\('later'\)|later/);
});

test('each target must independently pass every common and target-specific assertion',()=>{
  const projects=['ios','android'];
  const inputs=workflow('regression',['view'],{ios:['save']},projects);
  const receipt=(ios,android)=>assessRun(new Map([ios,android].map((labels,i)=>[i,{caseId:i,project:projects[i],result:'passed',
    attempts:[{steps:[],status:'passed',checks:labels.map(label=>({label,expected:1,actual:1})),observations:[]}]}])),
    {state:'passed'},2,[],{...inputs,projects}).acceptance;
  const bad=receipt(['view'],['view','save']);
  assert.equal(bad.fullRegression,false);
  assert.deepEqual(bad.byProject.ios.missingChecks,['save']);
  assert.deepEqual(bad.byProject.android.missingChecks,[]);
  assert.equal(receipt(['view','save'],['other']).allVerified,false);
  assert.equal(receipt(['view','save'],['view']).fullRegression,true);
  assert.throws(()=>workflow('regression',[],{other:['save']},projects));
  assert.throws(()=>workflow('regression',[],{ios:['x','x']},projects));
});
