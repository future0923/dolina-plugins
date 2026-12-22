import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {probeApp,trackApp,targetApp,requireInstalled} from '../packages/plugin/dist/readiness.mjs';
import {podStatus,sdkPlatforms,simulatorTrial} from '../packages/plugin/dist/ios-build.mjs';
import {matchProfile} from '../packages/plugin/dist/signing.mjs';
import {rememberBuild,history} from '../packages/plugin/dist/build-history.mjs';
import {projectLessons,clearExperience,experience,saveLesson} from '../packages/plugin/dist/project-lessons.mjs';
import {outcome} from '../packages/plugin/dist/outcomes.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'engineering-'));
  const service=new Runs(root,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  return service;
}
function record(s,id,state,events) {
  const params={projects:['ios'],environment:'test',team:s.team};
  const at=new Date().toISOString();
  s.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,JSON.stringify(params),state,process.pid,at,at);
  for(const [idx,e] of events.entries())s.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(id,idx+1,at,JSON.stringify(e));
}
const begin={kind:'case.begin',caseId:'c1',project:'ios'};
const fail={kind:'case.end',caseId:'c1',result:'failed',outcome:'unexpected'};
const pass={...fail,result:'passed',outcome:'expected'};
test('device probes do not launch apps or infer a simulator from a connected phone',async()=>{
  const phone={platform:'ios',kind:'device',id:'phone',state:'device'};
  const app='org.example.abc';
  const mock=async(bin,args)=>{
    assert.equal(args[0],'devicectl');
    assert.equal(args[3],'apps');
    return {stdout:JSON.stringify({result:{apps:[{bundleIdentifier:app}]}})};
  };
  assert.equal(await probeApp(phone,app,mock),'installed');
  assert.equal(await probeApp(phone,'something.else',mock),'missing');
  assert.equal(await probeApp(phone,app,async()=>({stdout:'{}'})),'unknown');
  assert.equal(await probeApp({...phone,platform:'android'},app,async()=>({stdout:'package:/base.apk'})),'installed');
  await assert.rejects(requireInstalled(phone,app,async()=>'missing'),/APP_NOT_INSTALLED/);
  await assert.rejects(requireInstalled(null,app),/DEVICE_OFFLINE/);
  await assert.rejects(probeApp(phone,'x; echo'),/无效/);
  const s={tests:'a'};
  trackApp(s,'chat','ios','phone',app);
  assert.equal(targetApp(s,'chat','ios','phone'),app);
  assert.equal(targetApp(s,'other','ios','phone'),undefined);
  s.tests='b';
  assert.equal(targetApp(s,'chat','ios','phone'),undefined);
});
test('engineering checks distinguish signing, lock file drift and binary platform',t=>{
  const s=fixture(t);
  writeFileSync(join(s.project,'Podfile.lock'),'a');
  assert.equal(podStatus(s.project),'missing');
  mkdirSync(join(s.project,'Pods'));
  writeFileSync(join(s.project,'Pods','Manifest.lock'),'b');
  assert.equal(podStatus(s.project),'mismatch');
  assert.deepEqual(sdkPlatforms('    platform 2\n    platform IOSSIMULATOR'),['ios','simulator']);
  const spec={autoIOS:true,command:['xcodebuild','-quiet','build']};
  assert.ok(simulatorTrial(spec,'EXCLUDED_ARCHS').includes('ONLY_ACTIVE_ARCH=YES'));
  assert.equal(simulatorTrial({...spec,physical:true},'EXCLUDED_ARCHS'),undefined);
  assert.equal(simulatorTrial(spec,'code signing error'),undefined);
  const profile={TeamIdentifier:['team'],ExpirationDate:'2099-01-01',Entitlements:{'application-identifier':'team.org.example.*','get-task-allow':true},ProvisionedDevices:['d1']};
  assert.equal(matchProfile(profile,'team','org.example.app','d1'),'candidate');
  assert.equal(matchProfile(profile,'team','org.example.app','d2'),'device_missing');
  assert.equal(matchProfile(profile,'team','org.other','d1'),undefined);
});
test('reports distinguish blocked, skipped, exception, assertion and recovered attempts',t=>{
  const s=fixture(t);
  const check=(expected,events,state='failed')=>{
    record(s,expected,state,events);
    assert.equal(outcome(s.db,expected,state),expected);
  };
  check('blocked',[{kind:'runner.error',phase:'preflight'}],'error');
  check('not_run',[begin,{...pass,result:'skipped',outcome:'skipped'}],'passed');
  record(s,'legacy','failed',[begin,{...fail,error:'Error: Simulator device failed to launch org.example.demo.'}]);
  assert.equal(s.list()[0].outcome,'blocked');
  assert.equal(projectLessons(s).recent.length,0);
  check('case_error',[begin,fail]);
  check('assertion_failed',[begin,{kind:'step.begin',caseId:'c1',category:'expect',stepId:'e'},{kind:'step.end',caseId:'c1',stepId:'e',error:'failed'},fail]);
  record(s,'legacy-check','failed',[begin,{kind:'step.begin',caseId:'c1',semantic:'assertion',stepId:'a'},
    {kind:'step.end',caseId:'c1',stepId:'a',error:'mismatch'},fail]);
  assert.equal(outcome(s.db,'legacy-check','failed'),'assertion_failed');
  check('passed',[begin,fail,begin,pass],'passed');
  assert.throws(()=>saveLesson(s,{failedRunId:'blocked',runId:'passed'}),/阻塞/);
});
test('clearing is local to a project and principal, rejects stale views and preserves reports',t=>{
  const s=fixture(t);
  const spec={repository:s.project,commit:'abcd',scheme:'Demo'};
  const note=()=>rememberBuild(s,spec,'simulator','x','dependencies');
  note();
  const local=experience(s);
  s.team={scope:'memberA',directory:'team-a'};
  note();
  assert.throws(()=>clearExperience(s,local.token,true),/变化/);
  const team=experience(s);
  assert.throws(()=>clearExperience(s,team.token,false),/确认/);
  record(s,'fail','failed',[begin,fail]);
  assert.throws(()=>clearExperience(s,team.token,true),/变化/);
  clearExperience(s,experience(s).token,true);
  assert.equal(s.row('fail').state,'failed');
  assert.deepEqual(projectLessons(s),{recent:[],lessons:[]});
  assert.deepEqual(history(s,s.project,spec.commit,'x'),[]);
  assert.equal(experience(s).rows.length,0);
  record(s,'new','failed',[begin,fail]);
  assert.equal(projectLessons(s).recent[0].failures,1);
  s.team=undefined;
  assert.equal(experience(s).rows.length,0);
  assert.equal(history(s,s.project,spec.commit,'x').length,1);
});

test('reuse only verified active-architecture trials for the same SDK, recipe and checkout',async t=>{
  const {verifiedTrial}=await import('../packages/plugin/dist/build-history.mjs');
  const s=fixture(t);
  const spec={repository:s.project,commit:'1234',autoIOS:true};
  const trial={activeArchTrial:'built',entry:'/Users/private/Secret.xcworkspace',identity:'private key',sdks:[]};
  rememberBuild(s,spec,'simulator','x','installed','App',trial);
  assert.equal(verifiedTrial(s,spec,'simulator','x'),true);
  assert.equal(verifiedTrial(s,{...spec,commit:'abcd'},'simulator','x'),false);
  assert.equal(verifiedTrial(s,spec,'simulator','y'),false);
  assert.equal(verifiedTrial(s,spec,'iphone','x'),false);
  assert.doesNotMatch(JSON.stringify(history(s,s.project,'1234','x')),/private|Secret/);
  rememberBuild(s,spec,'simulator','x','dependencies','App',trial);
  assert.equal(verifiedTrial(s,spec,'simulator','x'),false);
});

test('deleting a diagnosis is gesture and run scoped, with monotonic team sync after reconnect',async t=>{
  const {openTeam}=await import('../packages/plugin/dist/team.mjs');
  const {bindTeam}=await import('./team-helper.mjs');
  const s=fixture(t);
  bindTeam(s.paths,{project:'sample',actor:'one'});
  const sent=[];
  const transport=async(_c,action,{runId,revision,digest,report})=>{
    assert.equal(action,'saveReport');
    sent.push([runId,revision,report.diagnoses.length]);
    return {runId,revision,digest};
  };
  s.team=openTeam(s.paths);
  s.team.post=transport;
  t.after(()=>s.team.db.close());
  for(const id of ['a','b'])record(s,id,'failed',[begin,fail]);
  const save=()=>s.saveDiagnosis({runId:'a',category:'environment',verified:['example']},'source');
  const first=save(), second=save();
  await s.team.sync(s,'a');
  assert.throws(()=>s.deleteDiagnosis(first,false),/确认/);
  assert.throws(()=>s.deleteDiagnosis({...first,runId:'b'},true),/不存在/);
  const team=s.team;
  s.team=null;
  assert.throws(()=>s.deleteDiagnosis(first,true),/RUN_NOT_FOUND/);
  s.team=team;
  s.deleteDiagnosis(first,true);
  assert.throws(()=>s.deleteDiagnosis(first,true),/不存在/);
  assert.deepEqual(s.report('a').diagnoses.map(d=>d.id),[second.id]);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM diagnoses WHERE id=?').get(first.id).n,0);
  await s.team.sync(s,'a');
  s.deleteDiagnosis(second,true);
  s.team.db.close();
  s.team=openTeam(s.paths);
  s.team.post=transport;
  await s.team.sync(s);
  save();
  await s.team.sync(s,'a');
  assert.deepEqual(sent.filter(([run])=>run==='a'),[['a',3,2],['a',4,1],['a',5,0],['a',6,1]]);
});

test('only eligible destinations count, including the multi-device Mac variant',async()=>{
  const {eligibleTargets}=await import('../packages/plugin/dist/ios-build.mjs');
  for(const variant of ['Designed for [iPad,iPhone]','Designed for iPhone','Designed for iPad']) {
    const rows=['{ platform:macOS, variant:'+variant+' }','{ platform:iOS, error:locked }',
      'Ineligible destinations for this scheme:', '{ platform:iOS Simulator, id:1 }'];
    assert.deepEqual(eligibleTargets(rows.join('\n')),{simulator:false,iphone:false,designedForMobile:true});
  }
  assert.deepEqual(eligibleTargets('{ platform:iOS, id:2 }\n{ platform:iOS Simulator, id:3 }\n{ platform:macOS, variant:Mac Catalyst }'),
    {simulator:true,iphone:true,designedForMobile:false});
  assert.deepEqual(sdkPlatforms(' cmd LC_VERSION_MIN_IPHONEOS','arm64'),['ios']);
  assert.deepEqual(sdkPlatforms(' cmd LC_VERSION_MIN_IPHONEOS','x86_64'),['simulator']);
  assert.deepEqual(sdkPlatforms(' cmd LC_VERSION_MIN_IPHONEOS'),[]);
});

test('prioritize link candidates, report partial coverage and retain only safe project evidence',async t=>{
  const s=fixture(t);
  const {iosPlan,investigate}=await import('../packages/plugin/dist/ios-build.mjs');
  const root=s.project;
  const project=join(root,'Example.xcodeproj');
  const pod=join(root,'Pods','Target Support Files','Pods-Example');
  mkdirSync(project);mkdirSync(pod,{recursive:true});
  writeFileSync(join(project,'project.pbxproj'),'/* libZOne.a in Frameworks */');
  writeFileSync(join(pod,'Pods-Example.debug.xcconfig'),'EXCLUDED_ARCHS[sdk=iphonesimulator*] = arm64\n');
  for(let i=0;i<32;i++)writeFileSync(join(root,'libOther'+i+'.a'),'');
  for(const name of ['libZOne.a','libZTwo.a','libZThree.a'])writeFileSync(join(root,name),'');
  const run=async (bin,args)=>{
    if(bin.endsWith('lipo'))return 'x86_64 arm64';
    if(bin.endsWith('otool')){
      assert.deepEqual(args.slice(0,3),['-arch','arm64','-l']);
      return '    platform 2';
    }
    if(args.includes('-list'))return '{"project":{"schemes":["Example"]}}';
    if(args.includes('-showdestinations'))return '{ platform:macOS, variant:Designed for [iPad,iPhone] }';
    return JSON.stringify([{buildSettings:{WRAPPER_EXTENSION:'app',FULL_PRODUCT_NAME:'App.app',
      PRODUCT_BUNDLE_IDENTIFIER:'org.example.app',TARGET_BUILD_DIR:join(root,'out'),
      PLATFORM_NAME:'iphonesimulator',ARCHS:'arm64',EXCLUDED_ARCHS:'x86_64',OTHER_LDFLAGS:'-l"ZTwo"'}}]);
  };
  const plan=await iosPlan(root,{},'simulator',null,run,join);
  const evidence=await investigate(root,plan,'simulator',run,'failure at libZThree.a');
  assert.equal(evidence.sdks[0].name,'libZThree.a');
  assert.deepEqual(evidence.sdks.filter(row=>row.linked).map(row=>row.name).sort(),['libZOne.a','libZTwo.a']);
  assert.equal(evidence.truncated,true);
  assert.deepEqual(evidence.podSimulatorExclusions,['arm64']);
  evidence.pods='matched';
  evidence.targets.device='token';evidence.sdks[0].private='password';
  evidence.archs.push('secret');
  rememberBuild(s,{repository:root,commit:'abc'},'simulator','x','dependencies','Example',evidence);
  const [note]=history(s,root,'abc','x');
  assert.doesNotMatch(JSON.stringify(note),/token|password|secret/);
  assert.deepEqual(note.evidence.archs,['arm64']);
  assert.match(note.hint,/锁文件一致/);
  assert.match(note.hint,/Designed for/);
  assert.match(note.hint,/链接候选/);
  assert.deepEqual(history(s,root,'other','x'),[]);
});

test('failed preparation offers diagnostic evidence before any installation probe',async()=>{
  const {preparationStatus}=await import('../packages/plugin/dist/prepare.mjs');
  const job={id:'qa',owner:'a',tests:'test',target:'simulator',phase:'failed',appId:'org.example.sample',
    code:'dependencies',evidence:{pods:'matched',identity:'missing',targets:{iphone:true}}};
  const service={tests:'test',preparation:job};
  const result=await preparationStatus(service,{id:'qa'},'a');
  assert.equal(result.next,undefined);
  assert.equal(result.installationProbe.name,'app_check');
  assert.match(result.recommendation,/锁文件一致/);
  assert.match(result.recommendation,/签名身份/);
  assert.match(result.recommendation,/切换设备、构建和安装沿用已有授权，缺少授权才问/);
  assert.doesNotMatch(result.recommendation,/安装依赖须确认|构建安装另需授权/);
  await assert.rejects(preparationStatus(service,{id:'qa'},'b'),/当前对话/);
});

test('dashboard reads and revalidates history without awaiting a pending device scan', async t=>{
  const {workspace}=await import('../packages/plugin/dist/workspace.mjs');
  const s=fixture(t);
  let finish;
  const value=new Promise(resolve=>{finish=resolve;});
  s.workspaceInventory={at:Date.now(),value};
  assert.deepEqual(await workspace(s,{section:'devices'}),{pending:true});
  assert.deepEqual(await workspace(s,{section:'deviceStatus'}),{pending:true});
  const first=await workspace(s,{section:'open'});
  assert.equal(first.hasDevices,false);
  assert.equal(first.runs.length,0);
  assert.equal(first.cached,false);
  const notes=await workspace(s,{section:'experience'});
  assert.ok(notes.experience.token);
  record(s,'after-open','passed',[begin,pass]);
  const cached=await workspace(s,{section:'open'});
  assert.ok(cached.cached && cached.hasExperience);
  assert.equal(cached.runs.length,0);
  const updated=await workspace(s,{section:'overview'});
  assert.equal(updated.runs[0].runId,'after-open');
  assert.equal(updated.cached,false);
  assert.equal((await workspace(fixture(t),{section:'open'})).hasExperience,false);
  finish({devices:[],issues:[]});
  await s.workspaceInventory.pending;
  assert.deepEqual((await workspace(s,{section:'deviceStatus'})).devices,[]);
  assert.equal((await workspace(s,{section:'open'})).hasDevices,true);
  s.workspaceInventory=undefined;
  assert.equal((await workspace(s,{section:'open'})).hasDevices,false);
});

test('preflight separates mobile automation, app builds and API prerequisites without probing devices',async t=>{
  const {readiness}=await import('../packages/plugin/dist/readiness.mjs');
  const s=fixture(t);
  const facts={environments:{state:'missing'},agentDevice:'missing',runner:'setup_required',knownIssues:[],verifiedBuilds:[]};
  const first=readiness(s,facts);
  assert.deepEqual(first.api.gaps,['environment']);
  assert.deepEqual(first.ios.gaps,['agent_device','registration']);
  assert.deepEqual(first.regression.gaps,['runner']);
  for(const [platform,kind] of [['ios','simulator'],['ios','device'],['android','emulator']]) {
    s.db.prepare('INSERT INTO devices(key,model,managed) VALUES(?,?,0)').run(kind,JSON.stringify({platform,kind,id:'private-id'}));
  }
  const next=readiness(s,{...facts,agentDevice:'installed',runner:'ready',
    environments:{state:'configured',accounts:[{name:'private-name',authentication:'configured',fixtures:['secret']}]},
    knownIssues:[{target:'simulator',code:'simulator_sdk',evidence:{targets:{designedForMobile:true}}}]});
  assert.equal(next.ios.routes[0].requires,'user_selection');
  assert.equal(next.ios.routes[1].recheck,'simulator_sdk');
  assert.equal(next.ios.live,'unchecked');
  assert.deepEqual(next.ios.mac,{buildCandidate:true,mobileRunnerSupported:false});
  assert.deepEqual(next.ios.gaps,[]);
  assert.equal(next.android.routes[0].kind,'emulator');
  assert.deepEqual(next.api,{gaps:[],authenticated:1,withFixtures:1});
  assert.doesNotMatch(JSON.stringify(next),/private-id|private-name|secret/);
});

test('only final attempts with assertion evidence count towards verification and regression lessons',t=>{
  const s=fixture(t);
  const proof={kind:'check',caseId:'c1',data:{label:'status',actual:'ok',expected:'ok'}};
  record(s,'failure','failed',[begin,fail]);
  record(s,'empty','passed',[begin,pass]);
  record(s,'partial','passed',[{kind:'run.begin',total:2},begin,proof,pass]);
  record(s,'retry','passed',[begin,proof,fail,begin,pass]);
  record(s,'verified','passed',[begin,proof,pass]);
  const save=runId=>saveLesson(s,{runId,failedRunId:'failure',problem:'缺少数据',solution:'准备合成数据后验证'});
  for(const id of ['empty','retry']) {
    assert.equal(s.report(id).acceptance.unverified,1);
    assert.throws(()=>save(id),/缺少断言/);
  }
  assert.equal(s.report('partial').acceptance.notRun,1);
  assert.equal(s.report('partial').acceptance.allVerified,false);
  assert.equal(s.report('verified').acceptance.allVerified,true);
  assert.ok(save('verified').saved);
});

test('next probe separates unregistered, disconnected, unknown, missing and installed apps',async()=>{
  const {probeNext}=await import('../packages/plugin/dist/readiness.mjs');
  assert.match(probeNext([]),/尚无已登记/);
  assert.match(probeNext([{state:'offline'}]),/解锁/);
  assert.match(probeNext([{state:'unknown'}]),/不能假定/);
  assert.match(probeNext([{state:'missing'}]),/真机安装沿用已有授权，未授权才问/);
  assert.match(probeNext([{state:'missing'},{state:'installed'}]),/snapshot/);
});
