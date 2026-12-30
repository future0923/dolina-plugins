import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {openDevice,stateIn}=await import(pathToFileURL(pkg+'/templates/project/kit/device.mjs'));
const {assessRun,workflow,blockedPrerequisite,briefReport,checkAlignment,failureReview,diagnosisReview}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
const {waitSummary}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
test('wait summaries separate last read from the observations and preserve unrelated errors',()=>{
  const raw='Error: WAIT_TIMEOUT · 读取设备页面超时 · 第 9 次观察耗时 109 ms 未完成 · 已完成 8 次观察，命中 0 次，上次条件未满足';
  const viewport=raw+' · 末段连续 8 帧原生画面一致，核对 viewport';
  assert.match(waitSummary(viewport),/^等待超时。已读取页面 8 次，均未满足条件。最后 8 次.*读屏未完成.*可见区域/);
  assert.equal(waitSummary(viewport),waitSummary(viewport.replace('读取设备页面超时','等待条件未满足')));
  assert.doesNotMatch(waitSummary(raw),/可见区域/);
  assert.match(waitSummary(raw.replace('命中 0','命中 2')),/曾有 2 次满足条件/);
  assert.match(waitSummary(raw.replace('已完成 8','已完成 0').replace('上次条件未满足','尚无完整观察')),/^首次读屏未完成/);
  for(const other of [undefined,raw.replace('命中 0','命中 9'),raw.replace('条件未满足','目标被遮挡'),
      raw.replace('WAIT_TIMEOUT','READ_CANCELLED'),'ACTION_UNCERTAIN · '+raw])
    assert.equal(waitSummary(other),other);
});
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
      capture:{snapshot:async()=>({nodes:opts.snapshot?.()??current,...opts.frame})},
      interactions:{press:async({ref})=>{calls.push(ref);if(!opts.stuck)current=[home];}},
      sessions:{close:async()=>{}}
    })
  };
  const device=await openDevice({platform:'ios',app:'sample',serial:'abc',sdk,dialogs:opts.dialogs});
  t.after(()=>device.close());
  return {calls,device,replace:nodes=>{current=nodes;}};
}

test('a full-window XCTest toolbar alone cannot hide a positive hit but real occlusion still blocks',async t=>{
  const viewport={width:390,height:844},frame={viewport};
  const target={...home,hittable:true,rect:{x:270,y:770,width:80,height:42}};
  const toolbar={index:2,type:'Toolbar',rect:{x:0,y:0,...viewport}};
  const nodes=[target,toolbar];
  const {device,calls}=await phone(t,nodes,{frame});
  assert.equal(stateIn({...frame,nodes},'target').status,'ready');
  await device.tap('target');
  assert.deepEqual(calls,['open','@home']);
  const bar={...toolbar,index:3,rect:{x:0,y:758,width:390,height:86}};
  for(const [candidate,cover,extra] of [
    [{hittable:undefined}], [{hittable:false}], [{coveredBy:'overlay'}], [{interactionBlocked:'covered'}],
    [{},{systemBar:true}], [{},{inputMethodWindow:true}], [{},{type:'TabBar'}],
    [{},{type:'NavigationBar'}], [{},bar], [{},{},{keyboard:{frame:bar.rect}}]
  ]){
    const page={...frame,...extra,nodes:[{...target,...candidate},{...toolbar,...cover}]};
    assert.equal(stateIn(page,'target').status,'covered');
  }
  for(const other of [bar,alert])assert.equal(stateIn({...frame,nodes:[...nodes,other]},'target').status,'covered');
});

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

test('iOS paste refusal outside the viewport gets a fresh check, never a stale or repeated press',async t=>{
  const offscreen={...button,parentIndex:1,rect:{x:0,y:-80,width:100,height:40}};
  const ready={...offscreen,ref:'new',rect:{...offscreen.rect,y:25}};
  for(const [first,second,canPress] of [
    [offscreen,ready,true],[{...offscreen,hittable:false},ready,true],
    [offscreen,offscreen,false],[offscreen,{...ready,coveredBy:'sheet'},false],
    [offscreen,{...ready,hittable:false},false]
  ]){
    let reads=0;
    const {device,calls}=await phone(t,[home],{dialogs:[rule],
      snapshot:()=>++reads===1?[alert,first]:reads===2?[alert,second]:[home]});
    if(canPress)await device.page();
    else await assert.rejects(device.page(),/DIALOG_BLOCKED/);
    assert.deepEqual(calls,canPress?['open','@new']:['open']);
    assert.equal(reads,canPress?3:2);
  }
});

test('an explicit iOS paste approval acts only on the named app, title and a single fresh button',async t=>{
  const allow={...rule,button:'允许粘贴'};
  const frame={viewport:{width:390,height:844},appId:rule.app};
  const modal={...alert,bundleId:'com.apple.springboard',rect:{x:10,y:180,width:370,height:320}};
  const action={...button,ref:'yes',parentIndex:1,label:allow.button,rect:{x:20,y:380,width:190,height:40},hittable:true};
  const ok=[modal,action,{...button,parentIndex:1}];
  for(const [dialogs,nodes,extra] of [
    [[],ok],[[rule],[modal,action]],[[allow],[{...modal,label:'另一个应用想要粘贴'},action]],
    [[allow],ok,{appId:'other'}],[[allow],ok,{locked:true}],[[allow],ok,{truncated:true}],
    [[allow],[...ok,{...action,index:34,parentIndex:0}]],
    [[allow],[modal,{...action,rect:{...action.rect,y:640}}]],
    [[allow],[modal,{...action,hittable:false}]],[[allow],[modal,{...action,coveredBy:'toast'}]]
  ]){
    const {device,calls}=await phone(t,nodes,{dialogs,frame:{...frame,...extra}});
    await assert.rejects(device.page(),/DIALOG_BLOCKED/);
    assert.deepEqual(calls,['open']);
  }
  const {device,calls,replace}=await phone(t,[home],{dialogs:[allow],frame});
  await device.page();
  assert.deepEqual(calls,['open']);
  replace(ok);
  await device.page();
  assert.deepEqual(calls,['open','@yes']);
  let reads=0;
  const initial=[modal,{...action,ref:'old',rect:{...action.rect,y:950}}];
  for(const fresh of [[home],ok]){
    reads=0;
    const d=await phone(t,[home],{dialogs:[allow],frame,snapshot:()=>++reads===1?initial:reads===2?fresh:[home]});
    await d.device.page();
    assert.deepEqual(d.calls,fresh===ok?['open','@yes']:['open']);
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

test('a blocked case keeps its independent repair and other case evidence out of each other’s revisions',()=>{
  const note=(id,category,extra)=>({id,category,caseId:'one',verified:['private fact'],missing:[],...extra});
  const history=[
    note('a','data',{missing:['private gap']}),
    note('b','test',{verified:[]}),
    note('c','test',{caseId:'two',missing:['private detail']}),
    note('d','product',{caseId:undefined}),
    note('e','test'),
  ];
  const review=diagnosisReview(history);
  assert.deepEqual(review.items.map(i=>[i.id,i.action]),[
    ['a','investigate'],['e','repair_offline'],['c','investigate'],['d','preserve_product']]);
  assert.doesNotMatch(JSON.stringify(review),/private/);
  assert.equal(history.length,5);
  assert.equal(diagnosisReview([]),undefined);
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
  assert.deepEqual(failureReview([wrapped],[wrapped]).items,[{caseId:'c',project:'android',kind:'DIALOG_BLOCKED',
    evidence:{attemptIndex:0,observationIndex:0,phase:'work'},next:'核对当前弹窗归属、业务目标和已有授权。'}]);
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

test('a retained end state needs both scope evidence and the service receipt for that platform',()=>{
  const plan={...workflow('regression',['one']),projects:['android'],disposition:'keep-current'};
  const result=(values,retained=['android'],overrides={})=>{
    const attempt={steps:[],status:'passed',checks:[{label:'one',actual:true,expected:true}],
      observations:values.map(value=>({label:'entry',kind:'restore',value}))};
    return assessRun(new Map([['a',{caseId:'a',project:'android',result:'passed',attempts:[attempt]}]]),
      {state:'passed'},1,[],{...plan,...overrides},{},retained).acceptance;
  };
  const pair=['pending','kept'];
  assert.equal(result(pair).fullRegression,true);
  assert.equal(result(pair).retention.restored,false);
  for(const receipts of [[],['ios'],['android','android']])assert.equal(result(pair,receipts).allVerified,false);
  for(const missing of [[],['kept'],['pending'],['pending','verified'],['pending','unverified']])
    assert.equal(result(missing).allVerified,false);
  assert.equal(result(pair,['android'],{disposition:undefined}).fullRegression,false);
  assert.equal(result(pair,['android'],{requiredChecks:['other']}).fullRegression,false);
});

test('entry guidance is explicit in current kit preflight and asks to check older projects',async()=>{
  const {authoringPolicy,probePlan}=await import(pathToFileURL(pkg+'/dist/workflow.mjs'));
  for(const guide of [authoringPolicy,probePlan({kit:{'index.ts':'current','device.mjs':'current'}}).routing]){
    assert.match(guide,/核实工程 kit 能力/);
    assert.match(guide,/ensurePage\(check,\{entry\}\).*pending.*unknown.*back.*tap:定位.*可逆.*不用于业务同步/);
  }
  assert.equal(probePlan({kit:{'index.ts':'current','device.mjs':'review'}}).routing,undefined);
});

test('failed entry distinguishes a static native miss from unstable, incomplete and no-frame waits',()=>{
  const error='Error: WAIT_TIMEOUT · 目标状态未稳定 · 已完成 23 次观察，命中 0 次，上次条件未满足'+
    ' · 末段连续 23 帧原生画面一致，核对 native · agent-device 23 次 18289 ms，最长 823 ms，收到 23 帧'+
    ' · 手机采集 23 帧 5202 ms（含在请求内） · 本地控件树 1 ms，条件 11 ms，轮询间隔 26696 ms';
  const sample={kind:'pageWait',phase:'sampling',route:'native',frames:4};
  const caseFor=message=>({caseId:'test',project:'android',result:'failed',attempts:[{
    steps:[{stepId:'parent',title:'private wrapper',error:message},
      {stepId:'child',parentId:'parent',title:'private page',error:message,durationMs:45082,
        evidence:[{kind:'observe',data:sample}]}],
    observations:[sample,{kind:'incident',phase:'capture',value:'timeout'}]}]});
  const original=caseFor(error),before=structuredClone(original);
  const report=failureReview([original]);
  assert.deepEqual(original,before);
  assert.equal(report.total,1);
  assert.equal(report.items[0].kind,'unmet');
  assert.deepEqual(report.items[0].evidence,{attemptIndex:0,observationIndex:1,phase:'capture',stepIndex:1,durationMs:45082,
    completed:23,matched:0,sameFrames:23,route:'native',requests:23,requestMs:18289,frames:23,intervalMs:26696});
  assert.doesNotMatch(JSON.stringify(report),/private|5202/);
  const missed=message=>failureReview([caseFor(message)],[original]).items[0];
  assert.equal(missed(error.replace('native','webview')).repeated,undefined);
  assert.equal(missed(error.replace('native','webview')).evidence.route,'webview');
  const unstable=missed(error.replace('命中 0','命中 1').replace('连续 23','连续 19'));
  assert.equal(unstable.kind,'unstable');
  assert.equal(unstable.evidence.sameFrames,19);
  assert.equal(unstable.repeated,undefined);
  assert.equal(missed(error.replace('目标状态未稳定','读取设备页面超时').replace('完成 23','完成 0')).kind,'no-frame');
  assert.equal(missed(error.replace('命中 0','命中 26')).kind,'wait');
  assert.equal(missed(error.replace('native','private')).evidence.route,undefined);
  assert.equal(missed(error.replace('完成 23','完成 1')).evidence.sameFrames,undefined);
  assert.equal(missed(error.replace('收到 23','收到 50')).evidence.frames,undefined);
});

test('unparseable helper output, ambiguous targets and navigation failures cannot invite duplicate actions',()=>{
  const fixture=error=>({caseId:'fixture',project:'android',result:'failed',attempts:[{error,
    steps:[{stepId:'1',error},{stepId:'2',parentId:'1',error},{stepId:'3',parentId:'2',error}],
    observations:[{kind:'incident',phase:'capture',value:'unknown'}]}]});
  const helper=fixture('Error: Android automation helper output could not be parsed');
  const cases=[helper,...['LOCATOR_AMBIGUOUS','PAGE_ROUTE_UNKNOWN','PAGE_ROUTE_UNCHANGED','TARGET_CHANGED']
    .map(code=>fixture(code+' · private · 连续 4 帧原生画面一致'))];
  const result=failureReview(cases);
  assert.deepEqual(result.items.map(i=>i.kind),['ACTION_UNCERTAIN','LOCATOR_AMBIGUOUS','PAGE_ROUTE_UNKNOWN','PAGE_ROUTE_UNCHANGED','TARGET_CHANGED']);
  const [first,ambiguous,unknown,unchanged]=result.items;
  assert.equal(first.evidence.reason,'helper-parse');
  assert.equal(first.evidence.stepIndex,2);
  assert.match(first.next,/只读.*不重放/);
  assert.match(ambiguous.next,/多个候选/);
  assert.equal(unknown.evidence.sameFrames,4);
  assert.match(unchanged.next,/不重发/);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  const large=failureReview([...cases,...cases]);
  assert.equal(large.items.length,8);
  assert.equal(large.truncated,true);
  assert.equal(large.total,10);
});

test('later restoration failures do not obscure an earlier business incident or reuse its timings',()=>{
  const fact=(phase,value)=>({kind:'incident',label:'private label',phase,value});
  const primary={steps:[{error:'LOCATOR_AMBIGUOUS · private'}]};
  const last={steps:[{stepId:'1',error:'Error: WAIT_TIMEOUT · 读取设备页面超时 · 已完成 0 次观察，命中 0 次',durationMs:991}],
    error:'AggregateError: private',observations:[fact('work','action-uncertain'),fact('restore','timeout'),
      fact('verify-restore','private')]};
  const cases=[{caseId:'a',project:'ios',result:'failed',attempts:[primary,last]}];
  const {items}=failureReview(cases,cases);
  assert.equal(items.length,1);
  assert.equal(items[0].kind,'ACTION_UNCERTAIN');
  assert.deepEqual(items[0].evidence,{attemptIndex:1,observationIndex:0,phase:'work'});
  assert.deepEqual(items[0].first,{kind:'LOCATOR_AMBIGUOUS',evidence:{attemptIndex:0,stepIndex:0}});
  assert.deepEqual(items[0].cleanup,[{observationIndex:1,phase:'restore',kind:'wait'},
    {observationIndex:2,phase:'verify-restore',kind:'unknown'}]);
  assert.doesNotMatch(JSON.stringify(items),/private|991/);
  last.observations[0]=fact('work','assertion');
  assert.equal(failureReview(cases).items[0].kind,'assertion');
  last.observations[0]=fact('work','unknown');
  assert.equal(failureReview(cases).items[0].kind,'unknown');
  last.observations.shift();
  last.steps=[];
  assert.equal(failureReview(cases).items[0].kind,'cleanup');
});

test('run_report replays the innermost failure and cleanup evidence once across both agent views',async t=>{
  const {duplexPair}=await import('node:stream');
  const {once}=await import('node:events');
  const {tmpdir}=await import('node:os');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {Runs}=await import(pathToFileURL(pkg+'/dist/runs.mjs'));
  const {serveClient}=await import(pathToFileURL(pkg+'/dist/protocol.mjs'));
  const root=mkdtempSync(resolve(tmpdir(),'testlab-diagnostic-'));
  const service=new Runs(root,resolve(root,'data'));
  const [client,server]=duplexPair();
  t.after(()=>{
    client.destroy();server.destroy();service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  serveClient(server,service);
  let id=0;
  async function rpc(method,params){
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  }
  await rpc('initialize',{});
  const runId='offline';
  service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,runId,
    JSON.stringify({projects:['android']}),'failed',process.pid,new Date(0).toISOString(),new Date(3000).toISOString());
  const append=(kind,extra)=>service.append(runId,{kind,attempt:0,project:'android',caseId:'demo',...extra});
  append('case.begin',{title:'demo'});
  append('step.begin',{title:'private outer',stepId:'1',category:'test.step',atMs:0});
  append('step.begin',{title:'private inner',stepId:'2',parentId:'1',category:'test.step',atMs:50});
  const error='Error: PAGE_ROUTE_UNKNOWN · private · 连续 4 帧原生画面一致';
  const incident={kind:'incident',phase:'work',value:'page-route-unknown'};
  const cleanup={kind:'incident',phase:'restore',value:'timeout'};
  append('step.end',{stepId:'2',durationMs:2000,error});
  append('step.end',{stepId:'1',durationMs:2900,error:'AggregateError: private',
    evidence:[{kind:'observe',data:incident},{kind:'observe',data:cleanup}]});
  append('observe',{data:incident});
  append('observe',{data:cleanup});
  append('case.end',{result:'failed',outcome:'unexpected',error:'AggregateError: private'});
  const count=()=>service.db.prepare('SELECT count(*) AS n FROM events WHERE run=?').get(runId).n;
  const before=count();
  async function report(brief,meta={}){
    const result=await rpc('tools/call',{name:'run_report',arguments:{runId,brief},
      _meta:{'dolina/sourceConversation':'offline-session',...meta}});
    assert.equal(result.isError,undefined,result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const full=await report(false),brief=await report(true);
  assert.deepEqual(full.failureReview,brief.failureReview);
  assert.equal(full.failureReview.total,1);
  const [item]=full.failureReview.items;
  assert.equal(item.kind,'PAGE_ROUTE_UNKNOWN');
  assert.equal(item.evidence.stepIndex,1);
  assert.equal(item.evidence.sameFrames,4);
  assert.equal(item.cleanup.length,1);
  assert.equal(item.cleanup[0].phase,'restore');
  assert.equal(full.run.state,'failed');
  assert.equal(full.acceptance.fullRegression,false);
  assert.doesNotMatch(JSON.stringify(full.failureReview),/private/);
  assert.equal((await report(false,{'dolina/managedRead':true})).failureReview,undefined);
  assert.equal(count(),before);
});

test('a recovered probe cannot take precedence over the final unresolved branch',()=>{
  const attempt={steps:[
    {stepId:'1',durationMs:20},
    {stepId:'2',parentId:'1',error:'LOCATOR_MISSING · private'},
    {stepId:'3',error:'ACCOUNT_NAVIGATION · private'}
  ],observations:[{kind:'incident',phase:'account-navigation',value:'timeout'}]};
  const row={caseId:'a',project:'ios',result:'failed',attempts:[attempt]};
  const item=failureReview([row]).items[0];
  assert.equal(item.kind,'ACCOUNT_NAVIGATION');
  assert.equal(item.evidence.stepIndex,2);
  row.attempts.push({error:'unclassified private'});
  const retried=failureReview([row]).items[0];
  assert.equal(retried.kind,'unknown');
  assert.equal(retried.first.kind,'ACCOUNT_NAVIGATION');
  assert.equal(retried.evidence.attemptIndex,1);
  assert.doesNotMatch(JSON.stringify(retried),/private/);
});

test('a repeated code in cleanup cannot lend timing or step identity to the work incident',()=>{
  const row={caseId:'c',project:'ios',result:'failed',attempts:[{
    steps:[{stepId:'1',title:'cleanup',error:'LOCATOR_MISSING · private',durationMs:700}],
    observations:['work','restore'].map(phase=>({kind:'incident',phase,value:'locator-missing'}))
  }]};
  const item=failureReview([row],[row]).items[0];
  assert.equal(item.kind,'LOCATOR_MISSING');
  assert.equal(item.repeated,undefined);
  assert.deepEqual(item.evidence,{phase:'work',attemptIndex:0,observationIndex:0});
  assert.equal(item.cleanup[0].kind,'LOCATOR_MISSING');
});

test('a native back swipe can fail inside an identity guard, while an untyped incident stays unclassified',()=>{
  const issue=(phase,error)=>({caseId:'case',project:'ios',result:'failed',attempts:[{
    steps:[{stepId:'1',error,durationMs:115}],error:'WRITE_ACCOUNT · private',
    observations:[{kind:'incident',phase,value:'unknown'}]
  }]});
  const back=issue('identity','Error: The back swipe changed nothing.');
  const unknown=issue('work','Error: private text from a different project');
  const [a,b]=failureReview([back,unknown]).items;
  assert.equal(a.kind,'BACK_UNCONFIRMED');
  assert.equal(a.evidence.stepIndex,0);
  assert.equal(a.evidence.phase,'identity');
  assert.equal(b.kind,'unknown');
  assert.equal(b.evidence.phase,'work');
  assert.equal(b.evidence.observationIndex,0);
  assert.doesNotMatch(JSON.stringify([a,b]),/private|WRITE_ACCOUNT/);
});
