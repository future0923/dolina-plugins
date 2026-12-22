// Build a bounded graph from source, never by importing a user's tests.
import {parse} from '@babel/parser';
import babel from '@babel/traverse';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,realpathSync,readdirSync,readFileSync,writeFileSync,renameSync,unlinkSync,mkdirSync,rmdirSync} from 'node:fs';
import {join,posix,dirname} from 'node:path';

const traverse=babel.default??babel;
const hash=text=>createHash('sha256').update(text).digest('hex');
const script=/\.[cm]?[jt]sx?$/;
const spec=/\.(spec|test)\.[cm]?[jt]sx?$/;
const roots=new Set(['test','tests','helpers','shared','pages','rules','flows','support','fixtures','utils','e2e']);
const excluded=/^(node_modules|dist|build|coverage|artifacts|reports|test-results|playwright-report|output)$/i;
const privatePath=/(?:^|[./_-])(?:credentials?|secrets?|passwords?|tokens?|storage[-_]?state|auth[-_]?state|private[-_]?key|cookies?|id_rsa)(?:[./_-]|$)/i;
const unsafe=/[\x00-\x1f\x7f]|[\\:@]|\d{7,}|[a-z0-9+/=_-]{48,}|bearer\s|password|secret|token|credential|cookie|authorization|密码|验证码|私钥/i;
const safeName=name=>typeof name==='string' && name.length<=80 && !unsafe.test(name);
const isFunction=n=>['FunctionDeclaration','ArrowFunctionExpression','FunctionExpression'].includes(n?.type);
const literal=n=>n?.type==='StringLiteral'?n.value:n?.type==='TemplateLiteral'&&!n.expressions.length?n.quasis[0].value.cooked:undefined;
const nameOf=n=>n?.type==='Identifier'?n.name:undefined;
const loc=n=>n.loc.start.line;
function syntax(code,file) {
  return parse(code,{sourceType:'unambiguous',attachComment:true,plugins:['typescript',...(/x$/.test(file)?['jsx']:[])]});
}

function sources(tests) {
  const files=new Map(), skipped=[];
  let count=0, bytes=0, truncated=false;
  const root=realpathSync(tests);
  if(lstatSync(tests).isSymbolicLink())throw Error('测试目录不能是符号链接');
  function scan(dir,depth) {
    if(depth>10){truncated=true;return;}
    const items=readdirSync(join(root,dir),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));
    for(const item of items) {
      if(++count>3000||files.size>=512||bytes>3*1024*1024){truncated=true;return;}
      const name=item.name, file=posix.join(dir,name);
      if(name.startsWith('.')||excluded.test(name)||privatePath.test(file)||unsafe.test(name)||item.isSymbolicLink())continue;
      if(item.isDirectory() && (dir||roots.has(name))) {scan(file,depth+1);continue;}
      if(!item.isFile()||!script.test(name)||/\.d\.[cm]?ts$/.test(name)||!dir&&!spec.test(name))continue;
      const path=join(root,file), stat=lstatSync(path);
      if(stat.size>256*1024||!stat.isFile()||stat.nlink!==1||realpathSync(path)!==path){skipped.push(file);continue;}
      const code=readFileSync(path,'utf8');
      bytes+=stat.size;
      files.set(file,{file,code,digest:hash(code),imports:new Map(),exports:new Map(),deps:new Set()});
    }
  }
  scan('',0);
  return {root,files,skipped,truncated};
}

function resolveFile(files,file,source) {
  if(!source?.startsWith('.'))return;
  const base=posix.join(posix.dirname(file),source);
  const options=[base,base.replace(/\.([cm]?)js$/i,'.$1ts')];
  for(const ext of ['ts','js','mts','mjs','cts','cjs','tsx','jsx'])options.push(base+'.'+ext,base+'/index.'+ext);
  return options.find(f=>files.has(f));
}
// Only explicit search tags and static fragments of step labels enter the index.
// Never interpolate variables, inspect argument values or return arbitrary comments.
function tags(stmt) {
  const host=stmt.parentPath.isExportDeclaration()?stmt.parentPath:stmt;
  const text=host.node.leadingComments?.at(-1)?.value??'';
  const purpose=text.match(/@purpose[ \t]+([^\n*@]{2,80})/)?.[1]?.trim();
  const platforms=(text.match(/@platform[ \t]+([^\n*@]{2,80})/)?.[1]??'').split(/[, \t]+/).filter(v=>/^[a-z][a-z0-9_-]{1,24}$/i.test(v)&&safeName(v));
  return {words:safeName(purpose)?[purpose]:[],platforms};
}
function labelText(node,depth=0) {
  if(!node||depth>6)return '';
  if(node.type==='TemplateLiteral')return node.quasis.map(q=>q.value.cooked).join(' ');
  if(node.type==='BinaryExpression'&&node.operator==='+')return labelText(node.left,depth+1)+' '+labelText(node.right,depth+1);
  return literal(node)??'';
}
function params(node) {
  return node.params.map(param=>{
    const p=param.type==='AssignmentPattern'?param.left:param;
    const name=nameOf(p.argument??p);
    return safeName(name)?name:p.type==='ObjectPattern'?'{}':p.type==='ArrayPattern'?'[]':'…';
  });
}
function declaration(path) {
  const node=path.node, parent=path.parentPath;
  if(path.isFunctionDeclaration())return {name:nameOf(node.id),statement:path,binding:node.id};
  if(parent.isVariableDeclarator()&&parent.node.init===node)
    return {name:nameOf(parent.node.id),statement:parent.parentPath,binding:parent.node.id};
  if(path.isClassMethod()||path.isObjectMethod()){
    const host=parent.parentPath.node;
    const owner=nameOf(host.id);
    if(owner && nameOf(node.key))return {name:owner+'.'+node.key.name,statement:path,object:host.id};
  }
}
function uniqueName(rows) {
  const counts=new Map();
  for(const r of rows)counts.set(r.name,(counts.get(r.name)??0)+1);
  for(const r of rows) {
    r.unique=counts.get(r.name)===1;
    r.id=r.file+'#'+r.name+(r.unique?'':'@'+r.line+'.'+r.col);
  }
}

// Keep bindings (including lexical shadowing) until all modules have been visited.
function analyze(mod,files) {
  const {code,file}=mod, funcs=[], cases=[], references=[], owners=new Map(), nodes=new Map();
  const ast=syntax(code,file);
  const addSource=value=>{
    const dep=resolveFile(files,file,value);
    if(dep)mod.deps.add(dep);
    return dep;
  };
  const owner=path=>{
    for(let current=path;current;current=current.parentPath)if(owners.has(current.node))return owners.get(current.node);
  };
  const stack=[];
  const memberOf=(path,member)=>{
    if(!member)return;
    const n=path.node;
    if(n.type==='ThisExpression'){
      const owner=path.findParent(p=>p.isClassMethod()||p.isObjectMethod());
      return owner&&declaration(owner)?.object;
    }
    const binding=path.scope.getBinding(nameOf(n));
    if(!binding?.constant)return;
    const init=binding.path.node.init;
    return init?.type==='NewExpression'?binding.scope.getBinding(nameOf(init.callee))?.identifier:binding.identifier;
  };
  traverse(ast,{
    ImportDeclaration(path){
      const node=path.node, dep=addSource(node.source.value);
      if(!dep)return;
      for(const s of node.specifiers)mod.imports.set(s.local,{dep,name:s.imported?.name??(s.type==='ImportDefaultSpecifier'?'default':'*')});
    },
    ExportNamedDeclaration(path){
      const n=path.node, dep=addSource(n.source?.value);
      if(n.declaration)for(const key of Object.keys(path.getBindingIdentifiers()))mod.exports.set(key,{local:key});
      for(const s of n.specifiers)if(s.local)mod.exports.set(s.exported.name,dep?{dep,name:s.local.name}:{local:s.local.name});
    },
    ExportDefaultDeclaration(path){
      const n=path.node.declaration;
      mod.exports.set('default',{local:nameOf(n.id??n)});
    },
    CallExpression(path){
      const n=path.node,c=n.callee, key=nameOf(c.property)??nameOf(c);
      if(c.type==='Import')for(const {entry} of stack)entry.movable=false;
      const testName=nameOf(c.object)??nameOf(c);
      if((['test','it','debugStep'].includes(testName) && (!c.object||['only','skip','fixme','fail'].includes(key)))||
          (nameOf(c)&&path.scope.getBinding(nameOf(c))?.path.node.imported?.name==='test')) {
        const fn=n.arguments.at(-1);
        if(isFunction(fn)) {
          const title=literal(n.arguments[testName==='debugStep'?1:0]);
          const item={file,line:loc(n),calls:new Set(),title:title?.slice(0,140),debug:testName==='debugStep'};
          cases.push(item);
          owners.set(fn,item);
        }
      }
      const target=owner(path);
      if(!target)return;
      if(key==='step'||key==='test'||key==='tap'||key==='check'||key==='precondition') {
        const first=n.arguments[0];
        const text=(labelText(first)||labelText(first?.properties?.find(p=>p.key?.name==='label')?.value)).trim();
        if(text&&target.words)target.words.push(text.slice(0,100));
        if(text&&target.calls&&!target.words)target.title=((target.title??'')+' '+text.slice(0,100)).slice(0,1024);
      }
    },
    Function:{
      enter(path){
        const decl=declaration(path);
        if(!safeName(decl?.name))return;
        const n=path.node, stmt=decl.statement, parent=stmt.parentPath;
        const entry={file,name:decl.name,line:loc(n),col:n.loc.start.column,params:params(n),calls:new Set(),
          object:decl.object,...tags(stmt),captures:new Set(),start:stmt.node.start,end:stmt.node.end,
          global:parent.isProgram()||parent.isExportDeclaration(),
          movable:parent.isProgram()&&ast.program.sourceType==='module'&&
            (path.isFunctionDeclaration()||path.isArrowFunctionExpression()&&stmt.node.kind==='const'&&
              stmt.node.declarations.length===1&&!decl.binding.typeAnnotation)&&
            path.scope.getBinding(decl.name)?.constant===true&&
            !n.generator&&!n.declare&&!!n.body&&spec.test(file)&&file.endsWith('.ts')};
        if(decl.binding)nodes.set(decl.binding,entry);
        owners.set(n,entry);
        funcs.push(entry);
        stack.push({entry,node:n});
      },
      exit(path){if(stack.at(-1)?.node===path.node)stack.pop();}
    },
    ReferencedIdentifier(path){
      const n=path.node, bind=path.scope.getBinding(n.name), target=owner(path);
      for(const {entry,node} of stack){
        if(!bind||bind.identifier.start<node.start||bind.identifier.end>node.end){
          if(bind)entry.captures.add(n.name);
          if(bind||!['Math','Number','String','Boolean','Array','JSON','Object','Date','Error','undefined','Map','Set','RegExp','Promise'].includes(n.name))
            entry.movable=false;
        }
      }
      if(!target||!bind)return;
      const member=path.parentPath.isMemberExpression()&&!path.parent.computed&&path.parent.object===n?nameOf(path.parent.property):undefined;
      references.push({target,identifier:memberOf(path,member)??bind.identifier,member,at:loc(n)});
    },
    ThisExpression(path){
      for(const {entry} of stack)entry.movable=false;
      const member=path.parentPath.isMemberExpression()&&!path.parent.computed?nameOf(path.parent.property):undefined;
      const identifier=memberOf(path,member),target=owner(path);
      if(identifier&&target)references.push({target,identifier,member,at:loc(path.node)});
    },
    'Super|MetaProperty|TSTypeReference|AssignmentExpression|UpdateExpression|JSXElement'(path){
      for(const {entry} of stack)entry.movable=false;
    },
  });
  uniqueName(funcs);
  for(const row of funcs){
    if(row.global||row.object)for(const [name,def] of mod.exports)if(def.local===(row.object?.name??row.name))row.exportAs=name;
    if(row.movable&&row.unique&&!row.exportAs){
      const text=code.slice(row.start,row.end);
      row.clone=hash(text);
    }
  }
  Object.assign(mod,{funcs,cases,references,nodes});
}

function resolveExport(files,file,key,member,seen=new Set()) {
  const mod=files.get(file);
  if(!mod || seen.has(file+'#'+key))return;
  seen.add(file+'#'+key);
  const def=mod.exports.get(key);
  if(def?.dep)return resolveExport(files,def.dep,def.name,member,seen);
  if(!def?.local)return;
  const local=mod.funcs.find(f=>f.global&&f.name===def.local||
    member&&f.object&&f.name===def.local+'.'+member&&f.exportAs);
  if(local)return local;
  for(const [id,link] of mod.imports)if(id.name===def.local)return resolveExport(files,link.dep,link.name,member,seen);
}

function connect(files) {
  for(const mod of files.values())for(const {target,identifier,member,at} of mod.references) {
    const link=mod.imports.get(identifier);
    const row=mod.nodes.get(identifier)??(member&&mod.funcs.find(f=>f.object===identifier&&f.name===identifier.name+'.'+member))??
      (link&&resolveExport(files,link.dep,link.name==='*'?member:link.name,link.name==='*'?undefined:member));
    if(!row||row===target)continue;
    target.calls.add(row);
    (row.callers??=new Set()).add(target.file+':'+at);
  }
  for(const mod of files.values())for(const item of mod.cases) {
    const visited=new Set();
    const visit=row=>{
      if(visited.has(row))return;
      visited.add(row);
      (row.impact??=new Set()).add(item);
      for(const dep of row.calls)visit(dep);
    };
    for(const dep of item.calls)visit(dep);
  }
}

// Match the file and source position stamped by the Playwright transformer.
// The dependency digest invalidates transitive callers after a helper edit.
export function indexSuite(root) {
  const result=sources(root), {files,skipped}=result;
  for(const [key,mod] of files) {
    try {analyze(mod,files);}
    catch {files.delete(key);skipped.push(key);}
  }
  connect(files);
  const rows=[], hits=new Map(), groups=new Map();
  for(const mod of files.values()){
    const deps=new Set();
    function follow(file){
      if(!files.has(file)||deps.has(file))return;
      deps.add(file);
      for(const next of files.get(file).deps)follow(next);
    }
    follow(mod.file);
    const signature=hash(JSON.stringify([...deps].sort().map(f=>[f,files.get(f).digest])));
    for(const row of mod.funcs) {
      rows.push(row);
      row.key=hash(row.id);
      row.signature=signature;
      hits.set(hash(JSON.stringify([row.file,row.line,row.col,mod.digest])),[row.key,signature]);
      if(row.clone){
        if(!groups.has(row.clone))groups.set(row.clone,[]);
        groups.get(row.clone).push(row);
      }
    }
  }
  return {...result,rows,hits,groups};
}

function terms(text) {
  const list=text.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu)??[];
  return new Set(list.flatMap(w=>/^\p{Script=Han}/u.test(w)&&w.length>2?
    [w,...Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2))]:[w]));
}
function score(query,source) {
  const words=terms(source);
  return [...query].filter(w=>words.has(w)).length;
}
function history(service,options) {
  const byKey=new Map();
  if(!service.db)return byKey;
  // Local events follow the existing project, team and retention boundaries.
  const runs=service.db.prepare("SELECT id,state,params,ended FROM runs WHERE state IN ('passed','failed','error') AND json_extract(params,'$.team.scope') IS ? AND rowid>? ORDER BY rowid DESC LIMIT 60").all(service.team?.scope??null,options.after??0);
  const select=service.db.prepare("SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind')='case.end' ORDER BY seq");
  for(const run of runs) {
    if(!run.ended||Date.now()-Date.parse(run.ended)>30*86400000)continue;
    const p=JSON.parse(run.params),revision=p.source?.commit??p.source?.revision;
    if(options.revision&&options.revision!==revision)continue;
    if(options.environment&&p.environment!==options.environment)continue;
    for(const {body} of select.iterate(run.id)) {
      const e=JSON.parse(body);
      if(options.caseId&&e.caseId!==options.caseId)continue;
      if(!Array.isArray(e.helpers)||options.platform&&e.project!==options.platform)continue;
      const app=p.appIds?.[e.project]??p.appId??p.source?.app;
      if(options.app&&app!==options.app)continue;
      for(const pair of e.helpers){
        if(!Array.isArray(pair)||pair.length!==2)continue;
        const [key,digest]=pair;
        const proof={digest,app,revision,platform:e.project,environment:p.environment,runId:run.id,caseId:e.caseId,
          state:run.state==='passed'&&e.proven===true&&e.result==='passed'&&!e.attempt&&!p.previous
            ?p.purpose==='debug'?'debug_passed':'passed':'recheck'};
        if(!byKey.has(key))byKey.set(key,new Map());
        const group=byKey.get(key), scope=JSON.stringify([p.environment,e.project,app,revision]);
        if(!group.has(scope)||group.get(scope).runId===run.id&&proof.state==='recheck')group.set(scope,proof);
      }
    }
  }
  return byKey;
}
function duplicate(index,row) {
  if(index.truncated||index.skipped.length||!row.clone||!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(row.name)||/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(row.name))return;
  const copies=index.groups.get(row.clone);
  if(!copies||copies.length<2||copies.length>16)return;
  const files=copies.map(c=>c.file);
  if(new Set(files).size!==files.length)return;
  const target='tests/shared/'+row.name+'.ts';
  if(Buffer.byteLength(target)>240)return;
  for(const dir of ['tests','tests/shared']) {
    const stat=lstatSync(join(index.root,dir),{throwIfNoEntry:false});
    if(stat&&!stat.isDirectory())return;
  }
  if(['ts','js','tsx','jsx'].some(ext=>lstatSync(join(index.root,'tests/shared',row.name+'.'+ext),{throwIfNoEntry:false})))return;
  const key=hash(JSON.stringify([index.root,index.scope,target,files.map(file=>[file,index.files.get(file).digest])]));
  return {key,target,files};
}
function summarize(index,history,row,detail) {
  const evidence=[...(history.get(row.key)?.values()??[])].slice(0,8).map(({digest,...proof})=>
    ({...proof,...(digest!==row.signature&&{state:'changed'})}));
  const limit=detail?80:6;
  const cases=[...(row.impact??[])];
  const hints=new Set([...row.platforms,...evidence.map(p=>p.platform)]);
  for(const {file} of [row,...cases])for(const part of file.split(/[./_-]/))
    if(['ios','android','api','mobile','web'].includes(part))hints.add(part);
  const usage=row.words.filter(w=>safeName(w)&&/^[\p{L}\p{M} ·_-]{2,40}$/u.test(w));
  return {helper:row.id,line:row.line,params:row.params.slice(0,16),exportAs:row.exportAs,
    use:row.exportAs?'import':row.global?'local':'closure',purpose:[...new Set(usage)].slice(0,3),
    platformHints:[...hints],evidence,unverified:!evidence.length,
    captures:[...row.captures].filter(safeName).slice(0,limit),
    calls:[...row.calls].slice(0,limit).map(r=>r.id),
    callers:[...(row.callers??[])].slice(0,limit),
    affected:cases.slice(0,limit).map(c=>({file:c.file,line:c.line,debug:c.debug})),
    affectedCount:cases.length,extract:duplicate(index,row)};
}

export function lookup(service,options={}) {
  const {query='',helper,offset=0}=options;
  for(const field of ['environment','app','revision','platform']){
    const v=options[field];
    if(v!==undefined&&(typeof v!=='string'||!v.trim()||v.length>240))throw Error('无效的代码检索条件');
  }
  if(typeof query!=='string'||query.length>240||helper!==undefined&&(typeof helper!=='string'||helper.length>360)||
    !Number.isSafeInteger(offset)||offset<0)throw Error('无效的代码检索条件');
  const index=indexSuite(service.tests), historyByKey=history(service,options);
  index.scope=service.team?.scope;
  const words=terms(query);
  const ranked=[];
  for(const row of index.rows){
    if(helper&&row.id!==helper)continue;
    if(!helper&&options.caseId&&!query&&!historyByKey.has(row.key))continue;
    const usage=[...(row.impact??[])].map(c=>c.title??'').join(' ');
    const local=score(words,[row.name,row.file,...row.words,...row.params].join(' '));
    const related=score(words,usage);
    if(!helper&&words.size&&!local&&!related)continue;
    const item=summarize(index,historyByKey,row,!!helper);
    const priority=local*10+Math.min(related,3)*2+(item.exportAs?3:0)+(item.extract?1:0)+Math.min(2,item.affectedCount)+
      (options.platform&&item.platformHints.includes(options.platform)?2:0)+
      (item.evidence.some(e=>e.state==='passed')?2:0);
    ranked.push({priority,item});
  }
  ranked.sort((a,b)=>b.priority-a.priority||a.item.helper.localeCompare(b.item.helper));
  const matches=[];
  let budget=32000;
  for(const {item} of ranked.slice(offset,offset+10)){
    budget-=Buffer.byteLength(JSON.stringify(item));
    if(budget<0&&matches.length)break;
    matches.push(item);
  }
  const next=offset+matches.length;
  return {methods:index.rows.length,total:ranked.length,matches,...(next<ranked.length&&{next}),
    incomplete:index.truncated||!!index.skipped.length,skipped:index.skipped.slice(0,5)};
}

// Extraction is an explicit write. Recreate the entire plan under the current
// suite binding. No caller-supplied path, code or replacement text is accepted.
export function extract(service,{helper,key}) {
  if(service.active?.size||service.waiting?.size)throw Error('运行中，请在工程空闲后提取');
  const index=indexSuite(service.tests),row=index.rows.find(r=>r.id===helper);
  index.scope=service.team?.scope;
  const plan=row&&duplicate(index,row);
  if(!plan||key!==plan.key||index.skipped.length||index.truncated)throw Error('REUSE_CHANGED · 请刷新索引并核对依赖和修改范围');
  const {root}=index, target=join(root,plan.target);
  const absent=path=>!lstatSync(path,{throwIfNoEntry:false});
  const check=path=>{
    const stat=lstatSync(path);
    if(realpathSync(path)!==path||!stat.isFile()||stat.nlink!==1)throw Error('REUSE_CHANGED · 路径已变化');
    return stat;
  };
  if(!absent(target))throw Error('REUSE_EXISTS · 目标已存在，先核实现有方法');
  const created=[],writes=[];
  try {
    for(const dir of [join(root,'tests'),dirname(target)]){
      if(absent(dir)){mkdirSync(dir,{mode:0o700});created.push(dir);}
      if(realpathSync(dir)!==dir||!lstatSync(dir).isDirectory())throw Error('REUSE_PATH · 无效的共享目录');
    }
    const copies=index.groups.get(row.clone);
    const first=index.files.get(row.file);
    const module='export '+first.code.slice(row.start,row.end)+'\n';
    syntax(module,plan.target);
    for(const copy of copies) {
      const {file,start,end,name}=copy,path=join(root,file),source=index.files.get(file);
      let rel=posix.relative(posix.dirname(file),plan.target).replace(/\.ts$/,'.js');
      if(!rel.startsWith('.'))rel='./'+rel;
      const after=source.code.slice(0,start)+'import { '+name+' } from '+JSON.stringify(rel)+';'+source.code.slice(end);
      syntax(after,file);
      const mode=check(path).mode&0o777;
      const temp=path+'.'+randomUUID()+'.tmp';
      writes.push({path,temp,source,mode,after});
      writeFileSync(temp,after,{flag:'wx',mode});
    }
    const valid=w=>{check(w.path);if(readFileSync(w.path,'utf8')!==w.source.code)throw Error('REUSE_CHANGED · 原文件已修改');};
    writes.forEach(valid);
    writeFileSync(target,module,{flag:'wx',mode:0o600});
    try {
      for(const w of writes){valid(w);renameSync(w.temp,w.path);w.done=true;}
    } catch(error) {
      let conflict=false;
      for(const w of writes.filter(w=>w.done)){
        check(w.path);
        if(readFileSync(w.path,'utf8')!==w.after){conflict=true;continue;}
        writeFileSync(w.temp,w.source.code,{flag:'wx',mode:w.mode});
        renameSync(w.temp,w.path);
      }
      if(!conflict&&readFileSync(target,'utf8')===module)unlinkSync(target);
      if(conflict)throw Error('REUSE_CONFLICT · 有并发修改，保留共享文件，请核对各调用处');
      throw error;
    }
    return {helper:plan.target+'#'+row.name,changed:plan.files,verification:'required'};
  } catch(error) {
    if(error.message.startsWith('REUSE_'))throw error;
    throw Error('REUSE_WRITE · 无法完成提取，请复核当前文件和目录权限');
  } finally {
    for(const w of writes)try{unlinkSync(w.temp);}catch{}
    for(const dir of created.reverse())try{rmdirSync(dir);}catch{}
  }
}
