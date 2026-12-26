import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cpSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {openTeam} from '../packages/plugin/dist/team.mjs';
import {bindTeam} from './team-helper.mjs';
import {readSuite,suiteDigest} from '../packages/plugin/dist/team-files.mjs';
import {workspace,readWorkspace} from '../packages/plugin/dist/workspace.mjs';

const template=fileURLToPath(new URL('../packages/plugin/templates/project',import.meta.url));
function exampleFreeProject(dir) {
  cpSync(template,dir,{recursive:true,filter:path=>!['rules','tests'].includes(relative(template,path))});
  mkdirSync(join(dir,'tests','mobile'),{recursive:true});
}

for(const team of [false,true]) test(`empty ${team?'team draft':'local project'} is a valid catalog until the first case`,async t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-empty-'));
  const project=join(root,'project');
  mkdirSync(project);
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.team?.close();service.db.close();rmSync(root,{recursive:true,force:true});});
  if(team) {
    bindTeam(service.paths,{project:'qa',actor:'runner'});
    service.team=openTeam(service.paths);
  }
  const overview=()=>workspace(service,{section:'overview'});
  const empty=async()=>{
    const page=await overview();
    assert.deepEqual(page.catalog,[]);
    assert.ok(!Object.hasOwn(page,'catalogIssue'));
  };
  await empty();
  mkdirSync(service.tests,{recursive:true});
  await empty();
  exampleFreeProject(service.tests);
  await empty();
  assert.throws(()=>readSuite(service.tests),{code:'NO_TEST_CASES'});
  if(team) assert.equal(service.team.status().draftState,'awaiting_first_case');

  const file=join(service.tests,'testlab.flows.json');
  for(const bad of ['{','[{}]',JSON.stringify([{id:'absent',title:'Missing',projects:['ios']}])]) {
    writeFileSync(file,bad);
    assert.ok((await overview()).catalogIssue);
  }
  rmSync(file);
  writeFileSync(join(service.tests,'testlab.environments.json'),'{"dev":{}}');
  assert.ok((await overview()).catalogIssue);
  writeFileSync(join(service.tests,'testlab.environments.json'),'{}');
  await empty();

  const spec=join(service.tests,'tests/mobile/first.spec.ts');
  writeFileSync(spec,"throw Error('do not execute when reading the catalog');");
  const page=await overview();
  assert.equal(page.catalog.length,1);
  assert.equal(page.catalog[0].title,'first');
  assert.deepEqual(page.catalog[0].projects,['ios','android']);
  if(team) {
    const suite=readSuite(service.tests);
    service.team.use(suite,1,suiteDigest(suite));
    rmSync(join(service.tests,'tests/mobile/first.spec.ts'));
    assert.ok((await overview()).catalogIssue);
  }
});

test('delivery is bound to current suite, all declared checks, project and formal run',async t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-delivery-'));
  const project=join(root,'project');
  exampleFreeProject(project);
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  const spec=join(service.tests,'tests/mobile/example.spec.ts');
  writeFileSync(spec,'// sample');
  const projects=['ios','android'],title='Example',requiredChecks=['verified'];
  writeFileSync(join(service.tests,'testlab.flows.json'),JSON.stringify([{id:'demo',title,projects,requiredChecks}]));
  const [{catalogKey}]=(await workspace(service,{section:'overview'})).catalog;
  function record(options={},missing=false) {
    const id=randomUUID(),now=new Date().toISOString();
    const params={catalogKey,environment:'local',projects,requiredChecks,...options};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,
      JSON.stringify(params),'passed',process.pid,now,now);
    for(const project of projects) {
      service.append(id,{kind:'case.begin',caseId:project,project,title});
      if(!missing || project==='ios') service.append(id,{kind:'check',caseId:project,data:{label:'verified',expected:1,actual:1}});
      service.append(id,{kind:'case.end',caseId:project,result:'passed',outcome:'expected'});
    }
    return id;
  }
  const verify=runId=>readWorkspace(service,{catalogKey,runId});
  const id=record();
  const {delivery}=await verify(id);
  assert.deepEqual(delivery,{title,projects,environment:'local',catalogKey,runId:id,published:false,checks:2,unverified:projects});
  for (const invalid of [{purpose:'debug'},{previous:'partial'},{team:{scope:'other'}},{catalogKey:'stale'},{projects:['ios']}])
    await assert.rejects(verify(record(invalid)));
  await assert.rejects(verify(record({},true)),/验收不完整/);
  writeFileSync(spec,'// new script');
  await assert.rejects(verify(id),/范围不一致/);
});

test('case details show saved checks by platform and literal plans, without evaluating source',async t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-definition-'));
  const project=join(root,'project');
  mkdirSync(project);
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  exampleFreeProject(service.tests);
  const spec=join(service.tests,'tests/mobile/example.spec.ts');
  const page=async()=> (await workspace(service,{section:'overview'})).catalog[0];
  const code="throw Error('never execute');\n";
  writeFileSync(spec,code+"const one='准备', rest=['打开','关闭'] as const;\ntest('Demo @demo',planSteps(one,...rest),async()=>{});");
  assert.deepEqual((await page()).definition.steps,['准备','打开','关闭']);
  writeFileSync(spec,code+"test('Demo @demo',async()=>{await test.step('固定步骤', async()=>{});});");
  assert.deepEqual((await page()).definition.steps,['固定步骤']);
  writeFileSync(spec,code+"test('Demo @demo',planSteps(readTitle()),async()=>{});");
  assert.equal((await page()).definition.steps,undefined);
  const flow={id:'demo',projects:['ios','android'],title:'Demo',grep:'@demo$',
    requiredChecks:['公共'],requiredChecksByProject:{android:['安卓']}};
  writeFileSync(join(service.tests,'testlab.flows.json'),JSON.stringify([flow]));
  const actual=(await page()).definition;
  assert.deepEqual(actual,{checks:['公共'],byProject:{android:['安卓']},
    source:relative(service.project,spec).replaceAll('\\','/'),line:2});
  writeFileSync(join(service.tests,'tests/mobile/another.spec.ts'),"test('Unrelated @demo',async()=>{});");
  assert.equal((await page()).definition.source,undefined);
});
