// Compare a trusted staged Test Lab release with the active installation.
// With --project, use only verified staged code to review a local kit.
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const dirs=process.argv.slice(2);
if(dirs.length!==2&&(dirs.length!==4||dirs[2]!=='--project'))
  throw Error('usage: node script/check-installed.mjs <staged> <installed> [--project <test-directory>]');
const [staged,installed]=dirs.slice(0,2).map(path=>realpathSync(path));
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
const result={checked:names.length,changed};
if(changed.length)process.exitCode=1;
else if(dirs[3]){
  const tests=realpathSync(dirs[3]);
  const config=JSON.parse(bytes(tests,'package.json').toString().replace(/^\uFEFF/,''));
  if((config.devDependencies?.['@dolina/testlab']??config.dependencies?.['@dolina/testlab'])!=='file:./kit')
    throw Error('仅支持依赖 file:./kit 的本地测试目录');
  const {kitReview}=await import(pathToFileURL(resolve(staged,'dist/kit-update.mjs')));
  const review=kitReview(tests);
  const ready=(()=>{try{return bytes(tests,'node_modules/@dolina/testlab/package.json').length>0;}catch{return false;}})();
  result.kit=review?{state:review.state,files:review.files}:{state:'current'};
  result.dependencyPresent=ready;
  if(review||!ready)process.exitCode=2;
}
console.log(JSON.stringify(result));
