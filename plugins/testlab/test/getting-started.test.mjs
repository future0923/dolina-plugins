import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {gettingStarted,authoring,authoringPolicy}=await import(pathToFileURL(join(pkg,'dist/workflow.mjs')));
const {initProject}=await import(pathToFileURL(join(pkg,'dist/init.mjs')));

test('the packaged skill and slash command honor the same scope as project preflight',()=>{
  const manifest=JSON.parse(readFileSync(join(pkg,'dolina-plugin.json'),'utf8'));
  const slash=manifest.contributes.slashCommands.find(command=>command.name==='test');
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
  for(const f of ['dist/coverage.cjs','dist/code-index.mjs'])assert.ok(manifest.files.includes(f));
  for(const text of [skill,docs,authoringPolicy])assert.match(text,/select\.step/);
  for(const name of ['ensurePage','waitPage','stateIn','sameRowAs','currentAccount','select.caseTag'])
    assert.ok(docs.includes(name),name);
  assert.match(docs,/accountPool/);
  assert.match(docs,/recoverRunId/);
  assert.doesNotMatch([skill,docs,slash.prompt,authoringPolicy].join('\n'),
    /直接分给两个临时成员|必须从第一轮调试|双端共用一份场景|先打通每端|即使完全访问|真机安装需另行确认|240 字内/);
  for (const text of [slash.prompt,skill]) {
    assert.match(text,/目标明确且(当前)?权限足够时直接/);
    assert.match(text,/用户要求先审/);
    assert.doesNotMatch(text,/也先确认本次方案|方案同意后编写|环境变量缺失或必须本人操作/);
  }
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
