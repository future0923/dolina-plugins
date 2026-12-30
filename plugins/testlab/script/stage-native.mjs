// Assemble an installable local service for the build machine. The source
// manifest stays usable on machines that have not handed off a database.
import './record-kit-baseline.mjs';
import {chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const workspace = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const [output,profile='release',...extra] = process.argv.slice(2);
if (!output || !['debug','release'].includes(profile) || extra.length)
  throw Error('usage: node script/stage-native.mjs <new-directory> [debug|release]');
const target = resolve(process.env.CARGO_TARGET_DIR || join(workspace,'target'));
const writer = join(realpathSync(join(target,profile)),'testlab-writer' + (process.platform === 'win32' ? '.exe' : ''));
const source = join(workspace,'packages/plugin');
const file = 'dolina-plugin.json';
const executable = 'bin/testlab-writer' + (process.platform === 'win32' ? '.exe' : '');
const manifest = JSON.parse(readFileSync(join(source,file),'utf8'));
const dest = resolve(output);
const info = lstatSync(writer);
if (!info.isFile() || !info.size || info.size > 8*1024*1024 || (process.platform !== 'win32' && !(info.mode & 0o100)))
  throw Error('需要该平台可执行的 testlab-writer，大小上限 8 MiB');

// Do not overlay a previous build, an installed copy, or a user directory.
mkdirSync(dest,{mode:0o700});
try {
  for (const name of manifest.files) {
    const from = join(source,name);
    if (!from.startsWith(source+sep) || realpathSync(from)!==from || !lstatSync(from).isFile())
      throw Error('Invalid plugin file: '+name);
    const to = join(dest,name);
    mkdirSync(dirname(to),{recursive:true});
    if (name === 'dist/code-index.mjs') {
      const bundle=execFileSync(process.execPath,[join(workspace,'script/bundle-driver.mjs'),'index'],{maxBuffer:8*1024*1024});
      writeFileSync(to,bundle,{flag:'wx'});
      const index=await import(pathToFileURL(to));
      if(['indexSuite','lookup','extract','locatorEdit','publishLocator'].some(key=>typeof index[key]!=='function'))throw Error('Test Lab 缺少代码索引');
    } else if (name === 'dist/mysql-driver.mjs') {
      const bundle = execFileSync(process.execPath, [join(workspace,'script/bundle-driver.mjs')], {maxBuffer:8*1024*1024});
      writeFileSync(to,bundle,{flag:'wx'});
      const driver = await import(pathToFileURL(to));
      if (typeof driver.request !== 'function' || typeof driver.casesOf !== 'function')
        throw Error('Test Lab 团队驱动缺少导出');
    } else copyFileSync(from,to,constants.COPYFILE_EXCL);
  }
  mkdirSync(join(dest,'bin'));
  const binary = join(dest,executable);
  copyFileSync(writer,binary,constants.COPYFILE_EXCL);
  chmodSync(binary,0o755);
  const digest = createHash('sha256').update(readFileSync(binary)).digest('hex');
  writeFileSync(binary+'.sha256',digest+'\n',{flag:'wx'});
  manifest.api = '^1.6';
  manifest.files.push(executable,executable+'.sha256');
  manifest.executables = [executable];
  // Keep the TLS stack optimized even when staging a debug writer.
  const capture=executable.replace('writer','capture');
  const proxy=join(target,'release',capture.slice(4));
  const stat=lstatSync(proxy);
  if(!stat.isFile()||stat.size>8*1024*1024||!stat.size)throw Error('无效的网络代理程序');
  copyFileSync(proxy,join(dest,capture),constants.COPYFILE_EXCL);
  chmodSync(join(dest,capture),0o755);
  writeFileSync(join(dest,capture)+'.sha256',createHash('sha256').update(readFileSync(proxy)).digest('hex')+'\n',{flag:'wx'});
  manifest.files.push(capture,capture+'.sha256');
  manifest.executables.push(capture);
  writeFileSync(join(dest,file),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({directory:dest,platform:process.platform,arch:process.arch,profile,sha256:digest}));
} catch (error) {
  rmSync(dest,{recursive:true,force:true});
  throw error;
}
