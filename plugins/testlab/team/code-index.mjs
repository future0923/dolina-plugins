// Build a bounded graph from source, never by importing a user's tests.
import {parse} from '@babel/parser';
import babel from '@babel/traverse';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,realpathSync,readdirSync,readFileSync,writeFileSync,renameSync,unlinkSync,mkdirSync,rmdirSync,linkSync,copyFileSync,constants} from 'node:fs';
import {join,posix,dirname} from 'node:path';
import {readSuite,suiteDigest,sharedSuiteDigest} from '../packages/plugin/dist/team-files.mjs';
import {editSuite} from '../packages/plugin/dist/resource-lock.mjs';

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
function syntax(code,file,tokens=false) {
  return parse(code,{tokens,sourceType:'unambiguous',attachComment:true,plugins:['typescript',...(/x$/.test(file)?['jsx']:[])]});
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
const field=(obj,name)=>obj?.properties?.find(p=>!p.computed&&p.key?.name===name)?.value;
// Legacy saved cases without a declaration can still have a fixed sequence.
// Only accept a straight list of awaited, literal, outer steps. Calls, loops
// and conditional logic *inside* a step do not change that sequence.
function fixedStepTitles(fn) {
  if(fn.body.type!=='BlockStatement'||!fn.body.body.length)return;
  const titles=[];
  for(const statement of fn.body.body){
    const call=statement.type==='ExpressionStatement'&&statement.expression.type==='AwaitExpression'&&statement.expression.argument;
    const method=call?.callee;
    if(call?.type!=='CallExpression'||method.type!=='MemberExpression'||method.computed||
      !['lab','test'].includes(nameOf(method.object))||nameOf(method.property)!=='step')return;
    const title=literal(call.arguments[0]);
    if(!safeName(title))return;
    titles.push(title);
  }
  return titles;
}
// Inspect the selected test body only. A sibling test, comment or string
// mentioning withTestData must not prompt a read-only test for consent.
export function usesTestDataInSpec({content,path},tag) {
  const matches=[];
  traverse(syntax(content,path),{
    CallExpression(call) {
      if(!['test','it'].includes(nameOf(call.node.callee)))return;
      const args=call.node.arguments;
      if(!isFunction(args.at(-1)))return;
      let title=args[0];
      if(nameOf(title)) {
        const binding=call.scope.getBinding(title.name);
        if(binding?.constant&&binding.kind==='const')title=binding.path.node.init;
      }
      const possible=title?.type==='ConditionalExpression'?[title.consequent,title.alternate]:[title];
      if(tag&&!possible.some(t=>literal(t)?.endsWith(tag)))return;
      const pending=[call.get('arguments').at(-1)],seen=new Set();
      let writes=false;
      while(!writes&&pending.length&&seen.size<128) {
        const fn=pending.pop();
        if(seen.has(fn.node))continue;
        seen.add(fn.node);
        fn.traverse({
          CallExpression(inner) {
            const callee=inner.node.callee;
            if(callee.type==='MemberExpression'&&!callee.computed&&
              ['withTestData','roundTrip'].includes(nameOf(callee.property)))writes=true;
            const binding=nameOf(callee)&&inner.scope.getBinding(callee.name);
            if(!binding?.constant)return;
            const target=binding.path.isVariableDeclarator()?binding.path.get('init'):binding.path;
            if(isFunction(target.node))pending.push(target);
          }
        });
      }
      matches.push(writes);
    }
  });
  return matches.length===1&&matches[0];
}

// The case browser only accepts literal plans for a single selected test.
// Resolve const bindings without evaluating expressions, tests or config.
export function savedStepTitles({content,path},tag) {
  const matches=[];
  traverse(syntax(content,path),{
    CallExpression(call) {
      if(!['test','it'].includes(nameOf(call.node.callee)))return;
      const args=call.node.arguments;
      if(tag&&!literal(args[0])?.endsWith(tag))return;
      const fn=args.at(-1);
      if(!isFunction(fn))return;
      const plan=args[1];
      if(nameOf(plan?.callee)!=='planSteps') {
        matches.push(fixedStepTitles(fn));
        return;
      }
      const resolve=node=>{
        if(node?.type!=='Identifier')return node;
        const binding=call.scope.getBinding(node.name);
        if(!binding?.constant||binding.kind!=='const'||binding.path.node.id!==binding.identifier)return;
        const init=binding.path.node.init;
        return init?.type==='TSAsExpression'?init.expression:init;
      };
      const titles=plan.arguments.flatMap(node=>{
        if(node.type!=='SpreadElement')return [literal(resolve(node))];
        const value=resolve(node.argument);
        return value?.type==='ArrayExpression'?value.elements.map(literal):[undefined];
      });
      matches.push(titles.length&&titles.every(t=>safeName(t)&&t.trim())?titles:undefined);
    }
  });
  const titles=matches.length===1&&matches[0];
  if(titles?.length&&titles.length<=10000&&JSON.stringify(titles).length<=65536)return titles;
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
    // coverage.cjs stamps object methods even when the adapter is passed
    // directly to a function. Do not make these methods exports of the
    // receiver. uniqueName disambiguates repeated sites by source position.
    if(path.isObjectMethod()&&!node.computed&&nameOf(node.key)&&
       parent.listKey==='arguments'&&['CallExpression','OptionalCallExpression','NewExpression'].includes(host.type)){
      const callee=host.callee;
      const name=nameOf(callee)??(!callee.computed&&nameOf(callee.property));
      return {name:(name||'call')+'.argument.'+node.key.name,statement:path,argument:true};
    }
    // A factory can return an adapter literal with executable methods. Its
    // method positions are stamped by coverage.cjs just like a named object.
    // Keep each actual hit independent of merely calling the factory.
    if(path.isObjectMethod()&&!node.computed&&nameOf(node.key)&&
       (host.type==='ReturnStatement'||host.type==='ArrowFunctionExpression'&&host.body===parent.node)){
      const fn=path.getFunctionParent();
      const factory=nameOf(fn?.node.id)??(fn?.parentPath.isVariableDeclarator()?nameOf(fn.parentPath.node.id):undefined);
      if(factory)return {name:factory+'.'+node.key.name,statement:path};
    }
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
// Review hints only. A fixture or an empty-state test may require these
// constraints. Never send source literals, change a verdict or run test code.
// Only prompt on recognizable list access, not strings, tuples, regex
// captures, coordinates or general numeric indexing.
function positional(n) {
  const obj=n.object;
  return /^(?:rows|items|candidates|results|records|entries|options|matches|names|titles|cards|products)$/i.test(nameOf(obj)??'')||
    (obj?.type==='CallExpression'&&nameOf(obj.callee.property)==='filter');
}
const fallbackValue=n=>n?.type==='NullLiteral'||n?.type==='BooleanLiteral'||
  (n?.type==='ArrayExpression'&&!n.elements.length)||literal(n)==='';
function returnValue(body) {
  if(body?.type!=='BlockStatement')return body;
  if(body.body.length===1&&body.body[0].type==='ReturnStatement')return body.body[0].argument;
}
// Only flag an immediate repeat. A conditional branch, a fresh observation
// or a changed target needs semantic review. Never echo the action payload.
function repeatedAction(path,key,code) {
  const call=path.node;
  const receiver=nameOf(call.callee.object);
  if(!receiver||!['back','tap','tapVerified','click','submit','post','patch','put','delete'].includes(key))return;
  const same=(other,scope)=>{
    if(other?.type==='AwaitExpression')other=other.argument;
    if(other?.type!=='CallExpression'||other.callee.computed||nameOf(other.callee.object)!==receiver||
       nameOf(other.callee.property)!==key||scope.getBinding(receiver)!==path.scope.getBinding(receiver))return false;
    const [a]=call.arguments,[b]=other.arguments;
    if(!a||!b)return !a&&!b;
    if(nameOf(a))return nameOf(a)===nameOf(b)&&scope.getBinding(a.name)===path.scope.getBinding(a.name);
    if(literal(a)!==undefined)return literal(a)===literal(b);
    return a.type==='ObjectExpression'&&a.end-a.start<=1024&&code.slice(a.start,a.end)===code.slice(b.start,b.end);
  };
  const expression=node=>node?.type==='ReturnStatement'?node.argument:node?.expression;
  const parent=path.parentPath;
  if(parent.isMemberExpression()&&!parent.node.computed&&nameOf(parent.node.property)==='catch'&&
     parent.parentPath.isCallExpression()&&parent.key==='callee'){
    const handler=parent.parentPath.get('arguments.0');
    if(isFunction(handler.node)){
      const body=handler.node.body;
      if(same(body.type==='BlockStatement'?expression(body.body[0]):body,handler.scope))return 'blind-retry';
    }
    return;
  }
  const statement=parent.isAwaitExpression()?parent.parentPath:parent;
  if(!statement.inList||!statement.isExpressionStatement()&&!statement.isReturnStatement())return;
  if(key==='back'&&same(expression(statement.getPrevSibling().node),statement.scope))return 'blind-back';
  const block=statement.parentPath;
  if(!block.isBlockStatement()||statement.key!==block.node.body.length-1||
      block.key!=='block'||!block.parentPath.isTryStatement()||!block.parent.handler)return;
  const handler=block.parentPath.get('handler.body');
  if(same(expression(handler.node.body[0]),handler.scope))return 'blind-retry';
}
function assumption(path,key) {
  const [arg]=path.node.arguments;
  const length=n=>n?.type==='MemberExpression'&&!n.computed&&nameOf(n.property)==='length';
  const zero=n=>n?.type==='NumericLiteral'&&n.value===0;
  const either=(n,one,two)=>n?.type==='BinaryExpression'&&['===','=='].includes(n.operator)&&
    ((one(n.left)&&two(n.right))||(two(n.left)&&one(n.right)));
  if(key==='returnTo'&&field(path.node.arguments[1],'restart')?.value===true)return 'app-restart';
  if(key==='roundTrip'&&dataField(localData(path,arg),'requireEmpty')?.node.value===true)return 'empty-list';
  if(key==='terminate'&&path.parentPath.isAwaitExpression()){
    const statement=path.parentPath.parentPath;
    const receiver=nameOf(path.node.callee.object);
    if(receiver&&statement.isExpressionStatement()&&statement.inList){
      const next=statement.getNextSibling().node?.expression;
      const callee=next?.type==='AwaitExpression'&&next.argument?.callee;
      if(callee&&!callee.computed&&nameOf(callee.property)==='launch'&&nameOf(callee.object)===receiver)
        return 'app-restart';
    }
  }
  if(key==='catch'&&isFunction(arg)&&fallbackValue(returnValue(arg.body)))return 'error-as-state';
  if(key==='at'&&zero(arg)&&positional(path.node.callee))return 'fixed-position';
  if(key==='waitForTimeout'&&arg?.type==='NumericLiteral')return 'fixed-delay';
  if(key==='check'){
    const actual=field(arg,'actual'),expected=field(arg,'expected');
    if(nameOf(actual)&&nameOf(actual)===nameOf(expected)||
      ['BooleanLiteral','StringLiteral','NumericLiteral'].includes(actual?.type)&&
        actual.type===expected?.type&&actual.value===expected.value)return 'self-check';
    // Cardinality can be a valid goal. A comparison to another collection's
    // size is a prompt to verify membership too, never an automatic failure.
    const count=n=>length(n)||(n?.type==='BinaryExpression'&&['+','-'].includes(n.operator)&&
      length(n.left)&&n.right.type==='NumericLiteral');
    if((count(actual)&&count(expected))||either(actual,count,count))return 'count-only';
    // The assertion may intentionally check accessibility. Do not reinterpret
    // structural absence as visual evidence, or rewrite the expected value.
    const absent=(n,depth=0)=>n&&depth<=6&&(
      either(n,x=>x?.type==='MemberExpression'&&nameOf(x.property)==='status',x=>literal(x)==='missing')||
      (n.type==='LogicalExpression'&&(absent(n.left,depth+1)||absent(n.right,depth+1))));
    if(absent(field(arg,'actual')))return 'node-absence';
  }
  if(key==='precondition') {
    const actual=field(arg,'actual'),expected=field(arg,'expected');
    if((length(actual)&&zero(expected)) ||
      (expected?.type==='BooleanLiteral'&&expected.value&&
        (either(actual,length,zero)||(actual?.operator==='!'&&length(actual.argument)))))return 'empty-list';
  }
  if(!['find','findIndex','filter'].includes(key)||!isFunction(arg))return;
  const param=nameOf(arg.params[0]);
  if(!param)return;
  const fromRow=n=>nameOf(n)===param ||
    (n?.type==='MemberExpression' && nameOf(n.object)===param &&
      ['name','title','text','label','value','id'].includes(nameOf(n.property))) ||
    (n?.type==='CallExpression' && n.arguments.length===1 && nameOf(n.arguments[0])===param);
  // Resolve constants from the callback's lexical scope, including local
  // aliases. Do not substitute an outer literal for a shadowing parameter.
  const callback=path.get('arguments.0');
  const fixed=(n,scope=callback)=>!!literal(localData(scope,n)?.node)?.trim();
  const list=data=>data?.node.type==='ArrayExpression'&&data.node.elements.length>0&&data.node.elements.length<=128&&
    data.node.elements.every(item=>fixed(item,data.path));
  const matches=(n,depth=0)=>{
    if(!n||depth>6)return false;
    if(n.type==='LogicalExpression')return matches(n.left,depth+1)||matches(n.right,depth+1);
    // A literal button label, role or resource ID is usually a stable UI
    // locator. Flag direct data comparisons and fixed sets of eligible rows.
    if(either(n,x=>nameOf(x)===param||
        (fromRow(x)&&['name','title','id'].includes(nameOf(x.property))),fixed))return true;
    if(either(n,x=>fromRow(x)&&nameOf(x.property)==='id',
      x=>localData(callback,x)?.node.type==='NumericLiteral'))return true;
    if(n.type!=='CallExpression'||nameOf(n.callee.property)!=='includes'||!fromRow(n.arguments[0]))return false;
    const source=localData(callback,n.callee.object);
    return list(source)||(source?.node.type==='ConditionalExpression'&&
      list(localData(source.path,source.node.consequent))&&list(localData(source.path,source.node.alternate)));
  };
  const body=arg.body.type==='BlockStatement'?arg.body.body.find(n=>n.type==='ReturnStatement')?.argument:arg.body;
  if(matches(body))return 'fixed-candidate';
}

// Exact, terminal test tags only. Never evaluate a saved grep or project code.
function testTags(path,node,depth=0) {
  if(!node||depth>6)return [];
  if(nameOf(node)){
    const binding=path.scope.getBinding(node.name);
    if(binding?.constant&&binding.kind==='const'&&binding.path.node.id===binding.identifier)
      return testTags(binding.path,binding.path.node.init,depth+1);
  }
  if(node.type==='ConditionalExpression')
    return [node.consequent,node.alternate].flatMap(n=>testTags(path,n,depth+1));
  return literal(node)?.match(/@[\w.-]+$/)??[];
}

// A conditional check may disappear even though its label exists in source.
// Store only source positions. Two arms of the same simple if/else with the
// same label are equivalent for review, not evidence of runtime coverage.
function branchOf(path,owners) {
  let branch;
  for(let p=path;p.parentPath&&!owners.has(p.parent);p=p.parentPath){
    const n=p.parent;
    // A straight-line fallback following an early return is also conditional.
    // Stop at the local block. Throws aren't successful alternatives.
    if(n.type==='BlockStatement'&&p.listKey==='body'){
      for(let i=p.key-1;i>=Math.max(0,p.key-12);i--){
        const prior=n.body[i];
        if(prior.type!=='IfStatement'||prior.alternate)continue;
        const yes=prior.consequent;
        if(yes.type==='ReturnStatement'||yes.type==='BlockStatement'&&yes.body.at(-1)?.type==='ReturnStatement')
          branch={line:loc(prior),arm:branch?0:-(prior.start+1)};
      }
    }
    if((n.type==='IfStatement'||n.type==='ConditionalExpression')&&p.key!=='test'){
      branch={line:loc(n),arm:branch?0:(n.start+1)*(p.key==='consequent'?1:-1)};
    }else if((n.type==='LogicalExpression'&&p.key==='right')||n.type==='SwitchCase'||
      (p.key==='body'&&['WhileStatement','ForStatement','ForInStatement','ForOfStatement'].includes(n.type)))
      branch={line:loc(n),arm:0};
  }
  return branch;
}
function recordCheck(target,path,node,guard,depth=0) {
  if(!node||depth>6)return;
  if(nameOf(node)){
    const binding=path.scope.getBinding(node.name);
    if(binding?.constant&&binding.kind==='const'&&binding.path.node.id===binding.identifier)
      recordCheck(target,binding.path,binding.path.node.init,guard,depth+1);
    return;
  }
  if(node.type==='ConditionalExpression'){
    const arm=guard?0:node.start+1;
    recordCheck(target,path,node.consequent,{line:loc(node),arm},depth+1);
    recordCheck(target,path,node.alternate,{line:loc(node),arm:-arm},depth+1);
    return;
  }
  const label=literal(node);
  if(!label)return;
  if(!guard&&target.checks?.has(label)&&!target.checks.get(label))target.duplicateLine??=loc(node);
  recordGuard(target.checks??=new Map(),label,guard);
}

// Follow local const data only. A call, getter, spread override or dynamic
// factory stays unconfirmed. Never evaluate a plan or return its contents.
function localData(path,node,depth=0) {
  if(!node||depth>6)return;
  if(['TSAsExpression','TSSatisfiesExpression','TSTypeAssertion'].includes(node.type))
    return localData(path,node.expression,depth+1);
  if(node.type!=='Identifier')return {path,node};
  const binding=path.scope.getBinding(node.name);
  if(binding?.constant&&binding.kind==='const'&&binding.path.node.id===binding.identifier)
    return localData(binding.path,binding.path.node.init,depth+1);
}
function dataProperty(data,key) {
  if(data?.node.type!=='ObjectExpression')return;
  const {node}=data;
  for(let i=node.properties.length-1;i>=0;i--){
    const prop=node.properties[i];
    if(prop.computed||prop.type==='SpreadElement')return;
    if((nameOf(prop.key)??literal(prop.key))===key)return prop;
  }
}
function dataField(data,key) {
  const prop=dataProperty(data,key);
  if(prop)return localData(data.path,prop.value);
}
// Intentionally narrow. A wait for eventual business state, a terminal
// condition or an explicit read-only check is not a navigation request.
function passiveEntry(path,owner) {
  const name=owner?.name?.split('.').at(-1);
  if(!name)return false;
  const words=name.replace(/([a-z])([A-Z])/g,'$1 $2').split(/[ _-]/).map(x=>x.toLowerCase());
  if(!words.some(word=>['entry','startup','launch','navigate','navigation'].includes(word))&&
     !/(?:启动|入口|导航)/.test(name))return false;
  const config=localData(path,path.node.arguments[1]);
  if(dataField(config,'observeOnly')?.node.value===true)return false;
  if(dataField(config,'intent')?.node.value==='entry'&&config.node.properties.some(p=>
    !p.computed&&(nameOf(p.key)??literal(p.key))==='entry'&&
    (p.type==='ObjectMethod'||['Identifier','ArrowFunctionExpression','FunctionExpression','MemberExpression'].includes(p.value?.type))))return false;
  return !config?.node.properties?.some(p=>!p.computed&&(nameOf(p.key)??literal(p.key))==='stopWhen');
}
// Navigation should recognize a destination even if the current collection
// is empty. Only inspect explicit entry predicates, never ordinary content
// waits, and avoid treating counts of matched UI anchors as business data.
function entryData(path,key) {
  const args=path.node.arguments;
  let fn;
  if(key==='enterPage'){
    const config=localData(path,args.at(-1)),arrived=dataProperty(config,'arrived');
    fn=arrived?.type==='ObjectMethod'&&arrived.kind==='method'?arrived:localData(config?.path,arrived?.value)?.node;
  }else{
    if(key==='waitPage'&&literal(dataField(localData(path,args[1]),'intent')?.node)!=='entry')return;
    fn=localData(path,args[0])?.node;
  }
  if(!isFunction(fn)&&fn?.type!=='ObjectMethod')return;
  const lastWord=n=>(nameOf(n)??nameOf(n?.property)??nameOf(n?.callee)??'')
    .split(/_|(?=[A-Z])/).at(-1).toLowerCase();
  const collection=n=>['rows','items','cards','candidates','records','products','results'].includes(lastWord(n));
  const count=n=>n?.type==='MemberExpression'&&!n.computed&&(
    (['length','size'].includes(nameOf(n.property))&&collection(n.object))||
    collection(n.property)||/^(?:row|item|card|candidate|record|product|result)Count$/.test(nameOf(n.property)));
  const positive=(a,op,b)=>count(a)&&b?.type==='NumericLiteral'&&(
    (op==='>'&&b.value>=0)||(['>=','===','=='].includes(op)&&b.value>0));
  const mixed=(n,depth=0)=>{
    if(!n||depth>8)return false;
    if(n.type==='LogicalExpression'){
      if(n.operator==='||'&&[n.left,n.right].some(side=>/empty/i.test(
        nameOf(side)??nameOf(side.property)??nameOf(side.callee)??'')))return false;
      return mixed(n.left,depth+1)||mixed(n.right,depth+1);
    }
    if(n.type==='BinaryExpression')return positive(n.left,n.operator,n.right)||
      positive(n.right,({'<':'>','<=':'>=','===':'===','==':'=='})[n.operator],n.left);
    return n.type==='CallExpression'&&nameOf(n.callee.property)==='some'&&collection(n.callee.object);
  };
  const body=fn.body;
  return body.type==='BlockStatement'?body.body.some(s=>s.type==='ReturnStatement'&&mixed(s.argument)):mixed(body);
}

// A swallowed failure inside a retry loop can renew the full timeout on
// every attempt. This is a review hint, not proof that no progress occurred.
function retryWait(path) {
  const config=localData(path,path.node.arguments[1]);
  if(config?.node.type!=='ObjectExpression')return false;
  const timeout=dataProperty(config,'timeoutMs')?.value;
  if(!timeout||!['Identifier','NumericLiteral'].includes(timeout.type))return false;
  if(nameOf(timeout)&&/remaining|left|budget/i.test(timeout.name))return false;
  if(!path.parentPath.isAwaitExpression())return false;
  const statement=path.parentPath.parentPath;
  const block=statement.parentPath;
  if(!block?.isBlockStatement()||block.key!=='block'||!block.parentPath.isTryStatement())return false;
  const attempt=block.parentPath,handler=attempt.node.handler;
  const exit=s=>['ThrowStatement','ReturnStatement','BreakStatement'].includes(s.type);
  if(!handler||handler.body.body.some(exit)||attempt.node.finalizer?.body.some(exit))return false;
  const body=attempt.parentPath;
  if(!body.isBlockStatement()||body.key!=='body'||body.node.body.slice(attempt.key+1).some(exit))return false;
  const loop=body.parentPath;
  return loop.isForStatement()||loop.isWhileStatement()||loop.isDoWhileStatement();
}
// A title alone can also be a back button, an ancestor or a row. Only
// inspect a whole-page boolean guard, never the contents of an assertion.
function pageLabelVeto(path){
  const {node,parent}=path;
  const rejecting=node.operator==='||'&&parent.type==='IfStatement'&&parent.test===node;
  if(rejecting){
    const body=parent.consequent;
    const ret=body.type==='BlockStatement'?body.body[0]:body;
    if(ret?.type!=='ReturnStatement'||ret.argument?.value!==false)return;
  }else if(node.operator!=='&&'||!(parent.type==='ReturnStatement'||parent.type==='ArrowFunctionExpression'))return;
  const viewport=new Set(),labels=[],stack=[node];
  for(let i=0;stack.length&&i<128;i++){
    const part=stack.pop();
    if(part.type==='LogicalExpression'&&part.operator===node.operator){
      stack.push(part.right,part.left);
      continue;
    }
    const negative=part.type==='UnaryExpression'&&part.operator==='!';
    const expr=negative?part.argument:part;
    if(expr.type!=='CallExpression')continue;
    const name=nameOf(expr.callee),[tree,word]=expr.arguments,id=nameOf(tree);
    if(!id)continue;
    if(negative===rejecting&&name==='canInspectViewport')viewport.add(id);
    if(negative!==rejecting&&['has','hasText','containsText'].includes(name)&&
        expr.arguments.length===2&&literal(word)?.trim())labels.push([id,loc(expr)]);
  }
  return new Set(labels.filter(([id])=>viewport.has(id)).map(([,line])=>line));
}

// A minute is a review threshold only. A hidden target may need scrolling
// or an earlier branch, but a slow business result can need the full wait.
function longWait(path) {
  const config=localData(path,path.node.arguments[1]);
  if(config?.node.type!=='ObjectExpression'||path.node.arguments.length!==2)return false;
  const timeout=dataField(config,'timeoutMs')?.node;
  if(timeout?.type!=='NumericLiteral'||timeout.value<60_000)return false;
  // Unknown options may include a route or terminal check. Do not execute
  // spreads, computed properties or getters to decide which options apply.
  return config.node.properties.every(p=>p.type==='ObjectProperty'&&!p.computed&&
    ['timeoutMs','stableMs','intervalMs','observeOnly'].includes(nameOf(p.key)??literal(p.key)));
}
// The wait result is discarded, then a second page is used immediately.
// A deliberately independent read still takes precedence over this hint.
function repeatRead(path){
  const receiver=nameOf(path.node.callee.object);
  if(!receiver||!path.node.arguments.length||!path.parentPath.isAwaitExpression())return false;
  const statement=path.parentPath.parentPath;
  if(!statement.isExpressionStatement()||!statement.inList)return false;
  const next=statement.getNextSibling();
  const value=next.isVariableDeclaration()&&next.node.declarations.length===1?
    next.node.declarations[0].init:next.isReturnStatement()?next.node.argument:undefined;
  const read=value?.type==='AwaitExpression'&&value.argument;
  return read?.type==='CallExpression'&&!read.arguments.length&&read.callee.type==='MemberExpression'&&
    !read.callee.computed&&nameOf(read.callee.property)==='page'&&nameOf(read.callee.object)===receiver&&
    path.scope.getBinding(receiver)?.constant===true&&next.scope.getBinding(receiver)===path.scope.getBinding(receiver);
}
// A complete adapter literal can suggest reviewing the second trip to a
// detail page. It cannot prove that owns() is safe before openFromList().
const tripMethods=['read','candidates','locate','act','openFromList','owns'];
function repeatDetail(path) {
  const {properties}=path.node;
  if(properties.length<tripMethods.length)return false;
  const methods=new Map();
  for(const prop of properties){
    const key=nameOf(prop.key)??literal(prop.key);
    if(prop.computed||!key||key==='locateOpened'||key==='__proto__'||methods.has(key))return false;
    methods.set(key,prop);
  }
  if(!methods.has('openFromList'))return false;
  // Exclude fragments passed to a builder or extended after declaration.
  const direct=p=>p.parentPath.isReturnStatement()||p.parentPath.isArrowFunctionExpression()&&p.key==='body'||
    p.parentPath.isArrayExpression();
  while(['TSAsExpression','TSSatisfiesExpression','TSTypeAssertion'].includes(path.parent.type))path=path.parentPath;
  if(!direct(path)){
    if(!path.parentPath.isVariableDeclarator()||!nameOf(path.parent.id))return false;
    const binding=path.scope.getBinding(path.parent.id.name);
    if(binding?.kind!=='const'||!binding.constant||!binding.referencePaths.every(direct))return false;
  }
  return tripMethods.every(key=>{
    const prop=methods.get(key);
    if(!prop||prop.generator)return false;
    if(prop.type==='ObjectMethod')return prop.kind==='method';
    const fn=localData(path,prop.value)?.node;
    if(fn)return isFunction(fn)&&!fn.generator;
    const binding=nameOf(prop.value)&&path.scope.getBinding(prop.value.name);
    return binding?.constant&&binding.path.isFunctionDeclaration()&&!binding.path.node.generator;
  });
}
function roundTripChecks(target,path,guard) {
  const plan=localData(path,path.node.arguments[0]);
  const groups=dataField(plan,'groups');
  if(groups?.node.type!=='ArrayExpression')return;
  for(const member of groups.node.elements.slice(0,64)){
    const checks=dataField(localData(groups.path,member),'checks');
    if(checks?.node.type!=='ArrayExpression'||checks.node.elements.length!==3)continue;
    for(const node of checks.node.elements)recordCheck(target,checks.path,node,guard);
  }
}

function recordGuard(map,key,guard) {
  if(!map.has(key)||!guard)map.set(key,guard);
  else if(guard.arm&&map.get(key)?.arm===-guard.arm)map.set(key,undefined);
}

// Exact helper review only. Compare token sequences (not formatting or
// comments). Keep member names, normalize simple parameter names, and widen
// longer candidates to include literal edits. Never emit the tokens or use
// a similarity hint to approve extraction, a replacement or a verification.
function shape(tokens,fn) {
  const body=fn.body;
  if(!body||body.end-body.start>32768)return;
  let lo=0,hi=tokens.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(tokens[mid].start<body.start)lo=mid+1;
    else hi=mid;
  }
  const names=new Map(fn.params.map((param,i)=>[nameOf(param),i]));
  const parts=[];
  for(let i=lo;i<tokens.length&&tokens[i].start<body.end;i++){
    const {type,value}=tokens[i],kind=type.label;
    if(!kind)continue;
    if(kind==='name'&&names.has(value)&&!['.','?.'].includes(tokens[i-1]?.type.label))
      parts.push(['param',names.get(value)]);
    else parts.push([kind,value]);
  }
  if(parts.length<3||!parts.some(([k])=>k==='name'||k==='param'))return;
  const exact=hash(JSON.stringify([fn.params.length,parts]));
  const similar=parts.length>=6&&hash(JSON.stringify([fn.params.length,
    parts.map(([k,v])=>['string','num','template'].includes(k)?[k]:[k,v])]));
  return {exact,similar};
}

// This is syntactic use only. A value expression may still feed an unrelated
// check, and a bare awaited command may intentionally be used for its effect.
function usageOf(path,member){
  const ref=member?path.parentPath:path;
  if(!ref.parentPath.isCallExpression()||ref.key!=='callee')return 'reference';
  let call=ref.parentPath;
  while(call.parentPath.isAwaitExpression()||call.parentPath.isTSAsExpression()||
    call.parentPath.isTSNonNullExpression())call=call.parentPath;
  const parent=call.parentPath;
  if(parent.isExpressionStatement()||parent.isUnaryExpression({operator:'void'}))return 'discarded';
  const id=parent.isVariableDeclarator()&&parent.node.id;
  if(nameOf(id)&&parent.scope.getBinding(id.name)?.referenced===false)return 'discarded';
  return 'value';
}

function analyze(mod,files,review,detail) {
  const {code,file}=mod, funcs=[], cases=[], references=[], owners=new Map(), nodes=new Map();
  const plans=new Map();
  const ast=syntax(code,file,detail);
  const addSource=value=>{
    const dep=resolveFile(files,file,value);
    if(dep)mod.deps.add(dep);
    else if(value!==undefined&&value!=='@dolina/testlab'&&!(value.startsWith('.')&&/^kit\/index(?:\.[jt]s)?$/.test(posix.join(posix.dirname(file),value))))
      mod.openInputs=true;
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
    // Only prioritize a subset when every suite import has a static edge.
    // Treat runtime loaders, local file access and external libraries as open.
    TSImportEqualsDeclaration(){mod.openInputs=true;},
    ExportAllDeclaration(path){addSource(path.node.source.value);},
    ImportDeclaration(path){
      const node=path.node, dep=addSource(node.source.value);
      if(!dep)return;
      for(const s of node.specifiers)mod.imports.set(s.local,{dep,name:s.imported?.name??(s.type==='ImportDefaultSpecifier'?'default':'*'),
        ...(detail&&node.importKind!=='type'&&s.importKind!=='type'&&{
          unused:path.scope.getBinding(s.local.name)?.referenced===false})});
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
    // A module-level plan is a container for callbacks, never a callable
    // helper. Track references without evaluating or exporting its values.
    'MemberExpression|OptionalMemberExpression'(path){
      const {node:n,parent,parentPath}=path;
      if(review&&!n.computed&&nameOf(n.property)==='partial'&&nameOf(n.object?.property)==='visibility'&&
         (parent.type==='UnaryExpression'&&parent.operator==='!'&&parentPath.parent?.operator!=='!'||
          parent.type==='IfStatement'&&parent.test===n||
          parent.type==='LogicalExpression'&&parent.operator==='||'))
        review(mod,loc(n),'viewport-filter',owner(path));
      if(n.type!=='MemberExpression')return;
      if(review&&n.computed&&n.property.type==='NumericLiteral'&&n.property.value===0&&positional(n))
        review(mod,loc(n),'fixed-position',owner(path));
    },
    ObjectExpression(path){
      if(review&&repeatDetail(path))review(mod,loc(path.node),'repeat-detail',owner(path));
    },
    CatchClause(path){
      const n=path.node;
      if(review&&fallbackValue(returnValue(n.body)))review(mod,loc(n),'error-as-state',owner(path));
    },
    VariableDeclarator(path){
      const {id,init}=path.node;
      if(!nameOf(id)||!init||path.parent.kind!=='const'||!path.scope.path.isProgram())return;
      const data=localData(path,init);
      const planKeys=['read','verify','groups','checks'];
      const object=data?.node.type==='ObjectExpression'&&data.node.properties.some(p=>!p.computed&&planKeys.includes(nameOf(p.key)));
      const array=data?.node.type==='ArrayExpression'&&data.node.elements.slice(0,64).some(member=>
        dataField(localData(data.path,member),'checks'));
      if(!object&&!array)return;
      const label=labelText(field(data.node,'label')).trim();
      const plan={file,calls:new Set(),words:safeName(label)&&label?[label]:[],plan:true};
      plans.set(id,plan);
      owners.set(init,plan);
    },
    OptionalCallExpression(path){
      if(review)(owner(path)??mod).dynamicCall=true;
    },
    LogicalExpression(path){
      if(review)for(const line of pageLabelVeto(path)??[])
        review(mod,line,'page-label-veto',owner(path));
    },
    CallExpression(path){
      const n=path.node,c=n.callee, key=nameOf(c.property)??nameOf(c);
      if(review&&!c.computed&&['enterPage','ensurePage','waitPage'].includes(key)&&entryData(path,key))
        review(mod,loc(n),'entry-data',owner(path));
      if(review&&!c.computed&&['waitPage','waitUntil','ensurePage'].includes(key)){
        const retry=retryWait(path);
        if(retry)review(mod,loc(n),'retry-wait',owner(path));
        if(c.type==='MemberExpression'){
          if(key==='waitPage'&&passiveEntry(path,owner(path)))review(mod,loc(n),'entry-wait',owner(path));
          else if(!retry&&longWait(path))review(mod,loc(n),'long-wait',owner(path));
        }
      }
      if(review&&nameOf(c)==='openDevice'&&field(n.arguments[0],'relaunch')?.value===true)
        review(mod,loc(n),'app-restart',owner(path));
      if(review&&nameOf(c)==='setTimeout'&&n.arguments[1]?.type==='NumericLiteral'&&
          path.parentPath.isArrowFunctionExpression()&&path.parentPath.parentPath.isNewExpression()&&
          nameOf(path.parentPath.parent.callee)==='Promise')review(mod,loc(n),'fixed-delay',owner(path));
      if(review&&c.type==='MemberExpression'&&!c.computed) {
        if((key==='waitUntil'||key==='waitPage')&&repeatRead(path))review(mod,loc(n),'repeat-read',owner(path));
        const repeat=repeatedAction(path,key,code);
        if(repeat)review(mod,loc(n),repeat,owner(path));
        const kind=assumption(path,key);
        if(kind)review(mod,loc(n),kind,owner(path));
      }
      if(c.type==='Import'){
        mod.openInputs=true;
        for(const {entry} of stack)entry.movable=false;
      }
      const testName=nameOf(c.object)??nameOf(c);
      if((['test','it','debugStep'].includes(testName) && (!c.object||['only','skip','fixme','fail'].includes(key)))||
          (nameOf(c)&&path.scope.getBinding(nameOf(c))?.path.node.imported?.name==='test')) {
        const fn=n.arguments.at(-1);
        if(isFunction(fn)) {
          const title=literal(n.arguments[testName==='debugStep'?1:0]);
          const item={file,line:loc(n),calls:new Set(),title:title?.slice(0,140),debug:testName==='debugStep'};
          if(item.debug&&nameOf(c)==='debugStep'&&n.arguments.length===3&&spec.test(file)){
            const binding=path.scope.getBinding('debugStep')?.path;
            const id=literal(n.arguments[0]);
            if(binding?.isImportSpecifier()&&binding.node.imported.name==='debugStep'&&
                binding.node.importKind!=='type'&&binding.parent.importKind!=='type'&&
                binding.parent.source.value==='@dolina/testlab'&&safeName(id)&&/^[A-Za-z][\w-]{0,63}$/.test(id))
              item.debugId=id;
          }
          if(review&&!item.debug&&spec.test(file)){
            item.tags=new Set(testTags(path,n.arguments[0]));
            if(item.tags.size!==1&&!title)item.dynamicCall=true;
          }
          item.stepTitles=fixedStepTitles(fn);
          cases.push(item);
          owners.set(fn,item);
        }
      }
      const target=owner(path);
      if(!target)return;
      if(review&&(c.computed||c.type==='CallExpression'||c.type==='Import'||
         (nameOf(c)&&path.scope.getBinding(c.name)?.kind==='param')))target.dynamicCall=true;
      if(review&&!c.computed&&nameOf(c.object)==='lab'&&['check','checkGroup','roundTrip'].includes(key)){
        const first=n.arguments[0],guard=branchOf(path,owners),prior=target.duplicateLine;
        if(key==='roundTrip')roundTripChecks(target,path,guard);
        else for(const check of key==='check'?[first]:first?.elements??[]){
          if(check?.type!=='ObjectExpression'||check.properties.some(p=>p.computed||p.type==='SpreadElement'))continue;
          recordCheck(target,path,field(check,'label'),guard);
        }
        if(!prior&&target.duplicateLine)review(mod,target.duplicateLine,'duplicate-check',target);
      }
      // Tap arguments are locators, not author-supplied purpose labels.
      if(['step','test','check','checkGroup','precondition','ensure','withTestData','roundTrip','withRestore'].includes(key)) {
        const first=n.arguments[0];
        const labels=[labelText(first)||labelText(field(first,'label'))];
        if(key==='checkGroup')for(const item of first?.elements??[])labels.push(labelText(field(item,'label')));
        if(key==='withTestData')labels.push(labelText(field(field(first,'prepare'),'label')));
        for(const value of labels) {
          const text=value.trim().slice(0,100);
          if(!text)continue;
          if(target.words)target.words.push(text);
          else if(target.calls)target.title=((target.title??'')+' '+text).slice(0,1024);
        }
      }
    },
    ReturnStatement(path){
      if(!path.node.argument)return;
      const entry=owners.get(path.getFunctionParent()?.node);
      if(entry?.output==='none')entry.output='expression';
    },
    Function:{
      enter(path){
        const decl=declaration(path);
        if(!safeName(decl?.name))return;
        const n=path.node, stmt=decl.statement, parent=stmt.parentPath;
        const entry={file,name:decl.name,line:loc(n),col:n.loc.start.column,params:params(n),calls:new Set(),
          async:n.async===true,output:n.generator?'generator':n.body?.type==='BlockStatement'?'none':'expression',
          object:decl.object,...tags(stmt),captures:new Set(),start:stmt.node.start,end:stmt.node.end,
          global:parent.isProgram()||parent.isExportDeclaration(),
          movable:parent.isProgram()&&ast.program.sourceType==='module'&&
            (path.isFunctionDeclaration()||path.isArrowFunctionExpression()&&stmt.node.kind==='const'&&
              stmt.node.declarations.length===1&&!decl.binding.typeAnnotation)&&
            path.scope.getBinding(decl.name)?.constant===true&&
            !n.generator&&!n.declare&&!!n.body&&spec.test(file)&&file.endsWith('.ts')};
        if(detail)entry.shape=shape(ast.tokens,n);
        if(decl.binding)nodes.set(decl.binding,entry);
        if(decl.object)plans.get(decl.object)?.calls.add(entry);
        // Preserve static dependencies of the enclosing call for impact
        // review. Only the Playwright worker can record an actual method hit.
        if(decl.argument)owner(parent)?.calls?.add(entry);
        owners.set(n,entry);
        funcs.push(entry);
        stack.push({entry,node:n});
      },
      exit(path){if(stack.at(-1)?.node===path.node)stack.pop();}
    },
    ReferencedIdentifier(path){
      const n=path.node, bind=path.scope.getBinding(n.name), target=owner(path);
      if(['require','eval','Function','module','process','globalThis'].includes(n.name))mod.openInputs=true;
      for(const {entry,node} of stack){
        if(!bind||bind.identifier.start<node.start||bind.identifier.end>node.end){
          if(bind)entry.captures.add(n.name);
          if(bind||!['Math','Number','String','Boolean','Array','JSON','Object','Date','Error','undefined','Map','Set','RegExp','Promise'].includes(n.name))
            entry.movable=false;
        }
      }
      if(!target||!bind)return;
      const member=path.parentPath.isMemberExpression()&&!path.parent.computed&&path.parent.object===n?nameOf(path.parent.property):undefined;
      references.push({target,identifier:memberOf(path,member)??bind.identifier,member,at:loc(n),
        usage:detail&&usageOf(path,member),guard:review&&path.key==='callee'?branchOf(path,owners):undefined});
    },
    ThisExpression(path){
      for(const {entry} of stack)entry.movable=false;
      const member=path.parentPath.isMemberExpression()&&!path.parent.computed?nameOf(path.parent.property):undefined;
      const identifier=memberOf(path,member),target=owner(path);
      if(identifier&&target)references.push({target,identifier,member,at:loc(path.node),usage:detail&&usageOf(path,member)});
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
  Object.assign(mod,{funcs,cases,references,nodes,plans});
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
  if(!member)for(const [id,plan] of mod.plans)if(id.name===def.local)return plan;
  for(const [id,link] of mod.imports)if(id.name===def.local)return resolveExport(files,link.dep,link.name,member,seen);
}

function connect(files) {
  const usages=[];
  for(const mod of files.values())for(const {target,identifier,member,at,guard,usage} of mod.references) {
    const link=mod.imports.get(identifier);
    const row=mod.nodes.get(identifier)??(member?mod.funcs.find(f=>f.object===identifier&&f.name===identifier.name+'.'+member):mod.plans.get(identifier))??
      (link&&resolveExport(files,link.dep,link.name==='*'?member:link.name,link.name==='*'?undefined:member));
    if(!row||row===target)continue;
    if(row.plan) {
      if(target.plan)(target.nested??=new Set()).add(row);
      else usages.push({target,plan:row,at});
      continue;
    }
    if(guard||target.callGuards?.has(row)){
      const guards=target.callGuards??=new Map();
      if(!target.calls.has(row)||guards.has(row))recordGuard(guards,row,guard);
    }
    if(usage){
      const uses=target.uses??=new Map();
      if(!uses.has(row))uses.set(row,new Set());
      uses.get(row).add(usage);
    }
    target.calls.add(row);
    (row.callers??=new Set()).add(target.file+':'+at);
  }
  // Resolve after all modules, including those imported under a local alias.
  // A round trip may reference a group array and shared adapters. Containers
  // are not executable helpers. Follow their callbacks without crediting hits.
  for(const {target,plan,at} of usages) {
    if(target.words)target.words.push(...plan.words);
    else target.title=[target.title,...plan.words].join(' ').slice(0,1024);
    const pending=new Set([plan]);
    for(const current of pending) {
      (target.plans??=new Set()).add(current);
      for(const child of current.nested??[])pending.add(child);
      for(const callback of current.calls) {
        target.calls.add(callback);
        (callback.callers??=new Set()).add(target.file+':'+at);
      }
    }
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
export function indexSuite(root,review,detail=false) {
  const result=sources(root), {files,skipped}=result;
  for(const [key,mod] of files) {
    try {analyze(mod,files,review,detail);}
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
    const inputs=[...deps].sort().map(f=>[f,files.get(f).digest]);
    mod.inputs=inputs;
    const signature=hash(JSON.stringify(inputs));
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
function history(service,options,root,detail) {
  const byKey=new Map();
  if(!service.db)return byKey;
  // Local events follow the existing project, team and retention boundaries.
  const runs=service.db.prepare("SELECT id,state,params,ended FROM runs WHERE state IN ('passed','failed','error') AND json_extract(params,'$.repair') IS NULL AND json_extract(params,'$.team.scope') IS ? AND rowid>? ORDER BY rowid DESC LIMIT 60").all(service.team?.scope??null,options.after??0);
  const kinds=detail?"('case.begin','case.end')":"('case.end')";
  const select=service.db.prepare(`SELECT body FROM events WHERE run=? AND json_extract(body,'$.kind') IN ${kinds} ORDER BY seq`);
  const lost=service.db.prepare("SELECT 1 FROM events WHERE run=? AND json_extract(body,'$.kind')='retention.summary' LIMIT 1");
  const begin=service.db.prepare(`SELECT json_extract(body,'$.inputDigest') AS digest,
    json_extract(body,'$.sharedDigest') AS shared, json_extract(body,'$.inputRoot') AS root FROM events
    WHERE run=? AND json_extract(body,'$.kind')='run.begin' ORDER BY seq LIMIT 1`);
  const inputRoot=hash(root),counterexamples=new Set();
  let inputs,localHistoryComplete=true;
  function current() {
    if(!inputs){
      try{
        const suite=readSuite(service.tests,{complete:true});
        inputs={digest:suiteDigest(suite),shared:sharedSuiteDigest(suite)};
      }catch{inputs={};}
    }
    return inputs;
  }
  const unchanged=start=>!!start?.digest&&start.digest===current().digest;
  for(const run of runs) {
    if(!run.ended||Date.now()-Date.parse(run.ended)>30*86400000)continue;
    const p=JSON.parse(run.params);
    let sameInputs;
    if(options.environment&&p.environment!==options.environment)continue;
    // A project can switch test directories. An identical file tree at a
    // different root does not prove any method has run in this one.
    const start=begin.get(run.id);
    if(start?.root&&start.root!==inputRoot)continue;
    // An archived run may contain a newer counterexample. Do not resurrect
    // older local proofs when the corresponding observations are gone.
    if(localHistoryComplete&&lost.get(run.id))localHistoryComplete=false;
    const locations=detail&&localHistoryComplete&&start?.root===inputRoot?new Map():undefined;
    for(const {body} of select.iterate(run.id)) {
      const e=JSON.parse(body);
      if(e.kind==='case.begin'){
        locations?.set(e.caseId,e);
        continue;
      }
      if(!Array.isArray(e.helpers)||options.platform&&e.project!==options.platform)continue;
      const source=p.source?.platforms?.[e.project]??p.source;
      const revision=source?.commit??source?.revision;
      if(options.revision&&options.revision!==revision)continue;
      const app=p.appIds?.[e.project]??p.appId??p.source?.app;
      if(options.app&&app!==options.app)continue;
      const scope=JSON.stringify([p.environment,e.project,app,revision]);
      const verified=run.state==='passed'&&e.proven===true&&e.result==='passed'&&!e.attempt&&!p.previous;
      // An open dependency graph can omit lazy imports, CommonJS or files
      // read at runtime. A matching method signature alone is insufficient.
      // Otherwise keep unrelated spec edits independent, but check the kit
      // and config against the same shared digest used in run comparisons.
      let state='recheck';
      if(verified){
        state=p.purpose==='debug'?'debug_passed':'passed';
        const field=e.code?.closed===false?'digest':'shared';
        if(start?.[field]&&start[field]!==current()[field])state=current()[field]?'changed':'recheck';
      }
      for(const pair of e.helpers){
        if(!Array.isArray(pair)||pair.length!==2)continue;
        const [key,digest]=pair;
        // A case filter restricts output, not the evidence needed to reject
        // a stale hint. Do not return the other caller's case or run id.
        const token=options.caseId&&JSON.stringify([scope,key]);
        if(options.caseId&&e.caseId!==options.caseId){
          if(!verified){
            counterexamples.add(token);
            const same=byKey.get(key)?.get(scope);
            if(same?.runId===run.id){delete same.local;same.state='recheck';}
          }
          continue;
        }
        if(locations&&key===detail.key&&digest===detail.signature&&e.code?.state==='matched')
          detail.observe(locations.get(e.caseId),e,run.id);
        const contested=counterexamples.has(token);
        const proof={digest,app,revision,platform:e.project,environment:p.environment,runId:run.id,caseId:e.caseId,
          state:contested?'recheck':state};
        // A successful substep can guide investigation, never upgrade a failed
        // case to passed. Old, rewritten or retried attempts cannot supply it.
        if(localHistoryComplete&&!contested&&!verified&&!p.previous&&!p.retries&&!(p.repeat>1)&&!p.writeBinding&&!p.apiBinding&&
          !e.attempt&&e.code?.state==='matched'&&e.code.closed===true&&Array.isArray(e.effects)){
          const found=e.effects.filter(x=>x?.key===key);
          if(found.length===1&&(sameInputs??=unchanged(start))){
            const {kind,before,after}=found[0];
            if(['prerequisite','groupCheck'].includes(kind)&&Number.isSafeInteger(before)&&before>=0&&
              Number.isSafeInteger(after)&&after>before)proof.local={kind,before,after};
          }
        }
        if(!byKey.has(key))byKey.set(key,new Map());
        const group=byKey.get(key);
        const previous=group.get(scope);
        if(previous?.runId===run.id){
          // Multiple callers in a failed run cannot attest to one another.
          delete previous.local;
          if(proof.state==='recheck')group.set(scope,{...proof,local:undefined});
        }else if(!previous)group.set(scope,proof);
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
    {
      if(digest!==row.signature){delete proof.local;proof.state='changed';}
      return proof;
    });
  const limit=detail?80:6;
  const cases=[...(row.impact??[])];
  const hints=new Set([...row.platforms,...evidence.map(p=>p.platform)]);
  for(const {file} of [row,...cases])for(const part of file.split(/[./_-]/))
    if(['ios','android','api','mobile','web'].includes(part))hints.add(part);
  const usage=row.words.filter(w=>safeName(w)&&/^[\p{L}\p{M} ·_-]{2,40}$/u.test(w));
  return {helper:row.id,line:row.line,params:row.params.slice(0,16),exportAs:row.exportAs,
    async:row.async,output:row.output,reviewKinds:[...(row.reviewKinds??[])],
    use:row.exportAs?'import':row.global?'local':'closure',purpose:[...new Set(usage)].slice(0,3),
    platformHints:[...hints],evidence,unverified:!evidence.length,
    captures:[...row.captures].filter(safeName).slice(0,limit),
    calls:[...row.calls].slice(0,limit).map(r=>r.id),
    callers:[...(row.callers??[])].slice(0,limit),
    affected:cases.slice(0,limit).map(c=>({file:c.file,line:c.line,debug:c.debug})),
    affectedCount:cases.length,extract:duplicate(index,row)};
}

// A label found in a branch is not execution evidence. Report only the number
// we cannot pair locally. Dynamic labels and imported helpers need review.
function contractSource(index) {
  const file='testlab.flows.json',path=join(index.root,file);
  let flows;
  try {
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat)return {flows:[],tagged:new Map()};
    if(!stat.isFile()||stat.size>256*1024||stat.nlink!==1||realpathSync(path)!==path)return;
    flows=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  }catch{return;}
  if(!Array.isArray(flows)||flows.length>128)return;
  const tagged=new Map();
  for(const mod of index.files.values())for(const item of mod.cases)
    for(const tag of item.tags??[])tagged.set(tag,tagged.has(tag)?null:item);
  return {flows,tagged};
}
const contractTag=flow=>typeof flow?.grep==='string'&&/^(@[\w.-]+)\$$/.exec(flow.grep)?.[1];
function checkContracts(source,report,platform,selected) {
  if(!source)return true;
  const {flows,tagged}=source;
  let incomplete=false;
  for(const [i,flow] of flows.entries()){
    if(selected!==undefined&&i+1!==selected)continue;
    if(platform&&Array.isArray(flow?.projects)&&!flow.projects.includes(platform))continue;
    if(!flow?.requiredChecks&&!flow?.requiredChecksByProject)continue;
    const groups=[flow.requiredChecks??[],...(platform?[flow.requiredChecksByProject?.[platform]??[]]:
      Object.values(flow.requiredChecksByProject??{}))];
    if(groups.length>17||groups.some(g=>!Array.isArray(g)||g.length>64||g.some(v=>typeof v!=='string'))){
      incomplete=true;
      continue;
    }
    const needed=new Set(groups.flat());
    const item=tagged.get(contractTag(flow));
    const conditional=new Map();
    if(item){
      // A local helper used on just one path does not close the contract.
      // Revisit a guarded helper once if another caller reaches it directly.
      const pending=[[item,undefined]],seen=new Map(pending);
      for(const [owner,caller] of pending){
        for(const [label,guard] of owner.checks??[]){
          if(!needed.has(label))continue;
          if(caller||guard)conditional.set(label,(caller??guard).line);
          else {needed.delete(label);conditional.delete(label);}
        }
        for(const dep of owner.calls)if(dep.file===item.file){
          const guard=caller??owner.callGuards?.get(dep);
          if(seen.has(dep)&&(!seen.get(dep)||guard))continue;
          if(seen.size>=128&&!seen.has(dep)){incomplete=true;continue;}
          seen.set(dep,guard);
          pending.push([dep,guard]);
        }
      }
    }
    if(!needed.size)continue;
    const file=item?.file??'testlab.flows.json';
    if(conditional.size)report(item,{kind:'branch-check',file,line:Math.min(...conditional.values()),
      flow:i+1,conditional:conditional.size});
    const unconfirmed=needed.size-conditional.size;
    if(unconfirmed)report(item,{kind:'check-contract',file,line:item?.line??1,flow:i+1,unconfirmed});
  }
  return incomplete;
}

const probes={
  'fixed-candidate':'candidate','fixed-position':'candidate','empty-list':'membership','count-only':'membership',
  'error-as-state':'read-failure','node-absence':'hidden-node','viewport-filter':'clipped-list',
  'fixed-delay':'late-ready','app-restart':'warm-start','entry-wait':'alternate-entry','self-check':'wrong-result',
  'duplicate-check':'check-cardinality','check-contract':'missing-check','branch-check':'alternate-path',
  'blind-retry':'lost-receipt','blind-back':'alternate-entry',
  'entry-data':'alternate-entry','page-label-veto':'alternate-entry','retry-wait':'late-ready','long-wait':'clipped-list',
  'repeat-detail':'wrong-result','repeat-read':'late-ready'
};

// A target selects an existing index entry. Never turn a client string into
// a filesystem lookup, a grep expression, or fallback to a broader scan.
export function qualityScope(q){
  const valid=q&&typeof q==='object'&&!Array.isArray(q)&&
    Object.keys(q).every(k=>['flowId','helper','scope','platform'].includes(k))&&
    ['flowId','helper','scope'].filter(k=>Object.hasOwn(q,k)).length===1&&
    (q.platform===undefined||typeof q.platform==='string'&&/^[\w.-]{1,64}$/.test(q.platform));
  if(valid){
    if(q.scope==='suite')return 'suite';
    if(typeof q.flowId==='string'&&/^[a-zA-Z][\w.-]{0,63}$/.test(q.flowId)&&!q.flowId.includes('..'))return 'flow';
    if(typeof q.helper==='string'&&q.helper.length<=360&&
      /^(?:[\p{L}\p{M}\p{N}_ -][\p{L}\p{M}\p{N}_. -]*\/)*[\p{L}\p{M}\p{N}_ -][\p{L}\p{M}\p{N}_. -]*#[\p{L}$_][\p{L}\p{M}\p{N}$_.]*(?:@\d+\.\d+)?$/u.test(q.helper))return 'helper';
  }
  throw Error('QUALITY_SCOPE · 请选择一个已保存的流程、已索引的方法或明确的全套件范围');
}

function reachableRows(roots){
  const rows=new Set(roots);
  for(const row of rows){
    for(const dep of row.calls)rows.add(dep);
    for(const plan of row.plans??[])rows.add(plan);
  }
  return rows;
}

// Compare independent entries in this manifest only. Neither title similarity
// nor a shared device helper establishes the same business requirement.
// Keep all text local. Only expose bounded identifiers, locations and hints.
function peerReview(contracts,number,reachable,findings,budget){
  const {flows,tagged}=contracts,source=flows[number-1];
  const describe=flow=>{
    const [platform]=Array.isArray(flow?.projects)?flow.projects:[];
    const entry=tagged.get(contractTag(flow));
    if(!safeName(platform)||!/^[\w.-]{1,64}$/.test(platform)||flow.projects.length!==1||
      !entry||entry.debug||!safeName(entry.file)||!safeName(flow.id)||
      !/^[a-zA-Z][\w.-]{0,63}$/.test(flow.id)||flow.id.includes('..')||
      flows.some(other=>other!==flow&&other?.id===flow.id))return;
    const groups=[flow.requiredChecks??[],flow.requiredChecksByProject?.[platform]??[]];
    if(groups.some(g=>!Array.isArray(g)||g.length>64||g.some(v=>typeof v!=='string'||v.length>256)))return;
    const checks=new Set(groups.flat().map(s=>s.trim()).filter(Boolean));
    const words=text=>new Set([...terms(text)].filter(w=>w.length>=2&&!/^\d+$/.test(w)&&
      !['ios','android','iphone','ipad',platform.toLowerCase()].includes(w)));
    const title=typeof flow.title==='string'?flow.title.slice(0,256):'';
    return {entry,platform,checks,title:words(title),labels:words([...checks].join(' '))};
  };
  const target=describe(source);
  if(!target)return;
  const helpers=rows=>[...rows].filter(r=>r.exportAs&&r.id?.length<=160&&
    !unsafe.test(r.id)&&Buffer.byteLength(r.id)<=180);
  const intersection=(a,b)=>[...a].filter(x=>b.has(x)).length;
  const matches=[];
  for(const flow of flows){
    const peer=describe(flow);
    if(!peer||peer.platform.toLowerCase()===target.platform.toLowerCase()||peer.entry===target.entry)continue;
    const common=intersection(target.checks,peer.checks);
    const same=common>0&&common===target.checks.size&&common===peer.checks.size;
    // Scattered fragments from otherwise unrelated operations (for example
    // a common list name and a generic equality check) are weak evidence.
    const related=intersection(target.labels,peer.labels)>=Math.max(4,
      Math.max(target.labels.size,peer.labels.size)/4);
    const titleWords=intersection(target.title,peer.title),title=titleWords>=2;
    // An empty baseline, a guest entry, and other starting conditions may
    // differ. Compare declared outcomes, not identical preconditions.
    if(!common&&(!title||(!related&&target.checks.size&&peer.checks.size)))continue;
    const rows=reachableRows([peer.entry]),exports=helpers(rows);
    const shared=exports.filter(r=>reachable.has(r));
    if(!same&&!(common&&title)&&!shared.length)continue;
    const signals=[];
    if(same)signals.push('checks');
    else if(common)signals.push('partial-checks');
    else if(related)signals.push('check-terms');
    if(title)signals.push('title');
    if(shared.length)signals.push('helpers');
    const weight=(same?8:common?4:0)+(title?2:0)+(shared.length?1:0)+Math.min(titleWords,32)/64;
    matches.push({flowId:flow.id,peer,signals,weight});
  }
  matches.sort((a,b)=>b.weight-a.weight);
  // Compare the source hints before truncation. Contract coverage depends
  // on the specific platform and must be inspected on each side separately.
  const kinds=rows=>new Set(findings.filter(f=>!f.flow&&rows.has(f.owner)).map(f=>f.kind));
  const targetKinds=kinds(reachable),candidates=[];
  let truncated=false;
  const take=(rows,n)=>{
    if(rows.length>n)truncated=true;
    return rows.slice(0,n);
  };
  for(const {flowId,peer,signals} of take(matches,3)){
    const {platform,entry:{file,line}}=peer;
    const rows=reachableRows([peer.entry]),exports=helpers(rows),peerKinds=kinds(rows);
    const ids=shared=>take(exports.filter(r=>reachable.has(r)===shared),3).map(r=>r.id);
    const diff=(a,b)=>take([...a].filter(x=>!b.has(x)).sort(),6);
    const candidate={flowId,platform,file,line,signals,sharedHelpers:ids(true),peerHelpers:ids(false),
      targetOnlyKinds:diff(targetKinds,peerKinds),peerOnlyKinds:diff(peerKinds,targetKinds)};
    if((budget-=Buffer.byteLength(JSON.stringify(candidate))+1)<0){truncated=true;break;}
    candidates.push(candidate);
  }
  return {status:matches.length>1?'ambiguous':matches.length?'candidate':'none',truncated,candidates};
}

function focusedQuality(index,contracts,findings,{flowId,helper,platform},scope){
  const gaps=new Set(),roots=new Set(),affected=new Set();
  const files=[...index.files.values()];
  // Digest of static inputs only. It is not an execution or authorization key.
  const inputDigest=hash(JSON.stringify([files.map(m=>[m.file,m.digest]),contracts?.flows,index.skipped,index.truncated]));
  const unavailable=reason=>{
    gaps.add(reason);
    return {scope,inputDigest,coverage:'unavailable',gaps:[...gaps],items:[],truncated:false};
  };
  if(index.truncated||index.reviewLimit)gaps.add('index-limit');
  if(index.skipped.length)gaps.add('skipped-files');
  if(!contracts)gaps.add('invalid-manifest');
  let number;
  if(scope==='flow'){
    if(!contracts)return unavailable('invalid-manifest');
    const targets=contracts.flows.filter(flow=>flow?.id===flowId);
    if(targets.length!==1)return unavailable(targets.length?'ambiguous-flow':'missing-flow');
    const flow=targets[0],tag=contractTag(flow);
    if(!tag)return unavailable('unresolved-selector');
    if(!Array.isArray(flow.projects)||!flow.projects.length||flow.projects.some(p=>typeof p!=='string'||!p))
      return unavailable('invalid-manifest');
    if(platform&&!flow.projects.includes(platform))return unavailable('platform-mismatch');
    const target=contracts.tagged.get(tag);
    if(!target)return unavailable(target===null?'ambiguous-case':'unresolved-case');
    number=contracts.flows.indexOf(flow)+1;
    roots.add(target);
  }else if(scope==='helper'){
    const rows=index.rows.filter(row=>row.id===helper);
    if(rows.length!==1)return unavailable(rows.length||index.rows.some(row=>row.file+'#'+row.name===helper)?
      'ambiguous-helper':'missing-helper');
    roots.add(rows[0]);
  }else if(!files.length)return unavailable('no-sources');

  // Walk only the selected graph. A sibling test in the exact same file can
  // have opposite requirements and must not be mistaken for the target.
  const reachable=reachableRows(roots);
  if(scope==='helper'){
    const callers=new Map();
    for(const row of [...index.rows,...files.flatMap(m=>m.cases)])for(const dep of row.calls){
      if(!callers.has(dep))callers.set(dep,new Set());
      callers.get(dep).add(row);
    }
    for(const row of roots)affected.add(row);
    for(const row of affected)for(const caller of callers.get(row)??[])affected.add(caller);
  }
  const targets=scope==='suite'?files.flatMap(m=>[m,...m.cases,...m.funcs,...m.plans.values()]):[...reachable,...affected];
  if(targets.some(row=>row.dynamicCall))gaps.add('dynamic-call');
  if(targets.some(row=>index.files.get(row.file)?.openInputs))gaps.add('open-inputs');
  // A project label in the manifest limits the required checks, not the
  // arbitrary conditionals inside a shared helper.
  if(platform&&scope!=='flow')gaps.add('platform-unresolved');
  const incomplete=checkContracts(contracts,(owner,hint)=>{
    findings.push({...hint,owner});
  },platform,number);
  if(incomplete)gaps.add('incomplete-contracts');

  const ranks={target:0,callee:1,caller:2};
  const candidates=[];
  for(const {owner,...item} of findings){
    if(!index.files.has(item.file)&&item.file!=='testlab.flows.json')continue;
    const relation=scope==='suite'||roots.has(owner)?'target':reachable.has(owner)?'callee':affected.has(owner)?'caller':undefined;
    if(!relation)continue;
    candidates.push({...item,relation,probe:probes[item.kind]});
  }
  const compare=(a,b)=>a===b?0:a<b?-1:1;
  candidates.sort((a,b)=>ranks[a.relation]-ranks[b.relation]||compare(a.file,b.file)||a.line-b.line||
    compare(a.kind,b.kind)||(a.flow??0)-(b.flow??0));
  const kinds=new Set(),first=[],rest=[];
  for(const item of candidates){
    (kinds.has(item.kind)?rest:first).push(item);
    kinds.add(item.kind);
  }
  const items=[];
  let remaining=12*1024-512;
  for(const item of [...first,...rest]){
    if(items.length===12||(remaining-=Buffer.byteLength(JSON.stringify(item))+1)<0)break;
    items.push(item);
  }
  const result={scope,inputDigest,coverage:gaps.size?'partial':'complete',gaps:[...gaps],items,truncated:items.length<candidates.length};
  if(scope==='flow'){
    // A shared graph can fill the item limit with another platform's checks.
    // Keep exact helper lookups available even when the line hints are capped.
    if(result.truncated){
      const keys=new Set();
      for(const {owner,kind} of findings){
        if(kind!=='page-label-veto'||!reachable.has(owner)||!owner?.id||
           owner.id.length>160||!safeName(owner.name)||privatePath.test(owner.file))continue;
        keys.add(owner.id);
        if(keys.size===8)break;
      }
      const ids=[...keys];
      if(ids.length&&Buffer.byteLength(JSON.stringify(ids))<remaining-64)result.pageLabelHelpers=ids;
    }
    const budget=Math.min(4096,12*1024-Buffer.byteLength(JSON.stringify(result))-128);
    const peers=peerReview(contracts,number,reachable,findings,budget);
    if(peers)result.peerReview=peers;
  }
  return result;
}

export function lookup(service,options={}) {
  return inspectSources(service,{reuse:options}).reuse;
}

// Share parsing and the call graph without forcing a history read or changing
// the legacy helper pagination and review when only quality is requested.
export function inspectSources(service,{reuse,quality}){
  const scope=quality===undefined?undefined:qualityScope(quality);
  const findings=[],hints=new Map();
  let capped=false;
  const index=indexSuite(service.tests,({file},line,kind,owner)=>{
    if(scope){
      if(findings.length<32768)findings.push({file,line,kind,owner});
      else capped=true;
    }
    if(!reuse)return;
    if(owner?.output)(owner.reviewKinds??=new Set()).add(kind);
    if(!hints.has(file))hints.set(file,[]);
    const rows=hints.get(file);
    // Several tests can reuse the same literal plan. Only report its duplicate once.
    if(kind==='duplicate-check'&&rows.some(r=>r.kind===kind&&r.line===line))return;
    // Keep one example of each new risk even in a large repeated fixture.
    if(rows.length>=13&&!rows.some(r=>r.kind===kind)){
      const duplicate=rows.findIndex((r,i)=>rows.findIndex(x=>x.kind===r.kind)!==i);
      if(duplicate>=0)rows.splice(duplicate,1);
    }
    if(rows.length<13)rows.push({file,line,kind});
  },!!reuse?.helper);
  const contracts=contractSource(index);
  if(capped)index.reviewLimit=true;
  return {
    ...(reuse&&{reuse:rankedHelpers(service,reuse,index,hints,contracts)}),
    ...(scope&&{quality:focusedQuality(index,contracts,findings,quality,scope)})
  };
}
// Index evidence by the exact case location and the actual compiled spec.
// A helper hit proves entry only. Even a successful check in the same test
// cannot establish that the test used the result or exercised every branch.
function helperImpact(index,row,options){
  const items=[],gaps=new Set(),locations=new Map();
  const files=[...index.files.values()];
  if(index.truncated)gaps.add('index-limit');
  if(index.skipped.length)gaps.add('skipped-files');
  const counts={caller:0,importOnly:0,similar:0};
  for(const mod of files){
    if(mod.openInputs)gaps.add('open-inputs');
    if(mod.dynamicCall||mod.cases.some(c=>c.dynamicCall)||mod.funcs.some(f=>f.dynamicCall))gaps.add('dynamic-call');
    for(const c of mod.cases){
      const key=c.file+':'+c.line;
      locations.set(key,locations.has(key)?null:c);
    }
  }
  const byCase=new Map();
  for(const c of row.impact??[]){
    const usage=[...(c.uses?.get(row)??['indirect'])];
    const item={kind:'caller',file:c.file,line:c.line,debug:c.debug,usage};
    items.push(item);
    counts.caller++;
    if(!locations.get(c.file+':'+c.line))gaps.add('ambiguous-case');
    byCase.set(c,item);
  }
  for(const mod of files)for(const [node,link] of mod.imports){
    if(link.name==='*'||link.unused===undefined)continue;
    if(resolveExport(index.files,link.dep,link.name)!==row)continue;
    if(link.unused){
      items.push({kind:'importOnly',file:mod.file,line:loc(node)});
      counts.importOnly++;
    }else if(!mod.references.some(ref=>ref.identifier===node))gaps.add('unresolved-reference');
  }
  if(!row.shape)gaps.add('shape-unavailable');
  else for(const candidate of index.rows){
    if(row===candidate||!candidate.shape)continue;
    const exact=row.shape.exact===candidate.shape.exact;
    if(!exact&&(!row.shape.similar||row.shape.similar!==candidate.shape.similar))continue;
    items.push({kind:'similar',helper:candidate.id,line:candidate.line,
      similarity:exact?'body':'literal-variation',affectedCount:candidate.impact?.size??0});
    counts.similar++;
  }
  return {
    key:row.key,signature:row.signature,
    observe(location,e,runId){
      if(!location||location.project!==e.project||location.attempt!==e.attempt||
        index.files.get(location.sourceFile)?.digest!==e.code.spec)return;
      const item=byCase.get(locations.get(location.sourceFile+':'+location.line));
      if(!item)return;
      const seen=item.observed??=[];
      if(seen.some(hit=>hit.platform===e.project))return;
      if(seen.length>=8){gaps.add('history-limit');return;}
      seen.push({platform:e.project,runId,caseId:e.caseId,result:e.result});
    },
    page(){
      const inputDigest=hash(JSON.stringify([index.root,index.scope,row.id,
        files.map(m=>[m.file,m.digest]),index.skipped,index.truncated,items]));
      if(options.impactDigest!==undefined&&options.impactDigest!==inputDigest)
        throw Error('REUSE_CHANGED · 方法影响范围或命中记录已变化，请重新检查');
      const start=options.impactOffset??0,visible=[];
      let remaining=12*1024;
      for(const item of items.slice(start,start+30)){
        if((remaining-=Buffer.byteLength(JSON.stringify(item))+1)<0&&visible.length)break;
        visible.push(item);
      }
      const next=start+visible.length;
      return {inputDigest,signature:row.signature,counts,total:items.length,items:visible,
        gaps:[...gaps],...(next<items.length&&{next}),
        note:'静态清单仅供复查。observed 是同版本用例和方法最近的分端进入记录，不证明采用返回值。discarded 可能只用副作用。相似实现须核对语义，缺少命中不能排除影响。'};
    }
  };
}

function rankedHelpers(service,options,index,hints,contracts) {
  const {query='',helper,offset=0}=options;
  for(const field of ['environment','app','revision','platform']){
    const v=options[field];
    if(v!==undefined&&(typeof v!=='string'||!v.trim()||v.length>240))throw Error('无效的代码检索条件');
  }
  if(typeof query!=='string'||query.length>240||helper!==undefined&&(typeof helper!=='string'||helper.length>360)||
    !Number.isSafeInteger(offset)||offset<0)throw Error('无效的代码检索条件');
  const {impactOffset=0,impactDigest}=options;
  if(!Number.isSafeInteger(impactOffset)||impactOffset<0||
     (impactOffset||impactDigest!==undefined)&&(!helper||offset||typeof impactDigest!=='string'||!(/^[a-f0-9]{64}$/).test(impactDigest)))
    throw Error('无效的影响清单分页，请传入精确方法及上次清单的 inputDigest');
  index.scope=service.team?.scope;
  const selected=helper&&index.rows.find(row=>row.id===helper);
  if(!selected&&impactDigest!==undefined)throw Error('REUSE_CHANGED · 方法已变化，请重新检查');
  const detail=selected&&helperImpact(index,selected,options);
  const historyByKey=history(service,options,index.root,detail);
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
  // Prioritize the requested helper and related files. Keep the MCP reply
  // bounded even when a suite has hundreds of intentionally fixed fixtures.
  const related=new Set(matches.flatMap(m=>[m.helper.split('#')[0],...m.affected.map(c=>c.file)]));
  const unchecked=checkContracts(contracts,(_,hint)=>{
    if(!hints.has(hint.file))hints.set(hint.file,[]);
    const rows=hints.get(hint.file);
    rows.unshift(hint);
    if(rows.length>13)rows.length=13;
  });
  const files=[...hints.keys()].filter(file=>index.files.has(file)||file==='testlab.flows.json');
  const priority=new Map(files.map(file=>[file,helper?.startsWith(file+'#')?3:
    related.has(file)?2:score(words,file)?1:0]));
  const items=files.sort((a,b)=>priority.get(b)-priority.get(a)).flatMap(file=>hints.get(file));
  // Put distinct risks before repeated examples when the reply is capped.
  if(items.length>12){
    const first=new Set(),seen=new Set(),rank=new Map();
    for(const item of items){
      const key=item.kind+'\n'+item.file;
      rank.set(item,!first.has(item.kind)?0:seen.has(key)?2:1);
      first.add(item.kind);
      seen.add(key);
    }
    items.sort((a,b)=>rank.get(a)-rank.get(b));
  }
  const review={items:items.slice(0,12),truncated:unchecked||items.length>12||index.truncated||!!index.skipped.length};
  return {methods:index.rows.length,total:ranked.length,matches,review,
    ...(detail&&matches.length&&{impact:detail.page()}),...(next<ranked.length&&{next}),
    incomplete:index.truncated||!!index.skipped.length,skipped:index.skipped.slice(0,5)};
}

// Extraction is an explicit write. Recreate the entire plan under the current
// suite binding. No caller-supplied path, code or replacement text is accepted.
export function extract(service,{helper,key}) {
  if(service.active?.size||service.waiting?.size)throw Error('运行中，请在工程空闲后提取');
  return editSuite(service,(root,record)=>applyExtraction(service,root,helper,key,record));
}

// Publish without replacing a path recreated by an editor. On file systems
// without hard links, exclusive copy still refuses an occupied destination.
function publish(source,path){
  try{linkSync(source,path);}
  catch(error){
    if(!['EPERM','ENOTSUP','ENOSYS','EOPNOTSUPP'].includes(error.code))throw error;
    copyFileSync(source,path,constants.COPYFILE_EXCL);
  }
  unlinkSync(source);
}

const check=path=>{
  const stat=lstatSync(path);
  if(realpathSync(path)!==path||!stat.isFile()||stat.nlink!==1)throw Error('REUSE_CHANGED · 路径已变化');
  return stat;
};
// The last read before rename cannot exclude an external save. Compare the
// file we actually moved and keep it if someone has recreated the path.
const replace=(path,expected,temp)=>{
  check(path);
  const previous=path+'.'+randomUUID()+'.previous';
  renameSync(path,previous);
  try{
    check(previous);
    if(readFileSync(previous,'utf8')!==expected)throw Error('REUSE_CHANGED · 原文件已修改');
    if(temp)publish(temp,path);
  }catch(error){
    try{publish(previous,path);}
    catch{throw Error('REUSE_CONFLICT · 保留并发修改与同目录 .previous 文件，请核对后继续');}
    throw error;
  }
  try{unlinkSync(previous);}
  catch{throw Error('REUSE_CONFLICT · 无法清理 .previous，请核对共享文件与各调用处');}
};

function applyExtraction(service,lockedRoot,helper,key,record) {
  const index=indexSuite(service.tests),row=index.rows.find(r=>r.id===helper);
  index.scope=service.team?.scope;
  const plan=row&&duplicate(index,row);
  if(index.root!==lockedRoot||!plan||key!==plan.key||index.skipped.length||index.truncated)throw Error('REUSE_CHANGED · 请刷新索引并核对依赖和修改范围');
  const {root}=index, target=join(root,plan.target);
  const absent=path=>!lstatSync(path,{throwIfNoEntry:false});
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
      writes.push({path,temp,source,mode,after,file});
      writeFileSync(temp,after,{flag:'wx',mode});
    }
    const valid=w=>{check(w.path);if(readFileSync(w.path,'utf8')!==w.source.code)throw Error('REUSE_CHANGED · 原文件已修改');};
    writes.forEach(valid);
    const journal=record([{file:plan.target,before:null,after:hash(module)},
      ...writes.map(w=>({file:w.file,before:w.source.digest,after:hash(w.after)}))]);
    try{writeFileSync(target,module,{flag:'wx',mode:0o600});}
    catch(error){
      if(error.code==='EEXIST')journal.rolledBack();
      throw error;
    }
    try {
      for(const w of writes){valid(w);replace(w.path,w.source.code,w.temp);w.done=true;}
    } catch(error) {
      if(error.message.startsWith('REUSE_CONFLICT'))throw error;
      for(const w of writes.filter(w=>w.done)){
        writeFileSync(w.temp,w.source.code,{flag:'wx',mode:w.mode});
        replace(w.path,w.after,w.temp);
      }
      replace(target,module);
      journal.rolledBack();
      throw error;
    }
    journal.complete();
    return {helper:plan.target+'#'+row.name,changed:plan.files,verification:'required'};
  } catch(error) {
    if(error.message.startsWith('REUSE_'))throw error;
    throw Error('REUSE_WRITE · 无法完成提取，请复核当前文件和目录权限');
  } finally {
    for(const w of writes)try{unlinkSync(w.temp);}catch{}
    for(const dir of created.reverse())try{rmdirSync(dir);}catch{}
  }
}

// Limit automatic edits to a single literal in a returned, read-only query.
// Neither an assertion argument nor a selector buried inside a callback qualifies.
export function locatorEdit(index,helper,from,to){
  const row=index.rows.find(r=>r.id===helper);
  if(!row||!row.global||index.truncated||index.skipped.length)throw Error('REPAIR_INDEX · 方法或调用关系不完整');
  if(!safeName(from)||!safeName(to)||!from.trim()||!to.trim()||from===to)throw Error('REPAIR_LOCATOR');
  const {file,line,col}=row;
  const {code}=index.files.get(file);
  let token;
  traverse(syntax(code,file),{Function({node}){
    if(loc(node)!==line||node.loc.start.column!==col)return;
    let call=node.body;
    if(call.type==='BlockStatement'){
      if(call.body.length!==1||call.body[0].type!=='ReturnStatement')return;
      call=call.body[0].argument;
    }
    if(call?.type==='AwaitExpression')call=call.argument;
    if(call?.type!=='CallExpression'||call.callee.type!=='MemberExpression'||call.callee.computed||
       call.arguments.length!==1||!nameOf(call.callee.object)||!node.params.some(p=>nameOf(p)===nameOf(call.callee.object)))return;
    const method=nameOf(call.callee.property),arg=call.arguments[0];
    if(['getByTestId','getByLabel','getByText'].includes(method))token=arg;
    if(['state','waitFor','isVisible'].includes(method)&&arg.type==='ObjectExpression'){
      const props=arg.properties;
      if(props.length!==2||props.some(p=>p.type!=='ObjectProperty'||p.computed))return;
      const get=key=>props.find(p=>nameOf(p.key)===key)?.value;
      if(['id','label','text'].includes(literal(get('strategy'))))token=get('value');
    }
  }});
  if(token?.type!=='StringLiteral'||token.value!==from)throw Error('REPAIR_LOCATOR · 只支持直接返回的单个只读定位查询');
  const replacement=JSON.stringify(to);
  const content=code.slice(0,token.start)+replacement+code.slice(token.end);
  syntax(content,file);
  const inputs=index.files.get(file).inputs.map(([path,digest])=>[path,path===file?hash(content):digest]);
  return {row,content,signature:hash(JSON.stringify(inputs)),diff:{file,line:loc(token),column:token.loc.start.column+1,
    before:code.slice(token.start,token.end),after:replacement}};
}

// Call only inside editSuite, after comparing the full frozen input.
export function publishLocator(root,record,file,before,after){
  const path=join(root,file),temp=path+'.'+randomUUID()+'.tmp';
  const mode=check(path).mode&0o777;
  writeFileSync(temp,after,{flag:'wx',mode});
  try{
    const journal=record([{file,before:hash(before),after:hash(after)}]);
    replace(path,before,temp);
    journal.complete();
  }finally{try{unlinkSync(temp);}catch{}}
}
