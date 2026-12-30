// Only the reviewed, in-repository template can become a trusted baseline.
// Never learn an upgrade source from a user's project or installed dependency.
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';

const dir=new URL('../packages/plugin/templates/project/kit/',import.meta.url);
const history=new URL('../packages/plugin/dist/kit-baselines.json',import.meta.url);
const entries=JSON.parse(readFileSync(history,'utf8'));
const files=readdirSync(dir,{withFileTypes:true});
const current={};
for(const file of files.sort((a,b)=>a.name<b.name?-1:1)){
  if(!file.isFile())throw Error('Expected a regular template file');
  current[file.name]=createHash('sha256').update(readFileSync(new URL(file.name,dir))).digest('hex');
}
if(!current['index.ts']||!current['package.json'])throw Error('Missing kit entry point');
const recorded=entries.some(row=>Object.keys(row).length===files.length&&files.every(f=>row[f.name]===current[f.name]));
if(!recorded){
  if(process.argv.length!==3||process.argv[2]!=='--record')
    throw Error('模板已变化。核对兼容性后运行 node script/record-kit-baseline.mjs --record');
  entries.push(current);
  writeFileSync(history,JSON.stringify(entries,null,2)+'\n');
}
