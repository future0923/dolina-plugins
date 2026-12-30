import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cpSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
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
  const count=()=>service.db.prepare('SELECT count(*) AS total FROM runs').get().total;
  const before=count();
  const unrelated=join(service.tests,'tests/mobile/other.spec.ts');
  writeFileSync(unrelated,'// another test');
  const mismatch=/CATALOG_DELIVERY_MISMATCH.*范围不一致.*原轮结果.*不要.*自动重跑/;
  await assert.rejects(verify(id),mismatch);
  const [latest]=(await workspace(service,{section:'overview'})).catalog;
  assert.notEqual(latest.catalogKey,catalogKey);
  await assert.rejects(readWorkspace(service,{catalogKey:latest.catalogKey,runId:id}),mismatch);
  assert.equal(service.report(id).acceptance.fullRegression,true);
  assert.equal(count(),before);
  rmSync(unrelated);
  assert.deepEqual((await verify(id)).delivery,delivery);
  writeFileSync(spec,'// new script');
  await assert.rejects(verify(id),mismatch);
});

test('one catalog entry can certify the selected project without certifying its peers or changing a replay',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'testlab-selected-')));
  const project=join(root,'project');
  mkdirSync(project);
  symlinkSync(realpathSync('node_modules'),join(project,'node_modules'),'junction');
  writeFileSync(join(project,'playwright.config.ts'),"export default {projects:[{name:'web'},{name:'api'}]}");
  writeFileSync(join(project,'example.spec.ts'),`
    import {test} from '@dolina/testlab';
    test('example @demo',async({lab},info)=>{
      await lab.check({label:'common',actual:1,expected:1});
      await lab.check({label:info.project.name,actual:true,expected:true});
    });
    test('other',async()=>{throw Error('catalog filter lost')});`);
  const file=join(project,'testlab.flows.json');
  const entry={id:'demo',title:'Example',grep:'@demo$',projects:['web','api'],requiredChecks:['common'],
    requiredChecksByProject:{web:['web'],api:['api']}};
  writeFileSync(file,JSON.stringify([entry]));
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  const [{catalogKey}]=(await workspace(service,{section:'overview'})).catalog;
  const request={requestId:randomUUID(),catalogKey,projects:['web'],purpose:'regression',environment:'local',
    catalogProjects:['forged']};
  const start=()=>service.start(request,undefined,'owner');
  const {runId}=start();
  await service.status({runId,waitFor:'completion'});
  const params=JSON.parse(service.row(runId).params);
  assert.deepEqual(params.catalogProjects,entry.projects);
  assert.equal(params.partialSelection,true);
  assert.deepEqual(params.requiredChecksByProject,{web:['web']});
  const {run,acceptance}=service.report(runId);
  assert.equal(run.state,'passed');
  assert.equal(acceptance.selectedRegression,true);
  assert.equal(acceptance.fullRegression,false);
  assert.deepEqual(acceptance.unselectedProjects,['api']);
  assert.deepEqual(acceptance.missingProjects,[]);
  const [resumed]=service.resumeRuns({},'owner').runs;
  assert.equal(resumed.selectedRegression,true);
  assert.deepEqual(resumed.unselectedProjects,['api']);
  const verify=()=>readWorkspace(service,{catalogKey,runId});
  assert.deepEqual((await verify()).delivery,{catalogKey,runId,title:entry.title,environment:'local',published:false,
    projects:['web'],scope:'selected',unselectedProjects:['api'],checks:2,unverified:[]});
  writeFileSync(file,JSON.stringify([{...entry,title:'Edited'}]));
  assert.equal(start().runId,runId);
  await assert.rejects(verify(),/CATALOG_DELIVERY_MISMATCH/);
  assert.equal(service.report(runId).acceptance.selectedRegression,true);
  // Legacy keys must still match byte for byte, even after the suite changed.
  delete params.catalogProjects;
  service.db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify(params),runId);
  assert.equal(start().runId,runId);
  assert.equal(service.report(runId).acceptance.selectedRegression,undefined);
  writeFileSync(file,JSON.stringify([entry]));
  await assert.rejects(verify(),/CATALOG_DELIVERY_MISMATCH/);
  writeFileSync(file,JSON.stringify([{...entry,special:true}]));
  const [special]=(await workspace(service,{section:'special'})).catalog;
  const launch=service.start({...request,catalogKey:special.catalogKey,requestId:randomUUID()},undefined,'owner');
  await service.status({runId:launch.runId,waitFor:'completion'});
  const proof=service.report(launch.runId).acceptance;
  assert.equal(proof.allVerified,true);
  assert.equal(proof.selectedRegression,undefined);
  assert.equal(proof.fullRegression,false);
  await assert.rejects(readWorkspace(service,{catalogKey:special.catalogKey,runId:launch.runId}),/CATALOG_DELIVERY_MISMATCH/);
});

test('selected receipts require a matching ordinary catalog contract and complete evidence on the chosen platform',async t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-selected-proof-'));
  const project=join(root,'project');
  exampleFreeProject(project);
  const service=new Runs(project,join(root,'data'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  writeFileSync(join(service.tests,'tests/mobile/example.spec.ts'),'// no device');
  const flow={id:'demo',title:'Example',projects:['ios','android'],requiredChecks:['common'],
    requiredChecksByProject:{ios:['one'],android:['two']}};
  writeFileSync(join(service.tests,'testlab.flows.json'),JSON.stringify([flow]));
  const [{catalogKey}]=(await workspace(service,{section:'overview'})).catalog;
  function record(options={},events={}) {
    const id=randomUUID(),now=new Date().toISOString();
    const params={catalogKey,catalogProjects:flow.projects,catalogId:flow.id,grep:null,partialSelection:true,
      environment:'local',projects:['android'],requiredChecks:['common'],requiredChecksByProject:{android:['two']},...options};
    service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(id,id,
      JSON.stringify(params),'passed',process.pid,now,now);
    for(let i=0;i<(events.retried?2:1);i++){
      service.append(id,{kind:'case.begin',caseId:'a',project:'android',title:flow.title});
      for(const label of events.checks??['common','two'])
        service.append(id,{kind:'check',caseId:'a',data:{label,expected:1,actual:1}});
      if(events.pending)service.append(id,{kind:'observe',caseId:'a',data:{kind:'restore',label:'data',value:'pending'}});
      service.append(id,{kind:'case.end',caseId:'a',result:'passed',outcome:'expected',baseline:events.baseline});
    }
    return id;
  }
  const verify=runId=>readWorkspace(service,{catalogKey,runId});
  const {delivery}=await verify(record());
  assert.deepEqual(delivery.projects,['android']);
  assert.deepEqual(delivery.unverified,['android']);
  assert.deepEqual(delivery.unselectedProjects,['ios']);
  assert.equal(delivery.checks,2);
  for(const options of [{caseTag:'demo'},{purpose:'debug'},{previous:'old'},{repair:{}},{writeOriginal:'old'},
    {unattended:true},{stability:{}},{catalogSpecial:true},{catalogProjects:undefined},{partialSelection:false}]){
    const id=record(options);
    assert.equal(service.report(id).acceptance.fullRegression,false);
    assert.notEqual(service.report(id).acceptance.selectedRegression,true);
    await assert.rejects(verify(id));
  }
  for(const options of [{catalogId:'other'},{grep:'changed'},{catalogProjects:['android','api']},
    {requiredChecks:[]},{requiredChecksByProject:{}},{team:{scope:'other'}}])
    await assert.rejects(verify(record(options)),/CATALOG_DELIVERY_MISMATCH/);
  for(const [params,events] of [[{},{checks:['common']}],[{},{retried:true}],[{},{pending:true}],
    [{},{baseline:{conflict:true}}],[{source:{platforms:{android:{revision:'requested'}}}},{}]]){
    const id=record(params,events);
    assert.equal(service.report(id).acceptance.selectedRegression,false);
    await assert.rejects(verify(id),/验收不完整/);
  }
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
