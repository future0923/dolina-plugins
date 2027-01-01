import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {cpSync,symlinkSync,mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {gettingStarted,authoring,authoringPolicy,probePlan}=await import(pathToFileURL(join(pkg,'dist/workflow.mjs')));
const {initProject}=await import(pathToFileURL(join(pkg,'dist/init.mjs')));

test('the packaged skill and slash command honor the same scope as project preflight',()=>{
  const manifest=JSON.parse(readFileSync(join(pkg,'dolina-plugin.json'),'utf8'));
  assert.ok(!manifest.files.some(file=>/^dist\/(appium[.-]|wda-)|^skills\/testlab\/references\/appium\//.test(file)));
  const slash=manifest.contributes.slashCommands.find(command=>command.name==='test');
  const rule=slash.session.testWorkspace;
  assert.equal(rule.fromInspection,true);
  const tools=manifest.contributes.tools[slash.session.server];
  assert.equal(tools[rule.inspect].category,'read');
  assert.ok(rule.projectDirectories.includes('tests'));
  assert.ok(!rule.projectDirectories.includes('src'));
  assert.deepEqual(tools.http_request.target.directoryConfig,tools.http_mutate.target.directoryConfig);
  const skill=readFileSync(join(pkg,'skills/testlab/SKILL.md'),'utf8');
  const references=[...skill.matchAll(/\]\((references\/[a-z]+\.md)\)/g)].map(m=>m[1]);
  assert.equal(new Set(references).size,11);
  const docs=references.map(file=>{
    const name='skills/testlab/'+file;
    assert.ok(manifest.files.includes(name));
    return readFileSync(join(pkg,name),'utf8');
  }).join('\n');
  assert.match(skill,/主智能体随时判断/);
  for(const text of [skill,docs,authoringPolicy])assert.match(text,/preflight\.reuse/);
  for(const text of [skill,docs])assert.match(text,/helper_extract/);
  assert.match(slash.prompt,/reuse/);
  for(const text of [skill,docs,slash.prompt])assert.match(text,/run_wait_any/);
  for(const text of [skill,docs,authoringPolicy,slash.prompt])assert.match(text,/case_repair/);
  for(const text of [skill,docs])assert.match(text,/caseFailures/);
  for(const text of [skill,docs,authoringPolicy,slash.prompt]){
    assert.match(text,/业务约束与现场样本/);
    assert.match(text,/preflight\.quality/);
    assert.match(text,/probeHelper/);
    assert.match(text,/preflight\.probes/);
    assert.match(text,/planRecovery/);
    assert.match(text,/finally/);
    assert.match(text,/preflight\.reuse\.review/);
    assert.match(text,/compareRunId/);
    assert.match(text,/recheck/);
    assert.match(text,/stepEvidence/);
    assert.match(text,/run_list.{0,8}resume:true/);
  }
  assert.ok(manifest.files.includes('dist/run-impact.mjs'));
  for(const f of ['dist/coverage.cjs','dist/code-index.mjs'])assert.ok(manifest.files.includes(f));
  for(const text of [skill,docs,authoringPolicy])assert.match(text,/select\.step/);
  for(const name of ['ensurePage','waitPage','stateIn','sameRowAs','currentAccount','select.caseTag'])
    assert.ok(docs.includes(name),name);
  assert.match(docs,/accountPool/);
  assert.match(docs,/recoverRunId/);
  assert.match(skill,/即使.*通过.*references\/reports\.md#首次观察与稳定结果/);
  const review=docs.split('## 首次观察与稳定结果\n')[1]?.split('\n## ')[0];
  assert.match(review,/lab\.observe.*lab\.check/);
  assert.match(review,/run_report.*cases\[\]\.attempts\[\]\.observations/);
  assert.match(review,/出现次数.*样本数/);
  assert.match(review,/不能.*最终.*即时/);
  assert.doesNotMatch([skill,docs,slash.prompt,authoringPolicy].join('\n'),
    /直接分给两个临时成员|必须从第一轮调试|双端共用一份场景|先打通每端|即使完全访问|真机安装需另行确认|240 字内/);
  for (const text of [slash.prompt,skill]) {
    assert.match(text,/目标明确且(当前)?权限足够时直接/);
    assert.match(text,/用户要求先审/);
    assert.doesNotMatch(text,/也先确认本次方案|方案同意后编写|环境变量缺失或必须本人操作/);
  }
});

test('the packaged routing example reads before selecting one local path on each platform',t=>{
  const read=name=>readFileSync(join(pkg,'skills/testlab',name),'utf8');
  const guide=read('references/authoring.md');
  const skill=read('SKILL.md');
  const data=read('references/data.md');
  for(const text of [skill,guide]){
    assert.match(text,/双端共享业务目标/);
    assert.match(text,/lab\.route/);
    assert.match(text,/三账号/);
  }
  for(const text of [skill,guide,data]){
    assert.match(text,/keep-current/);
    assert.match(text,/verifyCurrent/);
  }
  assert.match(data,/writeScope.*disposition.*lab\.withTestData/);
  assert.match(data,/state:'unconfirmed'/);
  assert.match(data,/kept.*待办/);
  assert.match(data,/acceptance\.retention\.confirmed/);
  assert.match(data,/verifyRunId.*keep-current.*lab\.verifyTestData.*verifyCurrent/);
  const example=guide.match(/```ts\n(const record = await lab\.route\([\s\S]*?)\n```/)[1];
  const root=mkdtempSync(join(tmpdir(),'testlab route docs-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  cpSync(join(pkg,'templates/project/kit'),join(root,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(root,'node_modules'),'junction');
  writeFileSync(join(root,'package.json'),'{"type":"module"}');
  writeFileSync(join(root,'playwright.config.ts'),"export default {workers:1,projects:[{name:'ios'},{name:'android'}]}");
  writeFileSync(join(root,'route.spec.ts'),`
    import {test,expect} from './kit/index'
    for(const key of ['detail','list','home'])test(key,async({lab},info)=>{
      const target={id:'sample-'+info.project.name}
      const calls=[]
      const run=async (name,signal)=>{signal.throwIfAborted();calls.push(name);return {id:'sample-'+info.project.name}}
      let reads=0
      const ui={
        classify:async (item,signal,suggestion)=>{
          signal.throwIfAborted()
          expect(item).toEqual(target)
          expect(suggestion).toBeUndefined()
          return ++reads===1 ? {state:'unknown'} : {state:'ready',key}
        },
        readDetail:signal=>run('detail',signal),
        openFromList:(item,signal)=>run('list',signal),
        findAndOpen:(item,signal)=>run('home',signal),
      }
      ${example}
      expect(reads).toBe(2)
      expect(calls).toEqual([key])
    })
  `);
  const output=execFileSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=json'],{
    cwd:root,encoding:'utf8',timeout:45000,
  });
  assert.equal(JSON.parse(output).stats.expected,6);
});

test('authoring hints are bounded and never interpret a business assertion as a precondition',async t=>{
  const {lookup}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-review-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const file=join(tests,'review.spec.ts');
  writeFileSync(file,`throw Error('project code must not execute')
lab.check({actual:items.length,expected:0})
lab.precondition({actual:items.length,expected:1})
nodes.filter(n=>n.label==='Remove' && n.type==='Button')
items.find(r=>r.name===selected)
items.filter(r=>available.includes(r.name))
lab.precondition({actual:!items.length,expected:true})
lab.precondition({actual:0===items.length,expected:true})
const choices=ios?['private A']:['private B']
items.filter(r=>choices.includes(value(r)))
items.find(r=>r.title==='private C')
items.findIndex(r=>r.active && 'private D'===r.id)
lab.check({actual:valid && s.status==='missing' && complete,expected:true})`);
  const {review}=lookup({tests},{query:'review'});
  assert.deepEqual(review.items.map(({line,kind})=>[line,kind]),[
    [7,'empty-list'],[8,'empty-list'],[10,'fixed-candidate'],[11,'fixed-candidate'],[12,'fixed-candidate'],[13,'node-absence']]);
  assert.equal(review.truncated,false);
  assert.doesNotMatch(JSON.stringify(review),/private [ABCD]/);
  writeFileSync(file,"items.filter(x=>x==='sample')\n".repeat(26));
  const limited=lookup({tests}).review;
  assert.equal(limited.items.length,12);
  assert.equal(limited.truncated,true);
  writeFileSync(file,"items.find(x=>x.name===selected)");
  assert.deepEqual(lookup({tests}).review,{items:[],truncated:false});
});

test('authoring flags a hidden same-device restart and explicit cold start, not a normal launch',async t=>{
  const {lookup}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-restarts-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  writeFileSync(join(tests,'navigation.spec.ts'),`async function refresh(){
    const d=await openDevice({app:'private',relaunch:true})
    await d.terminate()
    await d.launch()
    await d.terminate()
    await other.launch()
    await openDevice({relaunch:false})
    await d.launch()
  }`);
  const review=lookup({tests}).review;
  assert.deepEqual(review.items.map(x=>[x.line,x.kind]),[[2,'app-restart'],[3,'app-restart']]);
  assert.doesNotMatch(JSON.stringify(review),/private/);
});

test('authoring review pairs flow checks only with static labels in the selected local case',async t=>{
  const {lookup}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-contract-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const manifest=join(tests,'testlab.flows.json');
  const review=()=>lookup({tests},{query:'selection'}).review;
  mkdirSync(join(tests,'helpers'));
  writeFileSync(join(tests,'helpers/external.ts'),'export function external(lab){ lab.check({label:"outside"}) }');
  writeFileSync(join(tests,'case.spec.ts'),`import {external} from "./helpers/external"
throw Error("do not load this module")
function local(lab){ lab.check({label:"local assertion"}) }
const title=debug?"Debug @other":"Sample @sample"
test(title,async({lab})=>{
  await lab.check({label:"common"})
  await lab.checkGroup([{label:"per project"}])
  local(lab)
  external(lab)
  await lab.check({label:generateLabel()})
})
test("Sibling @sibling",async({lab})=>{ await lab.check({label:"other case"}) })`);
  const flow={id:'selection',title:'Selection',projects:['ios','android'],grep:'@sample$',
    requiredChecks:['common','local assertion'],requiredChecksByProject:{ios:['per project']}};
  writeFileSync(manifest,JSON.stringify([flow]));
  assert.deepEqual(review(),{items:[],truncated:false});
  flow.requiredChecks.push('other case','outside','private assertion');
  flow.requiredChecksByProject.android=['private assertion','private android'];
  writeFileSync(manifest,JSON.stringify([flow]));
  assert.deepEqual(review(),{items:[
    {file:'case.spec.ts',line:5,kind:'check-contract',flow:1,unconfirmed:4}
  ],truncated:false});
  writeFileSync(manifest,JSON.stringify([{...flow,grep:'(.*)+'}]));
  assert.deepEqual(review().items,[{file:'testlab.flows.json',line:1,kind:'check-contract',flow:1,unconfirmed:7}]);
  writeFileSync(manifest,JSON.stringify(Array.from({length:16},(_,i)=>({...flow,id:'flow'+i}))));
  assert.equal(review().items.length,12);
  assert.equal(review().truncated,true);
  writeFileSync(manifest,'[');
  assert.deepEqual(review(),{items:[],truncated:true});
});

test('first-use guidance separates drafting, dependencies, team checkout and existing tests',t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-start-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const tests=join(root,'suite');
  function stage(options={}) {
    const guide=gettingStarted({tests,...options},authoring(tests));
    assert.equal(guide.draft,true);
    if (['new','first_case','existing'].includes(guide.stage)) {
      assert.match(guide.next,/目标明确且权限足够时直接/);
      assert.match(guide.next,/用户要求先审/);
      assert.doesNotMatch(guide.next,/获同意再写入/);
    }
    return guide.stage;
  }
  assert.equal(stage(),'new');
  assert.equal(existsSync(tests),false);
  mkdirSync(tests);
  assert.equal(stage({team:{version:0}}),'new');
  assert.equal(stage({team:{version:3,issue:'checkout missing'}}),'review_team');
  mkdirSync(join(tests,'.testlab-init'));
  assert.equal(stage(),'busy');
  rmSync(join(tests,'.testlab-init'),{recursive:true});
  writeFileSync(join(tests,'README.md'),'keep me');
  assert.equal(stage(),'review');
  const config='playwright.config.ts';
  writeFileSync(join(tests,config),'throw Error("preflight must not run this")');
  assert.equal(stage({config}),'dependencies');
  assert.equal(stage({config,team:{version:1}}),'team_dependencies');
  assert.equal(stage({config,runner:true}),'first_case');
  writeFileSync(join(tests,'before.spec.ts'),'');
  assert.equal(stage({config,runner:true}),'existing');
  assert.equal(readFileSync(join(tests,'README.md'),'utf8'),'keep me');
});

test('a clean project starts without example cases or a preset endpoint',async t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-empty-'));
  const original=process.env.PATH;
  t.after(()=>{process.env.PATH=original;rmSync(root,{recursive:true,force:true});});
  const tests=join(root,'suite');
  // Exercise the real staging and move, with an offline stand-in for npm.
  writeFileSync(join(root,'npm'),'#!/bin/sh\nset -eu\nmkdir -p node_modules/@playwright/test\ntouch node_modules/@playwright/test/cli.js\n',{mode:0o700});
  process.env.PATH=root+':'+original;
  const info=await initProject(tests);
  assert.equal(info.config,'playwright.config.ts');
  assert.deepEqual(authoring(tests).specFiles,[]);
  assert.equal(existsSync(join(tests,'rules/coupon.json')),false);
  assert.deepEqual(JSON.parse(readFileSync(join(tests,'testlab.environments.json'),'utf8')),{});
  assert.equal(gettingStarted({...info,tests,runner:true},authoring(tests)).stage,'first_case');
  await assert.rejects(initProject(tests),/PROJECT_NOT_EMPTY/);
});

test('the offline agent-device skill and license match the installed SDK and upstream release',async()=>{
  const {createHash}=await import('node:crypto');
  const json=file=>JSON.parse(readFileSync(join(pkg,file),'utf8'));
  const manifest=json('dolina-plugin.json');
  const version=json('dist/agent-device-lock.json').packages[''].dependencies['agent-device'];
  assert.equal(version,'0.22.4');
  assert.equal(json('templates/project/package.json').devDependencies['agent-device'],version);
  const folder='skills/testlab/references/agent-device';
  assert.deepEqual(manifest.files.filter(path=>path.startsWith('skills/testlab/references/')&&path.endsWith('/SKILL.md')),
    [folder+'/SKILL.md']);
  // Raw upstream files at https://github.com/callstack/agent-device/tree/v0.22.4
  for(const [name,digest] of Object.entries({
    'SKILL.md':'4a3b326eb2be683a2a694761b9d8f4877d63b73261eca0884eaf1cd91a92184e',
    LICENSE:'64f25cb04776a886b0acd79fe7345a7ae09bed9952fa6774a5b2041ecba763f3',
  })){
    const file=folder+'/'+name;
    assert.ok(manifest.files.includes(file));
    assert.equal(createHash('sha256').update(readFileSync(join(pkg,file))).digest('hex'),digest);
  }
  assert.ok(!manifest.contributes.skills.includes(folder));
  assert.match(readFileSync(join(pkg,'skills/testlab/SKILL.md'),'utf8'),/references\/agent-device\/SKILL\.md/);
  assert.ok(readFileSync(join(pkg,'skills/testlab/references/devices.md'),'utf8').includes('/blob/v'+version+'/skills/agent-device/SKILL.md'));
});

test('draft review challenges incidental order, swallowed reads, fixed waits and circular expectations',async t=>{
  const {lookup}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-author-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const file=join(tests,'case.spec.ts');
  writeFileSync(file,`const pick='private value'
items.find(x=>x.name===pick)
const first=candidates[0]
record.filter(x=>x.active).at(0)
read().catch(()=>[])
function readValue(){try {read()} catch {return false}}
page.waitForTimeout(1000)
new Promise(resolve=>setTimeout(resolve,100))
lab.check({actual:after,expected:after})
test.setTimeout(30000)
const coordinate=rect[0]
try {read()} catch {throw Error('blocked')}
items.find(x=>x.name===requested)
lab.check({expected:before,actual:after})`);
  const review=lookup({tests}).review;
  assert.deepEqual(review.items.map(i=>i.kind),['fixed-candidate','fixed-position','fixed-position','error-as-state',
    'error-as-state','fixed-delay','fixed-delay','self-check']);
  assert.doesNotMatch(JSON.stringify(review),/private value/);
  writeFileSync(file,"rows[0]\n".repeat(42)+"read().catch(()=>null)");
  assert.equal(lookup({tests}).review.items[1].kind,'error-as-state');
});

test('a debug entry is selectable only from a trusted, literal kit import',async t=>{
  const {indexSuite}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-debug-entry-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const spec=join(tests,'sample.spec.ts');
  const entries=source=>{
    writeFileSync(spec,source);
    const index=indexSuite(tests);
    assert.deepEqual(index.skipped,[]);
    return index.files.get('sample.spec.ts').cases.map(c=>c.debugId);
  };
  const invocation="debugStep('try-1','title',async()=>{})";
  for(const declaration of [
    "function debugStep(){}",
    "import {debugStep} from './other'",
    "import {another as debugStep} from '@dolina/testlab'",
    "import type {debugStep} from '@dolina/testlab'",
    "import {type debugStep} from '@dolina/testlab'",
  ])assert.deepEqual(entries(declaration+'\n'+invocation),[undefined]);
  const prefix="import {debugStep} from '@dolina/testlab'\n";
  assert.deepEqual(entries(prefix+invocation),['try-1']);
  assert.deepEqual(entries(prefix+'function local(debugStep){'+invocation+'}'),[undefined]);
  for(const expr of ["'unsafe name'","'secret_code'","'1id'","name","'a'.repeat(2)","'"+"x".repeat(65)+"'"])
    assert.deepEqual(entries(prefix+invocation.replace("'try-1'",expr)),[undefined]);
});

test('branch review separates absent requirements from data-dependent labels without leaking values',async t=>{
  const {lookup}=await import(pathToFileURL(join(pkg,'dist/code-index.mjs')));
  const tests=mkdtempSync(join(tmpdir(),'testlab-branch-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const flow={id:'audit',title:'Selection',projects:['ios','android'],grep:'@audit$',
    requiredChecks:['private empty','private restored','private hidden','private fixed','private loop','private missing']};
  writeFileSync(join(tests,'testlab.flows.json'),JSON.stringify([flow]));
  const file='review.spec.ts';
  writeFileSync(join(tests,file),`throw Error('never import')
function verify(lab) {
  const label=before.length?'private restored':'private empty'
  lab.check({label})
}
test('sample @audit',async({lab})=>{
  verify(lab)
  if(visible) await lab.checkGroup([{label:'private hidden'}])
  if(enabled) await lab.check({label:'private fixed'})
  else await lab.check({label:'private fixed'})
  for(const item of rows) await lab.check({label:'private loop'})
})`);
  const review=lookup({tests}).review;
  assert.deepEqual(review.items,[
    {kind:'check-contract',file,line:6,flow:1,unconfirmed:1},
    {kind:'branch-check',file,line:3,flow:1,conditional:4},
  ]);
  assert.doesNotMatch(JSON.stringify(review),/private/);
  const caller=extra=>`function verify(lab){lab.check({label:'private loop'})}
function indirect(lab){verify(lab)}
test('sample @audit',async({lab})=>{
  if(ready)verify(lab)
  ${extra}
})`;
  writeFileSync(join(tests,file),caller(''));
  assert.deepEqual(lookup({tests}).review.items[1],{kind:'branch-check',file,line:4,flow:1,conditional:1});
  writeFileSync(join(tests,file),caller('indirect(lab)'));
  assert.equal(lookup({tests}).review.items.length,1);
  writeFileSync(join(tests,file),`test('sample @audit',async({lab})=>{
    const label='private empty'
    if(before.length)await lab.check({label})
    await lab.check({label})
    await lab.check({label:before.length?'private restored':'private restored'})
    await lab.checkGroup([{label:'private hidden'},{label:'private fixed'},{label:'private loop'},{label:'private missing'}])
  })`);
  assert.deepEqual(lookup({tests}).review,{items:[],truncated:false});
});

test('offline examples run from support with both linked and installed copies of the kit',t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab probe docs-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  cpSync(join(pkg,'templates/project'),root,{recursive:true});
  const plan=probePlan(authoring(root));
  const guide=readFileSync(join(pkg,'skills/testlab/references/authoring.md'),'utf8');
  const script=guide.match(/```js\n(import \{probeHelper,[\s\S]*?)\n```/)[1];
  const support=join(root,'support');
  mkdirSync(support,{recursive:true});
  const modules=join(root,'node_modules');
  mkdirSync(join(modules,'@dolina'),{recursive:true});
  symlinkSync(resolve('node_modules/@playwright'),join(modules,'@playwright'),'junction');
  const installed=join(modules,'@dolina/testlab');
  function run(code){
    writeFileSync(join(support,'probe.mjs'),code);
    return execFileSync(process.execPath,['support/probe.mjs'],{cwd:root,encoding:'utf8',timeout:15000});
  }
  cpSync(join(root,'kit'),installed,{recursive:true});
  for(const layout of ['copy','link']){
    if(layout==='link'){
      rmSync(installed,{recursive:true});
      symlinkSync(join(root,'kit'),installed,'junction');
    }
    assert.match(run(plan.membershipExample),/membership.*checked: 10/);
    const result=run(script);
    assert.match(result,/candidate.*checked: 10/);
    assert.match(result,/membership.*checked: 10/);
    assert.match(result,/recovery.*checked: 12/);
  }
});
