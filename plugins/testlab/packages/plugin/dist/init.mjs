import { execFile } from 'node:child_process';
import { constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { cp, mkdir, readdir, mkdtemp, rename, rm, copyFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { materializeSuite, readSuite, suiteDigest } from './team-files.mjs';
const template = fileURLToPath(new URL('../templates/project', import.meta.url));
const execute = promisify(execFile);

// Never run npm inside a downloaded checkout. Only a reviewed version of the
// currently bound suite may supply dependencies, never local lockfiles or rc files.
export async function prepareTeamDependencies(team, digest) {
  const project = team.directory;
  const destination = join(project, 'node_modules');
  function reviewed() {
    team.auth();
    const current = team.current;
    if (!current.version || team.directory !== project || typeof digest !== 'string' ||
        current.digest !== digest) throw Error('请先核对当前团队版本的摘要');
    const suite = readSuite(project);
    if (suiteDigest(suite) !== digest) throw Error('工作副本已变化，请重新核对');
    if (lstatSync(destination, {throwIfNoEntry:false})) throw Error('已有 node_modules，请保留原副本并重新取回版本');
    return suite;
  }
  const suite = reviewed();
  const manifest = suite.files.find(file => file.path === 'package.json');
  const pkg = manifest && JSON.parse(manifest.content.replace(/^\uFEFF/, ''));
  if (!pkg?.dependencies?.['@playwright/test'] && !pkg?.devDependencies?.['@playwright/test']) {
    throw Error('请在团队套件的 package.json 声明 @playwright/test');
  }
  // The private kit is a reviewed local dependency, never fetch a namesake.
  const kit = suite.files.find(file => file.path === 'kit/package.json');
  for (const value of [pkg, kit && JSON.parse(kit.content.replace(/^\uFEFF/, ''))]) {
    for (const deps of [value?.dependencies, value?.devDependencies, value?.peerDependencies]) {
      if (deps?.['@dolina/testlab'] && (deps['@dolina/testlab'] !== 'file:./kit' || !kit || value !== pkg)) {
        throw Error('请使用套件自带的 kit');
      }
    }
  }
  const stage = mkdtempSync(join(team.root, '.testlab-init-'));
  try {
    const work = join(stage,'project');
    materializeSuite(work, suite);
    const bin = dirname(process.execPath);
    const env = {PATH:bin + ':/usr/bin:/bin', HOME:stage, TMPDIR:stage};
    const flags = ['install','--ignore-scripts','--no-audit','--no-fund','--install-links',
      '--workspaces=false','--no-package-lock','--registry=https://registry.npmjs.org/',
      '--allow-directory=root','--allow-file=none','--allow-remote=none','--allow-git=none',
      '--prefix='+work,'--userconfig='+join(stage,'user.rc'),'--globalconfig='+join(stage,'global.rc'),
      '--cache='+join(homedir(),'.npm')];
    if (process.env.npm_config_offline === 'true' || process.env.NPM_CONFIG_OFFLINE === 'true') flags.push('--offline');
    try {
      await execute(join(bin,'npm'), flags, {cwd:work, env, timeout:120000});
    } catch {
      throw Error('测试依赖安装失败，请检查 npm 连接或离线缓存后重试');
    }
    const modules = join(work, 'node_modules');
    const cli = join(modules,'@playwright','test','cli.js');
    if (realpathSync.native(cli) !== cli || !lstatSync(cli).isFile()) throw Error('测试运行器无效');
    // A checkout, edit, or revocation during the download invalidates the install.
    reviewed();
    mkdirSync(destination, {mode:0o700});
    try { renameSync(modules, destination); }
    catch (error) { rmdirSync(destination); throw error; }
    return {state:'ready', dependenciesInstalled:true, digest};
  } finally { rmSync(stage,{recursive:true,force:true}); }
}

export async function initProject(project) {
  await mkdir(project, {recursive: true});
  const guard = join(project, '.testlab-init');
  try { await mkdir(guard); } catch (error) { if (error.code === 'EEXIST') throw Error('PROJECT_INIT_BUSY'); throw error; }
  let stage;
  const installed = [];
  try {
    const entries = await readdir(project);
    if (entries.some(name => !['.git', '.testlab-init'].includes(name))) throw Error('PROJECT_NOT_EMPTY');
    stage = await mkdtemp(join(guard, 'stage-'));
    // A new customer suite must not run DemoShop orders or the system Settings app.
    const examples=new Set(['rules/coupon.json','tests/mobile/settings.spec.ts','tests/api/checkout.spec.ts']);
    await cp(template, stage, {recursive:true,filter:path=>!examples.has(relative(template,path).replaceAll('\\','/'))});
    await execute('npm', ['install','--ignore-scripts','--no-audit','--no-fund','--install-links'], {cwd:stage, timeout:120000});
    const move = async (source, dest) => {
      for (const entry of await readdir(source,{withFileTypes:true})) {
        const from = join(source,entry.name), to = join(dest,entry.name);
        if (entry.isDirectory()) {
          await mkdir(to); installed.push(to);
          // node_modules may contain symlinks, preserve the npm-generated tree as a unit.
          if (entry.name === 'node_modules') await rename(from,to);
          else await move(from,to);
        } else { await copyFile(from,to,constants.COPYFILE_EXCL); installed.push(to); }
      }
    };
    await move(stage,project);
    return {state:'ready', projects:['api','ios','android'], config:'playwright.config.ts',tests:project,next:'在 tests/api 或 tests/mobile 编写首条用例。接口环境需要单独配置。'};
  } catch (error) {
    for (const path of installed.reverse()) await rm(path,{recursive:true,force:true});
    throw error;
  } finally { await rm(guard,{recursive:true,force:true}); }
}
