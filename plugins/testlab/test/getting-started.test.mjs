import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const pkg=resolve(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const {gettingStarted,authoring}=await import(pathToFileURL(join(pkg,'dist/workflow.mjs')));
const {initProject}=await import(pathToFileURL(join(pkg,'dist/init.mjs')));

test('first-use guidance separates drafting, dependencies, team checkout and existing tests',t=>{
  const root=mkdtempSync(join(tmpdir(),'testlab-start-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const tests=join(root,'suite');
  function stage(options={}) {
    const guide=gettingStarted({tests,...options},authoring(tests));
    assert.equal(guide.draft,true);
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
