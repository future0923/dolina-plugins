import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {cpSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {isolatedRelayEnv,waitForRelayExit} from './relay-fixture.mjs';
import {endpoint} from '../packages/plugin/dist/location.mjs';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {inspectSources,lookup}=await import(pathToFileURL(join(plugin,'dist/code-index.mjs')));
const flow={id:'target',title:'target',grep:'@target$',projects:['android','ios'],
  requiredChecks:['normal'],requiredChecksByProject:{ios:['iosOnly']}};
const spec=`import {inspect as check} from './helpers/entry';
test('unrelated @other',async({lab})=>{ await lab.precondition({actual:before.length,expected:0}) })
test('main @target',async({lab})=>{
  await check(lab)
  await lab.check({label:'normal',actual:count,expected:count})
})`;

function suite(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'testlab-review-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const service={tests:join(root,'testlab')};
  function write(file,contents){
    const path=join(service.tests,file);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,contents);
  }
  const flows=rows=>write('testlab.flows.json',JSON.stringify(rows));
  const scan=(quality,extra=service)=>inspectSources(extra,{quality}).quality;
  flows([flow]);
  write('z.spec.ts',spec);
  write('helpers/entry.ts',`import {read} from './target';
    export function inspect(lab){read(lab); return rows[0]}`);
  write('helpers/target.ts',`throw Error('do not execute this module')
    export function read(lab){lab.check({label:'private data',expected:before.length,actual:after.length})}`);
  return {root,service,write,flows,scan};
}

test('focused source review finds a late flow and its imported aliases independently of legacy review limits',t=>{
  const {write,scan,service}=suite(t);
  for(let i=0;i<15;i++)write('a'+i+'.spec.ts',`test('unrelated',()=>page.waitForTimeout(4000))`);
  const quality={flowId:'target',platform:'android'};
  const reuse={query:'read',offset:4};
  const combined=inspectSources(service,{quality,reuse});
  assert.deepEqual(combined.reuse,lookup(service,reuse));
  assert.equal(combined.reuse.review.truncated,true);
  assert.deepEqual(combined.quality,scan(quality,{...service,get db(){throw Error('no history reads')}}));
  const result=combined.quality;
  assert.equal(result.coverage,'complete');
  assert.deepEqual(result.gaps,[]);
  assert.equal(result.truncated,false);
  assert.deepEqual(result.items.map(i=>[i.relation,i.kind,i.probe]),[
    ['target','self-check','wrong-result'],['callee','fixed-position','candidate'],['callee','count-only','membership']]);
  assert.doesNotMatch(JSON.stringify(result),/private data|do not execute/);
  assert.ok(scan({...quality,platform:'ios'}).items.some(i=>i.kind==='check-contract'&&i.unconfirmed===1));
  assert.deepEqual(scan({...quality,platform:'api'}).gaps,['platform-mismatch']);
  const before=result.inputDigest;
  write('helpers/target.ts','export function read(lab){}');
  assert.notEqual(scan(quality).inputDigest,before);
  assert.ok(!scan(quality).items.some(i=>i.kind==='count-only'));
});

test('helper review follows callers and dependencies, not siblings or unbound source literals',t=>{
  const {write,scan}=suite(t);
  write('another.spec.ts',`import {inspect} from './helpers/entry';
    test('linked',async({lab})=>{await inspect(lab); await page.waitForTimeout(20)})
    test('unrelated',({lab})=>lab.precondition({actual:before.length,expected:0}))`);
  const result=scan({helper:'helpers/entry.ts#inspect'});
  assert.equal(result.scope,'helper');
  assert.deepEqual(result.items.map(i=>[i.relation,i.kind]),[
    ['target','fixed-position'],['callee','count-only'],['caller','fixed-delay'],['caller','check-contract'],['caller','self-check']]);
  assert.deepEqual(scan({helper:'helpers/entry.ts#absent'}).gaps,['missing-helper']);
  const suiteReview=scan({scope:'suite'});
  assert.ok(suiteReview.items.some(i=>i.kind==='empty-list'));
});

test('ambiguous helper names require the exact indexed position and never mix a sibling in one line',t=>{
  const {service,write,scan}=suite(t);
  write('duplicate.spec.ts',`test('one',()=>{function pick(){return rows[0]}pick()});test('two',()=>{function pick(){page.waitForTimeout(3)}pick()})`);
  const result=scan({helper:'duplicate.spec.ts#pick'});
  assert.deepEqual(result.gaps,['ambiguous-helper']);
  const [first,second]=lookup(service,{query:'pick'}).matches;
  assert.deepEqual([first,second].map(({helper})=>scan({helper}).items.map(i=>i.kind)).sort(),
    [['fixed-delay'],['fixed-position']]);
});

test('quality does not broaden missing, ambiguous, unsupported or invalid targets',t=>{
  const {write,flows,scan}=suite(t);
  const target={flowId:'target'};
  for(const quality of [{},null,[],{scope:'project'},{...target,helper:'a.ts#foo'},
    {helper:'../outside.ts#name'},{helper:'C:\\outside.ts#name'},{helper:'/tmp/test.ts#name'},
    {flowId:'()'},{scope:'suite',run:true},{...target,platform:'x/../../y'}])
    assert.throws(()=>scan(quality),/QUALITY_SCOPE/);
  function unknown(gap){
    const result=scan(target);
    assert.equal(result.coverage,'unavailable');
    assert.deepEqual(result.items,[]);
    assert.ok(result.gaps.includes(gap));
  }
  flows([]);unknown('missing-flow');
  flows([flow,flow]);unknown('ambiguous-flow');
  flows([{...flow,grep:'(.)*'}]);unknown('unresolved-selector');
  write('testlab.flows.json','[');unknown('invalid-manifest');
  flows([flow]);write('z.spec.ts',`test('unrelated',()=>rows[0])`);unknown('unresolved-case');
  write('z.spec.ts',spec+`\ntest('duplicate @target',()=>rows[0])`);unknown('ambiguous-case');
});

test('dynamic references, skipped sources and bounded output are distinct from no findings',t=>{
  const {write,flows,scan}=suite(t);
  flows([{...flow,requiredChecks:['normal'],requiredChecksByProject:{}}]);
  const target={flowId:'target'};
  const source=body=>write('z.spec.ts',`test('normal @target',({lab})=>{lab.check({label:'normal',actual:value,expected:1});${body}})`);
  source('');
  assert.deepEqual(scan(target).items,[]);
  assert.equal(scan(target).coverage,'complete');
  source('methods[key]()');
  assert.deepEqual(scan(target).gaps,['dynamic-call']);
  write('helpers/bad.ts','export function {');
  assert.ok(scan(target).gaps.includes('skipped-files'));
  write('helpers/bad.ts','export function fine(){}');
  source('page.waitForTimeout(50);\n'.repeat(40)+'rows[0];');
  const many=scan(target);
  assert.equal(many.truncated,true);
  assert.equal(many.items.length,12);
  assert.equal(many.coverage,'complete');
  assert.equal(many.items[1].kind,'fixed-position');
  assert.ok(Buffer.byteLength(JSON.stringify(many))<=12*1024);
});

test('project_inspect exposes optional quality without device checks or workspace code execution',async t=>{
  const {root,service,write}=suite(t);
  const sentinel=join(root,'executed');
  write('playwright.config.ts',`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(sentinel)},'executed');`);
  const data=join(root,'data');
  const child=spawn(process.execPath,[join(plugin,'dist/testlabd.mjs')],{
    cwd:root,env:isolatedRelayEnv(root,data),stdio:['pipe','pipe','inherit']
  });
  const exit=once(child,'exit');
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let serial=0;
  async function rpc(method,params={}){
    const id=++serial;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    const response=JSON.parse((await lines.next()).value);
    assert.equal(response.id,id);
    assert.equal(response.error,undefined);
    return response.result;
  }
  async function inspect(args){
    const reply=await rpc('tools/call',{name:'project_inspect',arguments:{draft:true,...args}});
    if(reply.isError)throw Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text).preflight;
  }
  try{
    await rpc('initialize',{protocolVersion:'2025-03-26'});
    const tool=(await rpc('tools/list')).tools.find(x=>x.name==='project_inspect');
    assert.equal(tool.annotations.readOnlyHint,true);
    assert.ok(tool.inputSchema.properties.quality);
    const quality={flowId:'target',platform:'android'};
    assert.equal((await inspect({})).quality,undefined);
    const targeted=await inspect({quality,draft:undefined});
    assert.equal(targeted.scope,'draft');
    assert.equal(targeted.reuse,undefined);
    assert.deepEqual(targeted.quality,inspectSources(service,{quality}).quality);
    const combined=await inspect({quality,lessons:{query:'read'}});
    assert.deepEqual(combined.quality,targeted.quality);
    assert.equal(combined.probes,undefined);
    cpSync(join(plugin,'templates/project/kit'),join(service.tests,'kit'),{recursive:true});
    assert.equal((await inspect({})).probes,undefined);
    const plan=(await inspect({quality})).probes;
    assert.equal(plan.kit,'current');
    assert.match(plan.routing,/lab\.route/);
    assert.match(combined.authoringPolicy,/双端共用业务规则/);
    assert.deepEqual(plan.suggested,['candidate','membership']);
    assert.equal(plan.command,'node support/probe.mjs');
    assert.equal((await inspect({lessons:{query:'read'}})).probes.kit,'current');
    write('kit/index.ts',`throw Error("old kit must not be executed")`);
    const old=(await inspect({quality})).probes;
    assert.equal(old.kit,'review');
    assert.equal(old.routing,undefined);
    assert.equal(old.command,undefined);
    assert.equal(old.membershipExample,undefined);
    assert.ok(combined.reuse.matches.length);
    await assert.rejects(inspect({quality:{...quality,scope:'suite'}}),/QUALITY_SCOPE/);
    assert.equal(existsSync(sentinel),false);
  }finally{
    child.stdin.end();
    await exit;
    await waitForRelayExit(endpoint(root,join(data,'testlab')));
  }
});

test('entry review separates navigation from content and excludes empty-state alternatives and UI anchors',t=>{
  const {write,scan}=suite(t);
  write('helpers/route.ts',`
    export async function route(d){
      const config={...common,arrived:t=>{
        if(isOther(t)) return different(t)
        const frame=inspect(t)
        return (frame.valid && frame.kindRows>0) || (opened && reveal(frame))
      }}
      await enterPage(d,config)
      await d.ensurePage(t=>onPage(t) && t.results.length>=1)
      await d.waitPage(t=>0<t.cards.size,{intent:'entry',entry:go})
      await d.ensurePage(t=>onPage(t) && t.rows.some(selectable))
      await enterPage(d,{arrived(t){return t.itemCount>0}})
    }
    export async function safe(d){
      await d.waitPage(t=>t.items.length>0,{observeOnly:true})
      await d.ensurePage(t=>onPage(t) && (t.items.length>0 || emptyState(t)))
      await d.ensurePage(t=>onPage(t) && present(t,'private anchor').length===1)
      await d.ensurePage(t=>onPage(t) && t.rows.length===0)
      await enterPage(d,{arrived:t=>t.items.length>0,...dynamic})
      await enterPage(d,{get arrived(){return t.items.length>0}})
    }
  `);
  const result=scan({helper:'helpers/route.ts#route'});
  assert.deepEqual(result.items.map(x=>[x.kind,x.probe,x.line]),[8,9,10,11,12].map(n=>['entry-data','alternate-entry',n]));
  assert.deepEqual(scan({helper:'helpers/route.ts#safe'}).items,[]);
  assert.doesNotMatch(JSON.stringify(result),/private anchor/);
});

test('page-label veto flags unscoped words once per source line without returning screen text',t=>{
  const {write,scan}=suite(t);
  const file='helpers/screen.ts';
  write(file,`export function ready(t){
      if(!canInspectViewport(t)||has(t,'private banner'))return false
      if(!canInspectViewport(t)||hasText(t,'private overlay'))return false
      if(!canInspectViewport(t)||containsText(t,'private title'))return false
      return canInspectViewport(t)&&!has(t,'private word')&&!hasText(t,'private caption')&&has(t,'private anchor')
    }`);
  const result=scan({helper:file+'#ready'});
  assert.equal(result.coverage,'complete');
  assert.deepEqual(result.items,[2,3,4,5].map(line=>({
    file,line,kind:'page-label-veto',relation:'target',probe:'alternate-entry'
  })));
  assert.doesNotMatch(JSON.stringify(result),/private|banner|overlay|caption/);
});

test('page-label veto leaves scoped locators, positive anchors, collections and business checks alone',t=>{
  const {write,scan}=suite(t);
  write('helpers/screen.ts',`export function ready(t,region){
      if(!canInspectViewport(t)||has(t,'dialog caption',{role:'dialog'}))return false
      if(!canInspectViewport(t)||containsText(t,'menu item',{region}))return false
      if(!canInspectViewport(t)||hasText(region,'scoped hint'))return false
      return canInspectViewport(t)&&hasText(t,'target screen')
    }
    export function member(ids){
      if(has(ids,'archived'))return false
      return !ids.has('hidden')&&ids.has('visible')
    }
    export function verify(lab,t){
      lab.check({label:'warning absent',actual:hasText(t,'warning'),expected:false})
      lab.check({label:'unchanged',actual:!has(t,'removed'),expected:true})
    }`);
  for(const name of ['ready','member','verify'])
    assert.deepEqual(scan({helper:'helpers/screen.ts#'+name}).items,[]);
});

test('both entry flows surface the same page-label veto through their shared helper only',t=>{
  const {write,flows,scan}=suite(t);
  const file='helpers/screen.ts';
  write(file,`export function ready(t){
      return canInspectViewport(t)&&!has(t,'private hint')&&has(t,'private heading')
    }
    export function other(t){
      if(!canInspectViewport(t)||has(t,'private sibling'))return false
      return true
    }`);
  write('z.spec.ts',`import {ready,other} from './helpers/screen'
    test('first @alpha',()=>ready(snapshot()))
    test('unrelated @other',()=>other(snapshot()))`);
  write('b.spec.ts',`import {ready as arrived} from './helpers/screen'
    test('second @beta',()=>arrived(snapshot()))`);
  flows([peerFlow('alpha','android',[]),peerFlow('beta','ios',[])]);
  const finding={file,line:2,kind:'page-label-veto',probe:'alternate-entry'};
  for(const [flowId,platform] of [['alpha','android'],['beta','ios']]){
    const result=scan({flowId,platform});
    assert.equal(result.coverage,'complete');
    assert.deepEqual(result.items,[{...finding,relation:'callee'}]);
    assert.doesNotMatch(JSON.stringify(result),/private|sibling/);
  }
  assert.deepEqual(scan({helper:file+'#ready'}).items,[{...finding,relation:'target'}]);
});

test('truncated flow review still points to the exact page predicates',t=>{
  const {write,flows,scan}=suite(t);
  write('helpers/entry.ts',"export function landed(t){return canInspectViewport(t)&&!has(t,'private')}");
  write('a.spec.ts',`import {landed} from './helpers/entry'
    test('first @alpha',async()=>{${"await page.waitForTimeout(42);\n".repeat(20)} landed(snapshot())})`);
  flows([peerFlow('alpha','ios',[])]);
  const q=scan({flowId:'alpha',platform:'ios'});
  assert.equal(q.truncated,true);
  assert.deepEqual(q.pageLabelHelpers,['helpers/entry.ts#landed']);
  assert.ok(Buffer.byteLength(JSON.stringify(q))<=12*1024);
});

test('long-wait reviews explicit large page waits without exposing predicates or overriding navigation hints',t=>{
  const {write,scan}=suite(t);
  write('helpers/page.ts',`const timeoutMs=60_000 as const
    const options={timeoutMs,stableMs:1500} as const
    export async function inspect(d){
      await d.waitPage(t=>t.title==='private target',{timeoutMs:60000,stableMs:1500})
      await d.waitUntil(ready,options)
      await d.ensurePage(ready,{'timeoutMs':90000,intervalMs:500})
    }
    export async function safe(d,timeoutMs){
      await d.waitPage(ready,{timeoutMs})
      await d.waitPage(ready,{timeoutMs:12000})
      await d.waitUntil(ready,{timeoutMs:60000,stopWhen:failed})
      await d.waitPage(ready,{timeoutMs:60000,viewport:{direction:'down',when:below}})
      await d.ensurePage(ready,{timeoutMs:60000,from,navigate})
      await d.waitPage(ready,{intent:'entry',entry,timeoutMs:60000})
      await d.waitPage(ready,{...dynamic,timeoutMs:60000})
      await d.waitPage(ready,{timeoutMs:60000,...dynamic})
      await d.waitPage(ready,{get timeoutMs(){throw Error('unreachable')}})
      await d.waitPage(ready,{timeoutMs:60000,[other]:guard})
      await d.scrollTo(target,options)
      await d.tapVerified(target,options)
    }
    export async function checkEntry(d){
      await d.waitPage(ready,options)
      while(active){try{await d.waitUntil(ready,{timeoutMs:60000})}catch{continue}}
    }`);
  const result=scan({helper:'helpers/page.ts#inspect'});
  assert.deepEqual(result.items.map(i=>[i.line,i.kind,i.probe]),[4,5,6].map(n=>[n,'long-wait','clipped-list']));
  assert.equal(result.coverage,'complete');
  assert.doesNotMatch(JSON.stringify(result),/private target|60000|90000/);
  assert.deepEqual(scan({helper:'helpers/page.ts#safe'}).items,[]);
  assert.deepEqual(scan({helper:'helpers/page.ts#checkEntry'}).items.map(i=>i.kind),['entry-wait','retry-wait']);
});

test('repeat-read only suggests reusing a discarded wait immediately followed by the same device page',t=>{
  const {write,scan}=suite(t);
  write('helpers/page.ts',`export async function inspect(d,other){
    await d.waitUntil(t=>t.label==='private-page')
    const a=await d.page()
    const b=await d.waitPage(ready)
    const independent=await d.page()
    await d.waitUntil(ready)
    const another=await other.page()
    await d.waitPage(ready)
    await d.tap(target)
    const after=await d.page()
    await d.waitPage(ready)
    return await d.page()
  }`);
  const result=scan({helper:'helpers/page.ts#inspect'});
  assert.deepEqual(result.items.map(i=>[i.line,i.kind,i.probe]),[[2,'repeat-read','late-ready'],[11,'repeat-read','late-ready']]);
  assert.doesNotMatch(JSON.stringify(result),/private-page/);
});

test('repeat-detail suggests reviewing complete round-trip adapters without evaluating or exposing callbacks',t=>{
  const {write,scan,service}=suite(t);
  const file='helpers/adapter.ts';
  write(file,`throw Error('do not load this adapter')
    export function group(){
      const read=async()=>['private identifier']
      async function choose(){}
      return {read,candidates:choose,async locate(){},act:async()=>{},'openFromList'(){},async owns(){}} satisfies Port
    }
    export const inline=()=>[{
      id:'private key',checks:labels,async read(){},candidates(){},locate(){},act(){},openFromList(){},owns(){}
    }]
  `);
  const helper=file+'#group',result=scan({helper});
  assert.deepEqual(result.items,[{file,kind:'repeat-detail',line:5,relation:'target',probe:'wrong-result'}]);
  const {review,matches}=lookup(service,{helper});
  assert.deepEqual(review.items.filter(i=>i.kind==='repeat-detail').map(i=>i.line),[5,7]);
  assert.deepEqual(matches[0].reviewKinds,['repeat-detail']);
  assert.doesNotMatch(JSON.stringify([result,review]),/private identifier|private key|do not load/);
  write('z.spec.ts',`import {group,inline} from './helpers/adapter'
    test('other @other',({lab})=>lab.roundTrip({groups:inline()}))
    test('main @target',({lab})=>lab.roundTrip({groups:[{...group(),id:'first',checks:['normal','detail','remove']}]}))`);
  const focused=scan({flowId:'target',platform:'android'});
  assert.deepEqual(focused.items,[{...result.items[0],relation:'callee'}]);
  assert.equal(focused.coverage,'complete');
});

test('repeat-detail skips existing, ambiguous, extended and partial adapter shapes',t=>{
  const {write,scan}=suite(t);
  const methods='async read(){}, candidates(){},locate(){}, act(){},openFromList(){}';
  const full=methods+',owns(){}';
  write('helpers/safe.ts',`export function safe(other){
    const dynamic={${full}}
    dynamic.locateOpened=other
    const base={${full}}
    return [dynamic, {...base,locateOpened:other},
      {${full},locateOpened(){}},{'locateOpened':other,${full}},
      {...other,${full}},{${full},...other},{${full},[key]:other},
      {${full},__proto__:other},{${full},read(){}},
      {${methods}},{${methods},owns:false},{${methods},get owns(){throw Error()}},
      {${methods},owns:other},{${methods},owns:build()},
      {read:true,candidates:[],locate:'ok',act:true,openFromList:1,owns:false}
    ]
  }`);
  assert.deepEqual(scan({helper:'helpers/safe.ts#safe'}).items,[]);
});

test('retry review detects repeated wait budgets without crossing functions, deadlines or terminal handlers',t=>{
  const {write,scan}=suite(t);
  write('helpers/route.ts',`
    export async function route(d,attemptMs){
      for(let i=1;i<=2;i++){
        try{return await d.waitPage(arrived,{...observe,timeoutMs:attemptMs})}
        catch(error){if(!isTimeout(error))throw error}
        if(arrived(await d.page()))return
      }
      while(active){
        try{await d.waitUntil(ready,{timeoutMs:1000})}catch{continue}
      }
    }
    export async function safe(d){
      try{await d.waitPage(ready,{timeoutMs:1000})}catch{}
      for(let i=1;i<=2;i++){
        try{await d.waitPage(ready,{timeoutMs:remainingMs})}catch{}
        try{await d.waitPage(ready,{timeoutMs:1000,...dynamic})}catch{}
        try{d.waitPage(ready,{timeoutMs:1000})}catch{}
        try{await d.waitPage(ready,{timeoutMs:end-Date.now()})}catch{}
        try{await d.waitPage(ready,{timeoutMs:1000})}catch(e){throw e}
        const check=async()=>{try{await d.waitPage(ready,{timeoutMs:1000})}catch{}}
        try{await d.waitPage(ready,{timeoutMs:1000})}catch{break}
      }
      for(const target of targets){
        try{await d.waitPage(target,{timeoutMs:1000})}catch{}
      }
    }
  `);
  const result=scan({helper:'helpers/route.ts#route'});
  assert.deepEqual(result.items.map(x=>[x.kind,x.probe,x.line]),[4,9].map(n=>['retry-wait','late-ready',n]));
  assert.deepEqual(scan({helper:'helpers/route.ts#safe'}).items,[]);
});

test('candidate review resolves local constants, aliases and numeric ids while preserving shadowed dynamic choices',t=>{
  const {write,scan}=suite(t);
  write('helpers/choose.ts',`
    const chosen='private sample' as const
    const names=[chosen,'private alternate'] as const
    export function choose(rows){
      rows.find(row=>{const title=chosen;return row.title===title})
      rows.filter(row=>{return names.includes(row.name)})
      rows.findIndex(row=>row.id===12345678)
    }
    export function safe(rows){
      rows.find((row,chosen)=>row.title===chosen)
      rows.find(row=>{const chosen=fromBaseline();return row.title===chosen})
      rows.find(row=>row.label==='Remove')
      rows.find(row=>row.status===1)
      rows.filter(row=>{const names=fromBaseline();return names.includes(row.name)})
    }
  `);
  const result=scan({helper:'helpers/choose.ts#choose'});
  assert.deepEqual(result.items.map(x=>[x.kind,x.probe,x.line]),[5,6,7].map(n=>['fixed-candidate','candidate',n]));
  assert.deepEqual(scan({helper:'helpers/choose.ts#safe'}).items,[]);
  assert.doesNotMatch(JSON.stringify(result),/private sample|private alternate|12345678/);
});

function peerFlow(id,platform,requiredChecks,title='shared outcome'){
  return {id,title,grep:'@'+id+'$',projects:[platform],requiredChecks};
}

test('independent platform reviews find shared outcomes across different titles, guest entry and starting counts',t=>{
  const {write,flows,scan}=suite(t);
  const required=['private identity','private membership'];
  const primary=peerFlow('alpha','android',required,'first path');
  const peer={...peerFlow('beta','ios',[],'another workflow'),requiredChecksByProject:{ios:[...required].reverse()}};
  write('helpers/compare.ts',`export function compare(before,after){return before.every(item=>after.includes(item))}`);
  write('helpers/visit.ts',`export function visit(page){page.waitForTimeout(1000)}`);
  write('z.spec.ts',`import {compare} from './helpers/compare'
    test('target @alpha',async({lab})=>{
      if(!signedIn)await login()
      lab.precondition({actual:before.length,expected:0})
      compare(before,after)
    })`);
  write('b.spec.ts',`import {compare as compareItems} from './helpers/compare'
    import {visit} from './helpers/visit'
    test('peer @beta',async({lab})=>{
      visit(page)
      compareItems(before,after)
      dynamic[key]()
    })`);
  const quality={flowId:'alpha'};
  flows([primary]);
  const before=scan(quality);
  flows([primary,peer]);
  const after=scan(quality);
  assert.deepEqual(after.items,before.items);
  assert.deepEqual(after.gaps,before.gaps);
  assert.equal(after.coverage,'complete');
  assert.equal(after.truncated,before.truncated);
  assert.deepEqual(after.peerReview,{status:'candidate',truncated:false,candidates:[{
    flowId:'beta',platform:'ios',file:'b.spec.ts',line:3,signals:['checks','helpers'],
    sharedHelpers:['helpers/compare.ts#compare'],peerHelpers:['helpers/visit.ts#visit'],
    targetOnlyKinds:['empty-list'],peerOnlyKinds:['fixed-delay']
  }]});
  const other=scan({flowId:'beta',platform:'ios'});
  assert.equal(other.coverage,'partial');
  assert.equal(other.peerReview.candidates[0].flowId,'alpha');
  assert.deepEqual(other.peerReview.candidates[0].targetOnlyKinds,['fixed-delay']);
  assert.deepEqual(other.peerReview.candidates[0].peerOnlyKinds,['empty-list']);
  assert.doesNotMatch(JSON.stringify(after),/private|first path|another workflow|signedIn/);
  assert.equal(scan({helper:'helpers/compare.ts#compare'}).peerReview,undefined);
  assert.equal(scan({scope:'suite'}).peerReview,undefined);
});

test('title or generic helpers alone do not equate different goals, shared entries, sibling projects or unresolvable peers',t=>{
  const {write,flows,scan}=suite(t);
  const primary=peerFlow('alpha','android',['create a record','check visibility']);
  const peer=peerFlow('beta','ios',['delete a note','check consent']);
  write('z.spec.ts',`import {open} from './helpers/common'
    test('target @alpha',()=>open())
    test('peer @beta',()=>open())
    test('same @same',()=>open())
    test('multi @multi',()=>open())
    test('duplicate @dup',()=>open())
    test('duplicate again @dup',()=>open())`);
  write('helpers/common.ts','export function open(){}');
  const shared={...primary,id:'shared',projects:['android','ios']};
  flows([primary,peer,shared,{...primary,id:'alias',projects:['ios']},
    peerFlow('same','android',primary.requiredChecks),
    {...shared,id:'multi',grep:'@multi$'},peerFlow('dup','ios',primary.requiredChecks),
    peerFlow('missing','ios',primary.requiredChecks),
    {...peerFlow('bad','ios',42),grep:'@beta$'}]);
  const first=scan({flowId:'alpha'});
  assert.equal(first.coverage,'complete');
  assert.deepEqual(first.peerReview,{status:'none',truncated:false,candidates:[]});
  assert.equal(scan({flowId:'shared',platform:'ios'}).peerReview,undefined);
  const unrelated=suite(t);
  unrelated.write('z.spec.ts',"test('peer @beta',()=>{})");
  unrelated.flows([peerFlow('beta','ios',primary.requiredChecks)]);
  assert.equal(unrelated.scan({flowId:'beta'}).peerReview.status,'none');
  assert.equal(scan({flowId:'alpha'}).peerReview.status,'none');
});

test('peer review preserves ambiguity for overlapping wording with shared methods and bounds sensitive or duplicate results',t=>{
  const {write,flows,scan}=suite(t);
  const primary=peerFlow('alpha','android',['核对所有目标对象的变更结果','重新打开对象的详细记录'],'跨界面对象核对与保存');
  const peers=Array.from({length:5},(_,i)=>peerFlow('other'+i,'ios',
    ['重新打开对象的详细记录并核对内容','保存所选对象'],'跨界面对象核对与回读'));
  const excluded=peerFlow('secret-flow','ios',primary.requiredChecks,primary.title);
  const duplicate=peerFlow('dupe','ios',primary.requiredChecks,primary.title);
  const rows=[primary,excluded,duplicate,...peers];
  flows([...rows,{...duplicate,grep:'@other1$'}]);
  write('helpers/shared.ts','export function evaluate(){}');
  write('z.spec.ts',"import {evaluate} from './helpers/shared'\n"+
    rows.map(row=>"test('case @"+row.id+"',()=>evaluate())").join('\n'));
  const result=scan({flowId:'alpha'});
  assert.equal(result.peerReview.status,'ambiguous');
  assert.equal(result.peerReview.truncated,true);
  assert.equal(result.peerReview.candidates.length,3);
  for(const item of result.peerReview.candidates){
    assert.match(item.flowId,/^other/);
    assert.deepEqual(item.signals,['check-terms','title','helpers']);
  }
  assert.doesNotMatch(JSON.stringify(result),/核对|重新|保存|secret-flow|dupe/);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=12*1024);
});
