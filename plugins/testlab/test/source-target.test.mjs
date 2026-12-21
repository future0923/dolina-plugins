import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {resolveSource} from '../packages/plugin/dist/source-config.mjs';

test('platform targets survive reopening, resolve live refs and never switch the project checkout', t => {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'testlab-refs-')));
  const root=join(tmp,'sample'), data=join(tmp,'data');
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  const spec={command:['true'],artifact:'demo',appId:'demo'};
  for(const [file,contents] of Object.entries({
    'Example.xcworkspace/contents.xcworkspacedata':'',
    'app/build.gradle.kts':'plugins { id("com.android.application") }',
    'settings.gradle.kts':'',
    'testlab/testlab.sources.json':JSON.stringify({apps:{sample:{ios:spec,android:spec}}}),
  })) {
    mkdirSync(join(root,file,'..'),{recursive:true});
    writeFileSync(join(root,file),contents);
  }
  git('init','-qb','main');
  git('add','.');
  const commit=()=>git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','--allow-empty','-qm','fixture');
  commit();
  const tip=git('rev-parse','HEAD');
  const ref='refs/remotes/origin/release/demo';
  git('update-ref',ref,tip);
  commit();
  const head=git('rev-parse','HEAD');
  let service=new Runs(root,data);
  t.after(()=>{service.db.close();rmSync(tmp,{recursive:true,force:true});});
  const set=branch=>service.setTarget({platform:'android',branch});
  const resolve=(revision,saved=service.targets())=>resolveSource(root,{app:'sample',revision},['ios','android'],undefined,service.tests,{},saved);
  assert.deepEqual(service.inspect().targets,{});
  assert.throws(()=>set('main~1'));
  git('update-ref','refs/remotes/second/release/demo',head);
  assert.throws(()=>set('release/demo'),/多个远端/);
  assert.equal(set('origin/release/demo').targets.android.ref,ref);
  git('update-ref','-d','refs/remotes/second/release/demo');
  set('release/demo');
  service.db.close();
  service=new Runs(root,data);
  const target=service.inspect().targets.android;
  assert.equal(target.commit,tip);
  const frozen=resolve();
  assert.equal(frozen.platforms.android.commit,tip);
  assert.equal(frozen.platforms.ios.commit,head);
  assert.equal(resolve('main').platforms.android.commit,head);
  assert.throws(()=>resolve(undefined,{android:{...target,repository:tmp}}),/源码目录/);
  git('update-ref',ref,head);
  assert.equal(resolve().platforms.android.commit,head);
  assert.equal(frozen.platforms.android.commit,tip);
  git('update-ref','-d',ref);
  assert.match(service.inspect().targets.android.issue,/不可用/);
  assert.throws(()=>resolve(),/不可用/);
  assert.deepEqual(set('HEAD').targets,{});
  assert.equal(resolve().platforms.android.commit,head);
  assert.equal(git('branch','--show-current'),'main');
  assert.equal(git('rev-parse','HEAD'),head);
});
