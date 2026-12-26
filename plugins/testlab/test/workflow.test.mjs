import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {openDevice}=await import(pathToFileURL(pkg+'/templates/project/kit/device.mjs'));
const {assessRun,workflow,blockedPrerequisite,briefReport,checkAlignment,failureReview}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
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
      capture:{snapshot:async()=>({nodes:opts.snapshot?.()??current})},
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
test('a temporarily non-hittable iOS paste refusal gets one read-only recheck of the same rule',async t=>{
  const transient=[alert,{...button,parentIndex:1,hittable:false}];
  const next={...rule,title:'Other app wants to paste'};
  for(const same of [true,false]){
    let reads=0;
    const fresh=[same?alert:{...alert,label:next.title},{...button,ref:'fresh',parentIndex:1}];
    const {device,calls}=await phone(t,[home],{dialogs:[rule,next],snapshot:()=>++reads===1?transient:reads===2?fresh:[home]});
    if(same)await device.page();
    else await assert.rejects(device.page(),/DIALOG_BLOCKED/);
    assert.deepEqual(calls,same?['open','@fresh']:['open']);
  }
});

test('duplicate dialog rules describe one action, conflicting rules dispatch nothing',async t=>{
  const same=await phone(t,prompt,{dialogs:[rule,{...rule}]});
  await same.device.page();
  assert.deepEqual(same.calls,['open','@deny']);
  for(const other of [{...rule,button:'允许粘贴'},{...rule,kind:'update'}]){
    const {device,calls}=await phone(t,prompt,{dialogs:[rule,other]});
    await assert.rejects(device.page(),/DIALOG_BLOCKED.*规则冲突/);
    assert.deepEqual(calls,['open']);
  }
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
test('blocked dialogs report the failed guard without echoing device text or pressing',async t=>{
  const {device,calls,replace}=await phone(t,prompt,{dialogs:[rule]});
  for(const [nodes,reason] of [
    [[alert,prompt[3]],'未匹配'],
    [[...prompt,{...button,index:8,ref:'private'}],'多个'],
    [[alert,{...button,parentIndex:1,enabled:false}],'禁用'],
    [[alert,{...button,parentIndex:1,visible:false}],'不可见'],
    [[alert,{...button,parentIndex:1,hittable:false}],'未命中'],
    [[alert,{...button,parentIndex:1,coveredBy:'private'}],'遮挡']
  ]){
    replace(nodes);
    await assert.rejects(device.page(),e=>e.code==='DIALOG_BLOCKED'&&e.message.includes(reason)&&
      !/private|Sample|不允许粘贴/.test(e.message));
  }
  assert.deepEqual(calls,['open']);
});

test('a persistent prompt is never clicked repeatedly',async t=>{
  const {device,calls}=await phone(t,prompt,{dialogs:[rule],stuck:true});
  await assert.rejects(device.page(),/DIALOG_BLOCKED/);
  assert.deepEqual(calls,['open','@deny']);
});
test('arrival evidence neither dismisses a dialog nor certifies failed navigation',async t=>{
  const {device,calls}=await phone(t,prompt,{dialogs:[rule]});
  await assert.rejects(device.waitPage(()=>false,{observeOnly:true,timeoutMs:90}),/WAIT_TIMEOUT/);
  assert.deepEqual(calls,['open']);
  const incident={kind:'incident',phase:'account-navigation',value:'timeout'};
  assert.equal(blockedPrerequisite([incident]),incident);
  assert.equal(blockedPrerequisite([{...incident,phase:'navigation-receipt'}]),undefined);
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
test('prerequisite replay isolates attempts with identical labels and tolerates out-of-order duplicates',()=>{
  const item=(id,seq,value)=>({kind:'prerequisite',label:'setup',id,seq,value});
  const read=item('first',0,'missing'), ready=item('first',2,'ready');
  assert.equal(blockedPrerequisite([ready,read,read,item('first',1,'dispatch'),ready]),undefined);
  assert.equal(blockedPrerequisite([ready,item('second',1,'unconfirmed')]).id,'second');
  assert.equal(blockedPrerequisite([read,item('first',2,'blocked'),ready]).value,'blocked');
  assert.equal(blockedPrerequisite([{kind:'precondition',label:'old',met:false}]).label,'old');
  assert.equal(blockedPrerequisite([{label:'old observation',value:false}]),undefined);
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

test('brief report separates nested failures and compares exact labels on the latest attempt per platform',()=>{
  const cases=[{caseId:'a',project:'android',attempts:[{checks:[{label:'empty'}]},{checks:[
    {label:'changed'},{label:'preserved'},{label:'preserved'}],steps:[
    {stepId:'1',title:'restore',error:'blocked'},{stepId:'2',parentId:'1',title:'identity',error:'timeout'},
    {stepId:'3',parentId:'2',title:'return',error:'timeout'},{stepId:'4',title:'later',error:'timeout'}]}]},
    {caseId:'b',project:'ios',attempts:[{checks:[{label:'empty'},{label:'changed'}],steps:[]}]}];
  const params={projects:['ios','android'],requiredChecks:['changed'],requiredChecksByProject:{android:['empty'],ios:['empty']}};
  assert.deepEqual(checkAlignment(params,cases).rows,[{project:'android',notRecorded:['empty'],additional:1}]);
  assert.equal(checkAlignment({...params,requiredChecksByProject:{}},cases),undefined);
  const brief=briefReport({errors:[],verification:[{caseId:'a',status:'unsuccessful'}],cases});
  assert.equal(brief.exceptions[0].firstFailure,'return');
});

test('same innermost timeout requires the same case, platform, step and symptom',()=>{
  const row=(error,title='private title',project='android',result='failed')=>({caseId:'c',result,project,
    attempts:[{steps:[{stepId:'1',error:'account'},{stepId:'2',parentId:'1',title,error}]}]});
  const read='Error: WAIT_TIMEOUT · 读取设备页面超时 · 已完成 0 次观察，命中 0 次';
  const unmet=read.replace('完成 0','完成 44');
  const good=[row(read)];
  const review=failureReview(good,good);
  assert.equal(review.items[0].repeated,true);
  assert.equal(review.items[0].kind,'no-frame');
  assert.doesNotMatch(JSON.stringify(review),/private title/);
  for(const x of [row(unmet),row(read,'other'),row(read,undefined,'ios'),{...row(read),caseId:'b'}])
    assert.ok(!failureReview(good,[x]).items[0].repeated);
  assert.equal(failureReview([row(unmet)]).items[0].kind,'unmet');
  assert.equal(failureReview([row(unmet.replace('命中 0','命中 1'))]).items[0].kind,'unstable');
  assert.equal(failureReview([row('Android snapshot helper failed: adb timed out after 30000ms')]).items[0].kind,'adb');
  for(const code of ['READ_CANCELLED','ACTION_BLOCKED','ACTION_UNCERTAIN','DIALOG_BLOCKED']){
    assert.equal(failureReview([row(code+' · private')]).items[0].kind,code);
  }
  const wrapped=row('Error: WRITE_ACCOUNT · identity');
  wrapped.attempts[0].observations=[{kind:'incident',phase:'work',value:'dialog-blocked'},
    {kind:'incident',phase:'identity',value:'unknown'}];
  assert.deepEqual(failureReview([wrapped],[wrapped]).items,[{caseId:'c',project:'android',kind:'DIALOG_BLOCKED'}]);
  assert.equal(failureReview([row('Error: request canceled')]),undefined);
  assert.equal(failureReview([row(read,undefined,undefined,'passed')]),undefined);
});

test('mixed baseline replays 12 true observations but only 9 old labels, and a stable independent contract covers all 12',()=>{
  const counts=[2,1,0,1];
  const labels=end=>counts.flatMap((n,i)=>[i+' added',i+' detail',i+' '+end(n)]);
  const empty=labels(()=>'empty'),common=labels(()=>'restored');
  const observed=labels(n=>n?'restored':'empty');
  const receipt=(required,actual)=>{
    const params={...workflow('regression',required),projects:['android']};
    const checks=actual.map(label=>({label,actual:true,expected:true}));
    const one={caseId:'selected',project:'android',result:'passed',attempts:[
      {status:'passed',steps:[],observations:[],checks,code:{state:'matched'}}
    ]};
    const {acceptance}=assessRun(new Map([['selected',one]]),{state:'passed'},1,[],params);
    return {acceptance,alignment:checkAlignment(params,[one])};
  };
  const old=receipt(empty,observed);
  assert.equal(observed.length,12);
  assert.equal(old.acceptance.fullRegression,false);
  assert.equal(old.acceptance.byProject.android.required-old.acceptance.missingChecks.length,9);
  assert.deepEqual(old.alignment.rows,[{project:'android',notRecorded:['0 empty','1 empty','3 empty'],additional:3}]);
  assert.equal(receipt(empty,common).acceptance.fullRegression,false);
  const next=receipt(common,common);
  assert.equal(next.acceptance.fullRegression,true);
  assert.equal(next.alignment,undefined);
  assert.equal(receipt(common,[...common.slice(0,-1),common[0]]).acceptance.fullRegression,false);
});

test('stalled page guidance survives aggregate errors without naming a root cause or leaking details',()=>{
  const fact={kind:'pageWait',phase:'timeout',route:'viewport',frames:6,label:'private detail'};
  const c={caseId:'id',project:'android',result:'failed',attempts:[
    {observations:[{...fact,route:'native'}]},
    {error:'AggregateError: ROUNDTRIP_FAILED',observations:[fact,{...fact,frames:9},
      {...fact,route:'webview'},{...fact,phase:'sampling'}, {...fact,route:'private detail'},
      {...fact,frames:0},{...fact,frames:'private detail'}]}]};
  const report=failureReview([c]);
  assert.deepEqual(report.items[0].pages.map(({route,waits,maxFrames})=>[route,waits,maxFrames]),
    [['viewport',2,9],['webview',1,6]]);
  assert.doesNotMatch(JSON.stringify(report),/private detail/);
  assert.equal(failureReview([{...c,result:'passed'}]),undefined);
  assert.equal(failureReview([{...c,attempts:[{observations:[{...fact,phase:'sampling'}]}]}]),undefined);
  const other={...c.attempts[1],error:'ACTION_UNCERTAIN · private detail'};
  assert.equal(failureReview([{...c,attempts:[other]}]).items[0].kind,'ACTION_UNCERTAIN');
});
