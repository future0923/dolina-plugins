// Compare a trusted staged Test Lab release with the active installation.
// No plugin code is loaded and no project or account directories are read.
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute,relative,resolve,sep} from 'node:path';

const dirs=process.argv.slice(2);
if(dirs.length!==2)throw Error('usage: node script/check-installed.mjs <staged> <installed>');
const [staged,installed]=dirs.map(path=>realpathSync(path));
if(staged===installed)throw Error('请分别指定装配目录和安装目录');
function bytes(root,name) {
  const file=realpathSync(resolve(root,name));
  const path=relative(root,file);
  if(!path||isAbsolute(path)||path==='..'||path.startsWith('..'+sep)||!statSync(file).isFile())
    throw Error('无效的发布文件');
  return readFileSync(file);
}
const manifest='dolina-plugin.json';
const pkg=JSON.parse(bytes(staged,manifest));
if(pkg.id!=='testlab.mobile'||!Array.isArray(pkg.files)||!pkg.files.includes('skills/testlab/SKILL.md'))
  throw Error('请指定已装配的 Test Lab 插件');
const names=[manifest,...pkg.files];
const changed=names.filter(name=>{
  const source=bytes(staged,name);
  try {return !source.equals(bytes(installed,name));} catch {return true;}
});
console.log(JSON.stringify({checked:names.length,changed}));
if(changed.length)process.exitCode=1;
