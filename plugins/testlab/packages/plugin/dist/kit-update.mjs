// A project has its own copy of the kit. Package versions are not a reliable
// freshness check during development. Only accept whole, known distributions.
import {createHash,randomUUID} from 'node:crypto';
import {constants,copyFileSync,linkSync,lstatSync,readFileSync,readdirSync,realpathSync,
  renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readSuite,suiteDigest} from './team-files.mjs';
import {editSuite} from './resource-lock.mjs';

const template=fileURLToPath(new URL('../templates/project/kit',import.meta.url));
const dependency='node_modules/@dolina/testlab';
const hash=value=>createHash('sha256').update(value).digest('hex');
const changed=()=>Error('KIT_CHANGED · 工程或模板已变化，请重新检查');
const review='项目工具包或安装副本有定制、缺失或路径异常，请核对差异并保留本地修改。';
const stat=path=>lstatSync(path,{throwIfNoEntry:false});
function read(path){
  const s=stat(path);
  if(!s?.isFile()||s.nlink!==1||s.size>512*1024||realpathSync(path)!==path)throw changed();
  return readFileSync(path);
}

function installed(root){
  for(const folder of ['node_modules','node_modules/@dolina',dependency]){
    const path=join(root,folder),s=stat(path);
    if(!s)return 'missing';
    if(folder===dependency&&s.isSymbolicLink()&&realpathSync(path)===join(root,'kit'))return 'linked';
    if(!s.isDirectory()||realpathSync(path)!==path)throw changed();
  }
  return 'copy';
}

function inspect(tests){
  let root;
  try{
    root=realpathSync(tests);
    const pkg=JSON.parse(read(join(root,'package.json')).toString().replace(/^\uFEFF/,''));
    if((pkg.devDependencies?.['@dolina/testlab']??pkg.dependencies?.['@dolina/testlab'])!=='file:./kit')return;
  }catch{return;}
  const files=[],writes=[],inputs=[root];
  const digest=()=>hash(JSON.stringify(inputs));
  try{
    const names=readdirSync(template).sort();
    const target=names.map(name=>read(join(template,name)));
    const hashes=target.map(hash);
    inputs.push(names,hashes);
    const mode=installed(root);
    inputs.push(mode);
    let trusted=true;
    for(const dir of mode==='copy'?['kit',dependency]:['kit']){
      const folder=join(root,dir),s=lstatSync(folder);
      if(!s.isDirectory()||realpathSync(folder)!==folder)throw changed();
      const current=names.map(name=>stat(join(folder,name))?read(join(folder,name)):null);
      const actual=current.map(bytes=>bytes&&hash(bytes));
      inputs.push([s.dev,s.ino,actual]);
      if(actual.every((v,i)=>v===hashes[i]))continue;
      const previous=JSON.parse(readFileSync(new URL('./kit-baselines.json',import.meta.url),'utf8'));
      trusted &&= previous.some(base=>base['index.ts']&&base['package.json']&&Object.keys(base).every(name=>names.includes(name))&&
        names.every((name,i)=>(base[name]??null)===actual[i]));
      names.forEach((name,i)=>{
        if(actual[i]===hashes[i])return;
        const file=dir+'/'+name;
        files.push(file);
        writes.push({file,before:actual[i],after:hashes[i],bytes:target[i]});
      });
    }
    if(!files.length)return;
    const suite=readSuite(tests,{complete:true});
    inputs.push(suiteDigest(suite));
    // Validate the resulting suite (including additions, size and path collisions)
    // before the first edit. The installed copy is outside the portable suite.
    const next=new Map(suite.files.map(f=>[f.path,f.content]));
    for(const w of writes)if(w.file.startsWith('kit/'))next.set(w.file,w.bytes.toString());
    const result=suiteDigest({...suite,files:Array.from(next,([path,content])=>({path,content}))});
    if(trusted&&writes.length<=64)return {info:{state:'upgrade',digest:digest(),files,next:'可在工程空闲时同步内置工具包，保留用例与其他文件。'},writes,result,mode};
  }catch{
    // An invalid installation must still invalidate a review when the suite changes.
    try{inputs.push(suiteDigest(readSuite(tests)));}catch{}
  }
  return {info:{state:'review',digest:digest(),files:files.length?files:['kit',dependency],next:review}};
}

export function kitReview(tests){return inspect(tests)?.info;}

function idle(service){
  if(service.team)throw Error('KIT_REVIEW · 仅限本地工程，请先断开团队套件');
  if(service.active?.size||service.waiting?.size||service.db?.prepare('SELECT 1 FROM runs WHERE ended IS NULL LIMIT 1').get())
    throw Error('REUSE_BUSY · 请等待工程内的运行和排队任务结束');
}

// Never overwrite a path recreated by an editor, even during rollback.
function publish(source,path){
  try{linkSync(source,path);}
  catch(error){
    if(!['EPERM','ENOTSUP','ENOSYS','EOPNOTSUPP'].includes(error.code))throw error;
    copyFileSync(source,path,constants.COPYFILE_EXCL);
  }
  unlinkSync(source);
}

export function upgradeKit(service,digest){
  idle(service);
  if(!digest)throw changed();
  return editSuite(service,(root,record)=>{
    idle(service);
    const plan=inspect(service.tests);
    if(!plan||plan.info.digest!==digest||realpathSync(service.tests)!==root)throw changed();
    if(!plan.writes)throw Error('KIT_REVIEW · '+review);
    const journal=record(plan.writes.map(({file,before,after})=>({file,before,after})));
    const staged=[];
    try{
      for(const {file,before,after,bytes} of plan.writes){
        const path=join(root,file),prefix=path+'.'+randomUUID();
        const item={path,before,after,temp:prefix+'.tmp',backup:prefix+'.previous'};
        if(realpathSync(dirname(path))!==dirname(path)||(before!==null&&hash(read(path))!==before))throw changed();
        writeFileSync(item.temp,bytes,{flag:'wx',mode:before===null?0o600:lstatSync(path).mode&0o777});
        staged.push(item);
        if(before!==null){
          renameSync(path,item.backup);
          item.saved=true;
          if(hash(read(item.backup))!==before)throw changed();
        }
        publish(item.temp,path);
        item.done=true;
      }
      idle(service);
      if(realpathSync(service.tests)!==root||installed(root)!==plan.mode||inspect(service.tests)||
          suiteDigest(readSuite(service.tests))!==plan.result)throw changed();
      for(const item of staged)if(item.saved&&hash(read(item.backup))!==item.before)throw changed();
      journal.complete();
    }catch{
      let conflict=false;
      for(const item of staged.reverse()){
        try{
          if(realpathSync(dirname(item.path))!==dirname(item.path))throw changed();
          if(item.done){
            if(hash(read(item.path))!==item.after)throw changed();
            renameSync(item.path,item.temp);
            if(hash(read(item.temp))!==item.after){publish(item.temp,item.path);throw changed();}
          }
          if(item.saved)publish(item.backup,item.path);
          if(stat(item.temp)&&hash(read(item.temp))===item.after)unlinkSync(item.temp);
        }catch{conflict=true;}
      }
      if(conflict)throw Error('REUSE_UNCONFIRMED · 请核对并发修改和同目录 .previous 备份');
      journal.complete();
      throw Error('KIT_CHANGED · 同步未完成，已回退，请检查工程和目录权限');
    }
    try{
      for(const item of staged)if(item.saved){
        if(hash(read(item.backup))!==item.before)throw changed();
        unlinkSync(item.backup);
      }
    }catch{throw Error('KIT_REVIEW · 已完成同步，请核对同目录 .previous 备份');}
    return {updated:true,files:plan.info.files};
  });
}
