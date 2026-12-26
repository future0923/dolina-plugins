// Playwright's optional Babel epilogue. Record entry only, never arguments,
// source or return values. Keep source locations and expression return values.
const {createHash}=require('node:crypto');
const {relative,isAbsolute,sep}=require('node:path');
const hash=s=>createHash('sha256').update(s).digest('hex');
module.exports=({types:t})=>({
  pre(file){
    const path=relative(process.cwd(),file.opts.filename).split(sep).join('/');
    if(isAbsolute(path)||path.startsWith('../')||file.code.length>262144)return;
    this.path=path;
    this.digest=hash(file.code);
  },
  visitor:{
    // Embed the digest of the exact compiler input, including cache hits.
    // Only execution in a worker records it. A transform alone proves nothing.
    Program(path,state){
      if(!state.path||path.scope.hasBinding('globalThis',true))return;
      const mark=t.optionalCallExpression(t.memberExpression(t.identifier('globalThis'),
        t.stringLiteral('__dolinaTestLabLoad'),true),[t.stringLiteral(hash(state.path)),t.stringLiteral(state.digest)],true);
      path.node.body.unshift(t.expressionStatement(mark));
    },
    Function(path,state){
      const n=path.node;
      if(!state.path||state.path.startsWith('kit/')||!n.loc||!n.body||n.generator||n.declare||path.scope.hasBinding('globalThis',true))return;
      if(!n.id&&!path.parentPath.isVariableDeclarator()&&!path.isClassMethod()&&!path.isObjectMethod())return;
      const {line,column}=n.loc.start;
      const id=hash(JSON.stringify([state.path,line,column,state.digest]));
      const call=t.optionalCallExpression(t.memberExpression(t.identifier('globalThis'),
        t.stringLiteral('__dolinaTestLabHelperHit'),true),[t.stringLiteral(id)],true);
      if(t.isBlockStatement(n.body))n.body.body.unshift(t.expressionStatement(call));
      else n.body=t.sequenceExpression([call,n.body]);
    }
  }
});
