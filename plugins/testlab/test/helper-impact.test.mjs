import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {duplexPair} from 'node:stream';
import {once} from 'node:events';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync,symlinkSync,cpSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {lookup,inspectSources}=await load('code-index');
const {Runs}=await load('runs');
const {compareRuns}=await load('run-impact');
const helper='helpers/row.ts#pick';
function suite(t){
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'tl-impact-')));
  const tests=join(temp,'suite');
  mkdirSync(join(tests,'helpers'),{recursive:true});
  const write=(path,content)=>writeFileSync(join(tests,path),content);
  const change=i=>write('helpers/row.ts',`export function pick(row){return row.ids[${i}]}`);
  change(0);
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  return {temp,tests,write,change};
}

test('exact helper review distinguishes syntax, entry and effect across repairs and conversations', {timeout:60000},async t=>{
  const {temp,tests,write,change}=suite(t);
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  cpSync(join(plugin,'templates/project/kit'),join(tests,'kit'),{recursive:true});
  write('playwright.config.ts',"export default {projects:[{name:'api'}],workers:1}");
  for(const [id,extra,action] of [
    ['A','','const result=pick(row);'],
    ['B','import {pick as select} from "./helpers/row";','const result=await select(row);'],
    ['C','','const result=row.ids[1];'],
    ['D','function copy(record){return record.ids[0]}','const result=copy(row);'],
    ['E','','await pick(row); const result=row.ids[1];']
  ]){
    write(id+'.spec.ts',`import {test} from './kit/index';
      ${id==='D'||id==='B'?'':"import {pick} from './helpers/row'"}
      ${extra}
      test('${id}',async({lab})=>{
        const row={ids:['old','expected']};
        ${action}
        await lab.check({label:'identity',expected:'expected',actual:result})
      })`);
  }
  const service=new Runs(tests,join(temp,'data'));
  const run=async source=>{
    const {runId}=await service.start({requestId:randomUUID(),projects:['api'],environment:'fixture',purpose:'regression',
      requiredChecks:['identity']},undefined,source);
    await service.status({runId,waitFor:'completion',waitMs:25000});
    return service.report(runId);
  };
  const impact=(opts={})=>lookup(service,{helper,...opts}).impact;
  const caller=id=>impact().items.find(i=>i.kind==='caller'&&i.file===id+'.spec.ts');
  try{
    assert.equal(lookup(service,{query:'pick'}).impact,undefined);
    assert.deepEqual(impact().counts,{caller:3,importOnly:1,similar:1});
    assert.equal(impact().items.find(i=>i.kind==='importOnly').file,'C.spec.ts');
    assert.equal(impact().items.find(i=>i.kind==='similar').helper,'D.spec.ts#copy');
    assert.deepEqual(caller('B').usage,['value']);
    assert.deepEqual(caller('E').usage,['discarded']);
    const old=await run('first');
    assert.deepEqual(old.cases.filter(c=>c.result==='failed').map(c=>c.title).sort(),['A','B','D']);
    for(const id of ['A','B','E'])assert.equal(caller(id).observed?.[0]?.runId,old.run.runId,JSON.stringify(impact()));
    assert.ok(impact({platform:'ios'}).items.every(i=>!i.observed));
    change(1);
    assert.equal(caller('A').observed,undefined);
    assert.equal(impact().items.find(i=>i.kind==='similar').similarity,'literal-variation');
    const fresh=await run('first');
    assert.deepEqual(fresh.cases.filter(c=>c.result==='failed').map(c=>c.title),['D']);
    const comparison=compareRuns(service,fresh,old.run.runId,'first');
    assert.deepEqual(comparison.byProject.api.helperRecheck,{changed:3,same:1,missing:0,unknown:0});
    const requested=name=>compareRuns(service,fresh,old.run.runId,'first',name).byProject.api.requestedHelper;
    assert.equal(requested(helper).changed,3);
    assert.equal(requested(helper).formal,false);
    assert.equal(requested('D.spec.ts#copy').same,1);
    assert.equal(requested('temporary.ts#pick').originalCallers,0);
    assert.throws(()=>requested('not-an-id'),/INVALID_HELPER/);
    assert.equal(comparison.sameScopeRegression,false);
    assert.equal(caller('B').observed[0].result,'passed');
    assert.equal(caller('B').observed[0].runId,fresh.run.runId);
    assert.equal(caller('E').observed[0].result,'passed');
    assert.deepEqual(caller('E').usage,['discarded']);
    const other=await run('independent');
    assert.throws(()=>compareRuns(service,other,old.run.runId,'independent'),/RUN_NOT_FOUND/);
    assert.equal(caller('B').observed[0].runId,other.run.runId);
    assert.ok(impact({after:service.db.prepare('SELECT max(rowid) AS id FROM runs').get().id}).items.every(i=>!i.observed));
  }finally{
    for(const runId of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(runId);
      await service.status({runId,waitFor:'completion',waitMs:25000});
    }
    service.db.close();
  }
});

test('exact impact is paginated, scoped to source, excludes namesakes and never runs project code',async t=>{
  const {temp,tests,write,change}=suite(t);
  const inspect=opts=>lookup({tests},{helper,...opts}).impact;
  write('spec.spec.ts',`throw Error('must not run');
    import {pick} from './helpers/row';
    function linked(row){return pick(row)}
    test('indirect',()=>linked(row))
    test('unused',async()=>{const ignored=await pick(row)})
    test('other',()=>{function pick(row){return row.other};return pick(row)})
    const unrelated=record=>record.other
    function alternate(row){return row.ids['private-value']}
    ${Array.from({length:42},(_,i)=>"test('test"+i+"',()=>pick(row))").join('\n')}`);
  const first=inspect();
  assert.equal(first.counts.caller,44);
  assert.equal(first.counts.similar,0);
  assert.ok(first.items.some(i=>i.usage.includes('indirect')));
  assert.ok(first.items.some(i=>i.usage.includes('discarded')));
  assert.ok(!JSON.stringify(first).includes('private-value'));
  const cursor={impactOffset:first.next,impactDigest:first.inputDigest};
  assert.equal(first.items.length+inspect(cursor).items.length,44);
  assert.throws(()=>inspect({impactOffset:first.next}),/分页/);
  write('playwright.config.ts','throw Error("must not load configuration")');
  const {serveClient}=await load('protocol');
  const service=new Runs(tests,join(temp,'data'));
  const [client,socket]=duplexPair();
  serveClient(socket,service);
  let serial=0;
  const rpc=async(method,params)=>{
    const response=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++serial,method,params})+'\n');
    const {result,error}=JSON.parse((await response)[0]);
    if(error||result.isError)throw Error(error?.message??result.content[0].text);
    return result;
  };
  try{
    await rpc('initialize',{protocolVersion:'2025-03-26'});
    const {inputSchema}= (await rpc('tools/list')).tools.find(tool=>tool.name==='project_inspect');
    assert.equal(inputSchema.properties.reuse.properties.impactOffset.type,'integer');
    assert.equal(inputSchema.properties.reuse.properties.impactDigest.type,'string');
    const read=async opts=>{
      const result=await rpc('tools/call',{name:'project_inspect',arguments:{draft:true,reuse:{helper,...opts}}});
      const {preflight}=JSON.parse(result.content[0].text);
      assert.equal(preflight.scope,'draft');
      return preflight.reuse.impact;
    };
    assert.deepEqual(await read(),first);
    assert.deepEqual(await read(cursor),inspect(cursor));
    change(2);
    await assert.rejects(read(cursor),/REUSE_CHANGED/);
  }finally{
    client.destroy();
    socket.destroy();
    service.db.close();
  }
});

test('focused entry-wait review follows startup callbacks without warning on synchronization or routed checks',t=>{
  const {tests,write}=suite(t);
  write('helpers/nav.ts',`
    export function checkStartup(d,lab){return lab.step('read',()=>d.waitPage(ready,{...stable,timeoutMs:45000}))}
    export function navigateHome(d){return d.waitPage(ready)}
    export function checkEntry(d){return d.ensurePage(ready,{entry})}
    const options={observeOnly:true};
    export function observeStartup(d){return d.waitPage(ready,options)}
    export function checkNavigation(d){return d.waitPage(ready,{stopWhen:blocked})}
    export function synchronize(d){return d.waitPage(ready,{timeoutMs:45000})}
    export function verifyLaunch(d){return d.waitPage(ready,{stopWhen(tree){return !tree.foreground}})}
    export function 进入入口(d){return d.waitPage(ready)}
    export function classifiedEntry(d){return d.waitPage(ready,{intent:'entry',entry})}
    export function computedEntry(d){return d.waitPage(ready,{intent:'entry',entry(t){return 'unknown'}})}
    export function incompleteEntry(d){return d.waitPage(ready,{intent:'entry'})}
  `);
  write('routes.spec.ts',`import {checkStartup,checkEntry} from './helpers/nav'
    test('A @first',async()=>checkStartup(d,lab))
    test('B @second',async()=>checkEntry(d))`);
  write('testlab.flows.json',JSON.stringify(['first','second'].map(id=>({id,grep:'@'+id+'$',projects:['ios']}))));
  const scan=quality=>inspectSources({tests},{quality}).quality.items.filter(i=>i.kind==='entry-wait');
  assert.deepEqual(scan({scope:'suite'}).map(i=>i.line),[2,3,10,13]);
  assert.deepEqual(scan({flowId:'first'}).map(i=>[i.line,i.relation,i.probe]),[[2,'callee','alternate-entry']]);
  assert.deepEqual(scan({flowId:'second'}),[]);
  assert.deepEqual(scan({helper:'helpers/nav.ts#checkEntry'}),[]);
});
