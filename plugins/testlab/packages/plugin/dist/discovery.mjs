// Loading a Playwright configuration executes project code. Only the explicit
// case_discover action calls this module's discover(), never a dashboard read.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {writeSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const maxRows=4096, maxBytes=2*1024*1024, maxReply=48*1024;
const invalid=()=>Error('DISCOVERY_FAILED · 请检查测试工程配置、项目名和用例声明');
const ambiguous='有重名或筛选不唯一，请在标题中加唯一标签后再发现用例。';

// Reporter in a separate process. Project console output, stack traces, steps,
// annotations, config and environment are never part of the receipt.
export default class DiscoveryReporter {
  printsToStdio(){return true;}
  onBegin(_config,suite) {
    const rows=[];
    let size=0,truncated=false;
    for(const test of suite.allTests()){
      const project=test.parent.project();
      if(project?.metadata?.testlab?.phase==='build')continue;
      // Playwright's matching string includes describe-level tags in place.
      // When filtering the project isn't yet nested in the empty root suite.
      // If the installed runner doesn't expose it we can't prove uniqueness.
      const row={project:project?.name,title:test.title,file:relative(process.cwd(),test.location.file),
        line:test.location.line,path:test.titlePath().slice(3,-1),match:test._grepTitleWithTags?.().replace(/^ /,'')};
      size+=Buffer.byteLength(JSON.stringify(row))+1;
      if(rows.length>=maxRows || size>maxBytes-128){truncated=true;break;}
      rows.push(row);
    }
    const buf=Buffer.from(JSON.stringify({rows,truncated}));
    let offset=0;
    while(offset<buf.length)offset+=writeSync(3,buf,offset,buf.length-offset);
  }
}

function list({tests,config},projects,temp) {
  const cli=join(tests,'node_modules','@playwright','test','cli.js');
  const args=[cli,'test','--list','--no-deps','--forbid-only','--pass-with-no-tests','--config',config,
    '--output',join(temp,'output'),'--reporter='+fileURLToPath(import.meta.url),...projects.map(p=>'--project='+p)];
  const detached=process.platform!=='win32';
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,args,{cwd:tests,detached,stdio:['ignore','ignore','ignore','pipe'],
      env:{PATH:process.env.PATH,LANG:process.env.LANG,HOME:temp,TMPDIR:temp,CFFIXED_USER_HOME:temp}});
    const chunks=[];
    let size=0,error;
    const stop=reason=>{
      error??=reason;
      try{if(detached&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}
      catch{/* Process already closed. */}
      child.stdio[3]?.destroy();
    };
    const timeout=setTimeout(()=>stop(Error('DISCOVERY_TIMEOUT · 用例发现超时，请检查配置和文件顶层代码')),10000);
    child.on('error',()=>stop(invalid()));
    child.stdio[3]?.on('error',()=>stop(invalid())).on('data',chunk=>{
      size+=chunk.length;
      if(size>maxBytes)return stop(invalid());
      chunks.push(chunk);
    });
    child.on('close',code=>{
      clearTimeout(timeout);
      if(error||code!==0)return reject(error??invalid());
      try{resolve(JSON.parse(Buffer.concat(chunks).toString()));}catch{reject(invalid());}
    });
  });
}

const clean=value=>typeof value==='string' && value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const privateText=/\b(?:bearer\s+|(?:token|password|secret|api[_-]?key)\s*[=:])|[\w.+-]+@[\w.-]+\.\w+|\d{11,}/i;
const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

function receipt({rows,truncated},projects) {
  if(!Array.isArray(rows)||rows.length>maxRows||typeof truncated!=='boolean')throw invalid();
  const groups=new Map(),names=new Map();
  let incomplete=truncated;
  for(const row of rows){
    const {project,title,file,line,path,match}=row;
    if(!projects.includes(project)||!clean(title)||!clean(file)||isAbsolute(file)||file.split(/[\\/]/).includes('..')||
        !Number.isSafeInteger(line)||line<=0||!Array.isArray(path)||!path.every(clean))throw invalid();
    const name=JSON.stringify([project,title.toLowerCase()]);
    names.set(name,(names.get(name)??0)+1);
    if(!clean(match))incomplete=true;
    const key=JSON.stringify([file,line,path,title]);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push({project,match,name});
  }
  const cases=[];
  let size=0;
  for(const [key,members] of groups){
    const [file,line,path,title]=JSON.parse(key);
    if(file.length>256||title.length>256||path.join(' ').length>256||privateText.test(key)){truncated=true;continue;}
    const item={title,file,line,projects:[...new Set(members.map(m=>m.project))],...(path.length&&{path})};
    if(incomplete||title.length>128){
      item.hint='未能验证唯一性，请缩小项目范围或在标题中加唯一标签。';
    }else{
      const grep='^(?:'+members.map(m=>escape(m.match)).join('|')+')$';
      const pattern=grep.length<=512&&!privateText.test(grep)?new RegExp(grep,'i'):undefined;
      if(pattern&&members.every(m=>names.get(m.name)===1)&&
         rows.filter(r=>item.projects.includes(r.project)&&pattern.test(r.match)).length===item.projects.length){
        const id='case-'+createHash('sha256').update(key).digest('hex').slice(0,16);
        item.flow={id,title,projects:item.projects,grep};
      }else item.hint=ambiguous;
    }
    size+=Buffer.byteLength(JSON.stringify(item))+1;
    if(cases.length>=64||size>maxReply-256){truncated=true;break;}
    cases.push(item);
  }
  return {cases,truncated,total:groups.size};
}

export async function discover(service,{projects}={}) {
  if(!Array.isArray(projects)||!projects.length||projects.length>16||new Set(projects).size!==projects.length||
     projects.some(p=>typeof p!=='string'||!/^[\w.-]{1,64}$/.test(p)))throw Error('DISCOVERY_PROJECTS_INVALID');
  const info=service.inspect(false);
  if(info.state!=='ready')throw Error('SETUP_REQUIRED');
  const temp=await mkdtemp(join(tmpdir(),'tl-list-'));
  try{
    const result=await list(info,projects,temp);
    try{return receipt(result,projects);}catch{throw invalid();}
  }finally{
    await rm(temp,{recursive:true,force:true,maxRetries:2});
  }
}

