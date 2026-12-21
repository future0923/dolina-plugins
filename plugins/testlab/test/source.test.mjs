import {stageDeviceStub} from './device-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {detectPlatforms,inspectProject,resolveSource} from '../packages/plugin/dist/source-config.mjs';

test('Gradle application IDs, aliases and catalog overrides are scoped to a checkout', t => {
  const root=mkdtempSync(join(tmpdir(),'testlab-android-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const scan=(name,script,expected,catalog='',ext='.kts')=>{
    const dir=join(root,name);
    mkdirSync(join(dir,'mobile'),{recursive:true});
    writeFileSync(join(dir,'settings.gradle'+ext),'');
    writeFileSync(join(dir,'mobile','build.gradle'+ext),script);
    if(catalog) {
      mkdirSync(join(dir,'gradle'));
      writeFileSync(join(dir,'gradle','libs.versions.toml'),catalog);
    }
    assert.deepEqual(detectPlatforms(dir),expected?{android:{build:'mobile'}}:{},name);
  };
  const alias=key=>'plugins { alias(libs.plugins.'+key+') }';
  scan('camel',alias('androidApplication'),true);
  scan('dotted',alias('android.application'),true);
  scan('id','plugins { id("com.android.application") }',true);
  scan('groovy',"plugins {\n id 'java'\n id 'com.android.application'\n}",true,'','');
  scan('legacy',"apply plugin: 'com.android.application'",true,'','');
  scan('custom',alias('mobile.app'),true,'[plugins]\nmobile-app = { version.ref="agp", id="com.android.application" }');
  scan('short',alias('custom'),true,"[plugins]\ncustom = 'com.android.application:8.0.0'");
  scan('override',alias('androidApplication'),false,'[plugins]\nandroidApplication={id="com.android.library"}');
  scan('library',alias('android.library'),false);
  scan('wrong-table',alias('custom'),false,'[libraries]\ncustom = { id="com.android.application" }');
  scan('unapplied','plugins { alias(libs.plugins.androidApplication) apply false }',false);
  scan('comment','/* id("com.android.application") */\n// alias(libs.plugins.androidApplication)\nplugins { id("com.android.library") }',false);
  scan('string','description = "android.application"',false);
});

test('project inspection scans associated Android sources when the project root is a backend checkout', t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'testlab-platforms-')));
  t.after(() => rmSync(temp, {recursive:true, force:true}));
  const backend = join(temp, 'backend');
  const android = join(temp, 'mobile');
  mkdirSync(backend, {recursive:true});
  mkdirSync(join(android, 'app'), {recursive:true});
  writeFileSync(join(backend, 'pom.xml'), '<project/>');
  writeFileSync(join(android, 'settings.gradle.kts'), 'rootProject.name = "mobile"');
  writeFileSync(join(android, 'app', 'build.gradle.kts'), 'plugins { id("com.android.application") }');
  const commit = directory => {
    const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding:'utf8'}).trim();
    git('init', '-qb', 'main');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'fixture');
  };
  commit(backend);
  commit(android);

  const inspected = inspectProject({root: backend, name: 'backend', dirs: [backend, android]}, undefined, {}, join(backend, 'testlab'));
  assert.equal(inspected.platformStatus.android.status, 'found');
  assert.equal(inspected.platformStatus.android.selected, android);
  assert.deepEqual(inspected.platformStatus.ios, {status:'missing', directories:[]});
  assert.equal(inspected.platforms.android.directory, android);
  assert.equal(inspected.directories.find(entry => entry.directory === backend).found.service, true);
});

test('source runs pin a tag before queueing, survive tag movement and stop on build failure',async () => {
  const temp=mkdtempSync(join(tmpdir(),'testlab-source-'));
  const repo=join(temp,'app'), project=join(temp,'tests');
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
  const originalDevice=process.env.TESTLAB_IOS_UDID;
  process.env.TESTLAB_IOS_UDID='build-failure-test';
  let service;
  try {
    mkdirSync(repo);mkdirSync(join(project,'node_modules/@playwright/test'),{recursive:true});
    writeFileSync(join(project,'playwright.config.ts'),'');
    writeFileSync(join(project,'node_modules/@playwright/test/cli.js'),"throw Error('runner should not start')");
    git('init','-q');writeFileSync(join(repo,'revision.txt'),'v1');git('add','.');
    const commit=()=>git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture');
    commit();git('tag','qa');const first=git('rev-parse','HEAD');
    writeFileSync(join(project,'testlab.sources.json'),JSON.stringify({apps:{shop:{repository:repo,ios:{
      directory:'.',command:[process.execPath,'-e',"process.exit(7)"],artifact:'app.app',appId:'fixture.app'
    }}}}));
    stageDeviceStub(join(temp,'records'));
    service=new Runs(project,join(temp,'records'));service.capacity=0;
    const args={requestId:'first',source:{app:'shop',revision:'qa'},environment:'local',projects:['ios']};
    const {runId}=service.start(args);
    writeFileSync(join(repo,'revision.txt'),'v2');git('add','.');commit();git('tag','-f','qa');
    assert.equal(service.start(args).runId,runId);
    assert.equal(service.report(runId).run.source.commit,first);
    assert.throws(()=>service.start({...args,source:{app:'shop',revision:'HEAD'}}),/CONFLICT/);
    assert.throws(()=>service.start({...args,requestId:'bad',source:{app:'shop',revision:'absent'}}));
    assert.equal(service.list().length,1);
    service.cancel(runId);
    const retry=service.retry({runId,requestId:'retry'});
    assert.equal(service.report(retry.runId).run.source.commit,first);
    service.capacity=1;service.dispatch();
    const result=await service.status({runId:retry.runId,waitFor:'completion',waitMs:10000});
    assert.equal(result.state,'error');
    assert.ok(service.report(retry.runId).errors.some(message=>message.includes(' 7 ')));
    assert.equal(service.report(retry.runId).cases.length,0);
    assert.equal(service.report(retry.runId).run.source.builds.length,0);

    // Cancel during a real child process, while the source worker holds the lease.
    const ready = join(temp, 'build-started');
    const stopped = join(temp, 'build-stopped');
    const script = `const fs=require('node:fs');
      process.on('SIGINT',()=>setTimeout(()=>{fs.writeFileSync(process.argv[2],'yes');process.exit(0)},150));
      fs.writeFileSync(process.argv[1],'yes');setInterval(()=>{},200);`;
    writeFileSync(join(project,'testlab.sources.json'),JSON.stringify({apps:{shop:{repository:repo,ios:{
      command:[process.execPath,'-e',script,ready,stopped],artifact:'app.app',appId:'fixture.app'
    }}}}));
    const active=service.start({...args,requestId:'cancel-build'});
    for(let count=0;count<100 && !existsSync(ready);count++)await delay(50);
    assert.ok(existsSync(ready));
    service.cancel(active.runId);
    const cancelled=await service.status({runId:active.runId,waitFor:'completion',waitMs:5000});
    assert.equal(cancelled.state,'cancelled');
    assert.ok(existsSync(stopped));
    assert.equal(service.report(active.runId).cases.length,0);
    assert.ok(!existsSync(join(service.dir,active.runId,'checkout')));
  } finally {
    if(originalDevice===undefined)delete process.env.TESTLAB_IOS_UDID;
    else process.env.TESTLAB_IOS_UDID=originalDevice;
    if(service){clearTimeout(service.queueTimer);service.db.close();}
    rmSync(temp,{recursive:true,force:true});
  }
});

test('source discovery follows the project, remembers a separate checkout, and isolates projects', t => {
  const temp = mkdtempSync(join(tmpdir(), 'testlab-bind-'));
  const repo = join(temp, 'shop');
  const nested = join(repo, 'qa');
  const separate = join(temp, 'tests');
  const records = join(temp, 'data');
  mkdirSync(nested, {recursive:true});
  mkdirSync(separate);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {encoding:'utf8'}).trim();
  const services = [];
  const open = project => {
    const instance = new Runs(project, records);
    services.push(instance);
    return instance;
  };
  t.after(() => {
    for (const instance of services) instance.db.close();
    rmSync(temp, {recursive:true, force:true});
  });
  git('init', '-qb', 'main');
  const same = open(nested);
  assert.equal(same.inspect().sourceRepository.state, 'unborn');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','--allow-empty','-qm','fixture');
  git('branch','qa/release');
  git('-c','user.name=Fixture','-c','user.email=test@localhost','tag','-am','release','qa-v1');
  const expected = same.inspect().sourceRepository;
  assert.equal(expected.repository, git('rev-parse','--show-toplevel'));
  assert.deepEqual(expected.branches, ['main','qa/release']);
  assert.deepEqual(expected.tags, ['qa-v1']);
  const split = open(separate);
  assert.equal(split.inspect().sourceRepository.state, 'chooseDirectory');
  const configuredTests = join(temp, 'configured');
  mkdirSync(configuredTests);
  writeFileSync(join(configuredTests, 'playwright.config.ts'), '');
  writeFileSync(join(configuredTests, 'testlab.sources.json'), JSON.stringify({apps:{shop:{repository:'../shop'}}}));
  const configured = open(configuredTests).inspect();
  assert.equal(configured.sourceRepository.origin, 'configured');
  assert.equal(configured.card.status.tone, 'done');
  assert.equal(configured.summary.kind, '分仓');
  assert.ok(configured.summary.source.includes(expected.head.slice(0,7)));
  split.bindSource({directory: nested});
  assert.throws(() => split.bindSource({directory: separate}), /Git/);
  const restored = open(separate).inspect().sourceRepository;
  assert.deepEqual(restored, {...expected, origin:'selected'});
  assert.equal(same.inspect().sourceRepository.origin, 'project');
  git('checkout', '--quiet', '--detach', 'qa-v1');
  assert.equal(split.inspect().sourceRepository.branch, null);
  assert.equal(split.inspect().sourceRepository.head, expected.head);
  assert.ok(!existsSync(join(separate, 'testlab.sources.json')));
});

test('projects with several directories map each platform to one checkout and remember the pick', t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'testlab-dirs-')));
  const services = [];
  t.after(() => {
    for (const instance of services) instance.db.close();
    rmSync(temp, {recursive:true, force:true});
  });
  const repo = (name, files) => {
    const dir = join(temp, name);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, '..'), {recursive:true});
      writeFileSync(join(dir, path), text);
    }
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding:'utf8'}).trim();
    git('init', '-qb', name === 'mall-android' ? 'develop' : 'main');
    git('add', '.');
    git('-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture');
    return {dir, git};
  };
  const android = {'settings.gradle.kts': '', 'app/build.gradle.kts': 'plugins { alias(libs.plugins.android.application) }'};
  const mall = repo('mall', {'README.md': 'mall'});
  const ios = repo('mall-ios', {'MallApp.xcworkspace/contents.xcworkspacedata': '', 'MallApp.xcodeproj/project.pbxproj': ''});
  const main = repo('mall-android', android);
  const legacy = repo('mall-android-legacy', android);
  const server = repo('mall-server', {'package.json': '{}'});
  ios.git('-c','user.name=Fixture','-c','user.email=test@localhost','tag','-am','release','v2.8');
  const project = {root: mall.dir, name: 'mall', dirs: [mall.dir, ios.dir, main.dir, legacy.dir, server.dir]};
  const service = new Runs(mall.dir, join(temp, 'records'));
  services.push(service);

  const first = service.inspect(true, project);
  assert.deepEqual(first.directories[1].tags, ['v2.8']);
  assert.deepEqual(first.directories[2].branches, ['develop']);
  assert.equal(first.tests, join(mall.dir, 'testlab'));
  assert.deepEqual(first.pending, [{platform:'android', candidates:[main.dir, legacy.dir]}]);
  assert.deepEqual(first.platformStatus.ios, {status:'found', directories:[ios.dir], selected:ios.dir});
  assert.deepEqual(first.platformStatus.android, {status:'ambiguous', directories:[main.dir, legacy.dir]});
  assert.equal(first.card.title, 'mall'.replace(/^/, '项目 · ') + ' · 5 个目录');
  assert.deepEqual(first.card.status, {text:'Android 有 2 个工程', tone:'pending'});
  assert.deepEqual(first.card.dirs.map(dir => dir.role), [
    '主目录 · 测试代码 `testlab/`', 'iOS · `MallApp.xcworkspace`', 'Android · `app`', 'Android · `app`', '接口服务']);
  assert.deepEqual(first.card.dirs[2].action, {kind:'call', label:'用于 Android', tool:'source_bind', arguments:{platform:'android', directory:main.dir}});
  assert.equal(first.card.dirs[1].detail, 'main · `' + ios.git('rev-parse', 'HEAD').slice(0, 7) + '`');
  assert.throws(() => service.start({requestId:'r', projects:['android'], environment:'local', source:{app:'mall', revision:'v2.8'}}, undefined, undefined, undefined, project), /Android 有 2 个工程/);
  assert.throws(() => service.bindSource({directory: server.dir, platform: 'android'}, project), /没有这个平台/);

  const picked = service.bindSource({directory: main.dir, platform: 'android'}, project);
  assert.deepEqual(picked.card.status, {text:'已记住', tone:'done'});
  assert.equal(picked.card.note, '按 mall 的目录记住，目录有增减时重新识别');
  assert.deepEqual([picked.card.dirs[3].role, picked.card.dirs[3].muted, picked.card.dirs[3].action], ['不参与构建', true, undefined]);
  assert.equal(picked.summary.source, `iOS mall-ios · main · \`${ios.git('rev-parse','HEAD').slice(0,7)}\` · Android mall-android · develop · \`${main.git('rev-parse','HEAD').slice(0,7)}\``);
  // Without the host's project the service falls back to the remembered directories and pick.
  assert.deepEqual(service.inspect(true).platforms.android.directory, main.dir);

  mkdirSync(join(mall.dir, 'testlab'));
  writeFileSync(join(mall.dir, 'testlab', 'testlab.sources.json'), JSON.stringify({apps:{mall:{
    ios:{command:['true'], artifact:'a.app', appId:'mall.ios'}, android:{command:['true'], artifact:'a.apk', appId:'mall.android'},
  }}}));
  const plan = resolveSource(mall.dir, {app:'mall', revision:'v2.8'}, ['ios','android'], undefined, join(mall.dir, 'testlab'),
    {ios: ios.dir, android: main.dir});
  assert.deepEqual([plan.platforms.ios.repository, plan.platforms.ios.revision], [ios.dir, 'v2.8']);
  assert.deepEqual([plan.platforms.android.repository, plan.platforms.android.revision, plan.platforms.android.commit],
    [main.dir, 'develop', main.git('rev-parse','HEAD')]);
  assert.equal(plan.commit, ios.git('rev-parse','v2.8^{commit}'));
  assert.throws(() => resolveSource(mall.dir, {app:'mall', revision:'absent'}, ['ios','android'], undefined, join(mall.dir, 'testlab'), {ios: ios.dir, android: main.dir}));

  main.git('update-ref', 'refs/remotes/origin/release', 'HEAD');
  const card = service.setTarget({platform:'android',branch:'release'}, project).card;
  assert.match(card.dirs[2].detail, /^测试 release · .+\n本地 develop · /);
  assert.equal(card.dirs[1].detail, picked.card.dirs[1].detail);
  const rememberedTarget = service.remembered().projects.find(entry => entry.root === mall.dir);
  assert.match(rememberedTarget.source, /Android 测试 release/);
  assert.match(rememberedTarget.source, /本地 .*Android mall-android · develop/);
  service.db.prepare('UPDATE project_summary SET body=? WHERE id=1').run(JSON.stringify({
    kind: '5 个目录', brief: '5 个目录', tests: '`testlab/`',
    source: 'iOS mall-ios · main · `stale` · Android mall-android · develop · `stale`',
  }));
  const inactiveReader = new Runs(ios.dir, join(temp, 'records'));
  services.push(inactiveReader);
  const inactiveTarget = inactiveReader.remembered().projects.find(entry => entry.root === mall.dir);
  assert.match(inactiveTarget.source, /Android 测试 release/);
  const resumed = new Runs(mall.dir, join(temp, 'records'));
  services.push(resumed);
  assert.equal(resumed.inspect(true).targets.android.ref,'refs/remotes/origin/release');
  assert.match(resumed.bindSource({platform:'android',directory:legacy.dir},project).targets.android.issue,/目录/);
  resumed.bindSource({platform:'android',directory:main.dir},project);
  resumed.setTarget({platform:'android',branch:'HEAD'},project);

  const single = new Runs(ios.dir, join(temp, 'records'));
  services.push(single);
  const same = single.inspect(true, {root: ios.dir, name: 'mall-ios', dirs: [ios.dir]}).card;
  assert.deepEqual(same.rows.map(row => row.label), ['测试代码', '业务源码', 'Git', '构建']);
  assert.deepEqual([same.rows[0].text, same.rows[1].text, same.rows[3].text, same.action], ['`testlab/` · 第一次写用例时新建', '同一个仓库', 'iOS `MallApp.xcworkspace`', undefined]);

  // Nested checkouts and an additional path within one checkout must not double-count apps.
  const combined = repo('mall/combined', {...android, 'Example.xcodeproj/project.pbxproj': ''});
  const nested = {...project, dirs: [mall.dir, combined.dir, join(combined.dir, 'app'), legacy.dir]};
  const choice = service.inspect(true, nested);
  assert.equal(choice.directories.length, 3);
  assert.equal(choice.platforms.ios.directory, combined.dir);
  assert.deepEqual(choice.pending[0].candidates, [combined.dir, legacy.dir]);
  assert.equal(choice.card.dirs[1].action.label, '用于 Android');
  service.inspect(true, project);
  service.db.exec("CREATE TRIGGER abort_delete BEFORE DELETE ON platform_sources BEGIN SELECT RAISE(ABORT, 'fixture'); END;");
  assert.throws(() => single.forget(mall.dir), /fixture/);
  service.db.exec("DROP TRIGGER abort_delete");
  assert.equal(service.picks().android, main.dir);

  const remembered = service.remembered().projects;
  assert.deepEqual(remembered.map(entry => [entry.name, entry.kind, entry.tests]), [['mall', '5 个目录', '`testlab/`'], ['mall-ios', '源码同仓', '`testlab/`']]);
  assert.deepEqual(single.forget(mall.dir).projects.map(entry => entry.name), ['mall-ios']);
  assert.deepEqual(service.picks(), {});
  assert.equal(service.sourceDirectory(), undefined);
});
