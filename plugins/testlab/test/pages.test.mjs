import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectPages} from '../packages/plugin/templates/project/kit/pages.mjs';
import * as kit from '../packages/plugin/templates/project/kit/index.ts';

const ids=r=>r.rows.map(x=>x.id).join('');
const readOf=frames=>{const r={calls:0,async read(page){r.calls++;return typeof frames[page-1]==='function'?frames[page-1]():frames[page-1];}};return r;};

test('the kit exports collectPages for authors',()=>{
  assert.equal(typeof kit.collectPages,'function');
});

test('arrival is independent of the list, and visible emptiness is not inferred from missing rows',()=>{
  const classify=(page,rows=[],complete=false)=>kit.classifyCandidatePage({
    page:{fresh:true,arrived:true,...page},rows,complete});
  const unknown={status:'unknown',action:'inspect'};
  assert.deepEqual(classify({empty:true}),{status:'empty',action:'block'});
  assert.deepEqual(classify({}),unknown);
  assert.deepEqual(classify({},[],true),unknown);
  assert.deepEqual(classify({empty:true},[{id:'a'}],true),unknown);
  assert.deepEqual(classify({arrived:false,empty:true}),{status:'not-arrived',action:'check-navigation'});
  for(const page of [{arrived:'unknown'},{fresh:false},{loading:'yes'},{loadFailed:true,loading:true}])
    assert.deepEqual(classify({...page,empty:true}),unknown);
  assert.deepEqual(classify({loading:true,empty:true}),{status:'loading',action:'wait'});
  assert.deepEqual(classify({loadFailed:true,empty:true}),{status:'load-failed',action:'diagnose'});
  assert.deepEqual(classify({loading:true},[{id:'stale'}],true),{status:'loading',action:'wait'});
});

test('only a verified selection from the same complete batch proceeds to detail verification',()=>{
  const batch={page:{fresh:true,arrived:true},rows:[{id:'private'}],complete:true};
  const select=(b,exclude=[])=>kit.selectCandidate({...b,exclude,key:r=>r.id,eligible:()=>true});
  const decide=kit.classifyCandidatePage;
  const unknown={status:'unknown',action:'inspect'};
  assert.deepEqual(decide(batch),{status:'candidates',action:'select'});
  assert.deepEqual(decide(batch,select(batch)),{status:'ready',action:'verify'});
  assert.deepEqual(decide(batch,select(batch,['private'])),{status:'no-candidate',action:'block'});
  assert.deepEqual(decide(batch,select({...batch,rows:[{id:'private'}]})),unknown);
  for(const change of [{complete:false},{rows:[{}]},{rows:[...batch.rows,...batch.rows]},
    {page:{...batch.page,fresh:false}},{page:{...batch.page,empty:true}}]){
    const changed={...batch,...change};
    assert.deepEqual(decide(changed,select(changed)),unknown);
  }
});

test('pages join on a repeated tail, count overlap once and stop only on a confirmed end',async()=>{
  const calls=readOf([
    {rows:[{id:'a'},{id:'b'},{id:'c'}],complete:true},
    {rows:[{id:'b'},{id:'c'},{id:'d'}],complete:true},
    {rows:[{id:'d'},{id:'e'}],complete:true,atEnd:true},
  ]);
  const out=await collectPages(calls);
  assert.equal(out.status,'complete');
  assert.deepEqual(out.ids,['a','b','c','d','e']);
  assert.deepEqual(out.rows.map(r=>r.id),['a','b','c','d','e']);
  assert.deepEqual(out.duplicates,[]);
  assert.equal(out.overlap,3);
  assert.equal(out.pages,3);
  assert.equal(calls.calls,3);
});

test('a real duplicate inside one page or outside a page boundary is kept and reported',async()=>{
  const same=await collectPages(readOf([{rows:[{id:'a'},{id:'b'},{id:'b'}],complete:true,atEnd:true}]));
  assert.equal(same.status,'complete');
  assert.deepEqual(same.ids,['a','b','b']);
  assert.deepEqual(same.duplicates,['b']);
  const apart=await collectPages(readOf([
    {rows:[{id:'a'},{id:'b'}],complete:true},
    {rows:[{id:'c'},{id:'a'}],complete:true,atEnd:true},
  ]));
  assert.equal(apart.status,'complete');
  assert.deepEqual(apart.ids,['a','b','c','a']);
  assert.deepEqual(apart.duplicates,['a']);
  assert.equal(apart.overlap,0);
});

test('reordered pages without a contiguous tail still keep every member',async()=>{
  const out=await collectPages(readOf([
    {rows:[{id:'a'},{id:'b'},{id:'c'}],complete:true},
    {rows:[{id:'b'},{id:'a'},{id:'d'}],complete:true,atEnd:true},
  ]));
  assert.equal(out.status,'complete');
  assert.deepEqual(out.ids,['a','b','c','b','a','d']);
  assert.deepEqual(out.duplicates,['b','a']);
});

test('an empty frame is an end only when the reader confirms it',async()=>{
  const confirmed=await collectPages(readOf([
    {rows:[{id:'a'}],complete:true},
    {rows:[],complete:true,atEnd:true},
  ]));
  assert.equal(confirmed.status,'complete');
  assert.deepEqual(confirmed.ids,['a']);
  const bare=await collectPages(readOf([{rows:[],complete:true}]));
  assert.equal(bare.status,'incomplete');
  assert.equal(bare.reason,'empty');
});

test('loading, partial, malformed and identity-less frames never count as data',async()=>{
  const cases=[
    [{rows:[{id:'a'}],complete:true,loading:true},'loading'],
    [{rows:[{id:'a'}],complete:false},'partial'],
    [{rows:null,complete:true},'partial'],
    [null,'frame'],
    [{rows:[{id:'a'},{}],complete:true},'identity'],
    [{rows:[{id:'a'},{id:'   '}],complete:true},'identity'],
  ];
  for(const [frame,reason] of cases){
    const out=await collectPages(readOf([frame]));
    assert.equal(out.status,'incomplete',reason);
    assert.equal(out.reason,reason);
    assert.deepEqual(out.ids,[]);
  }
});

test('a failed read on any page is incomplete, keeps the cause and is never retried',async()=>{
  const timeout=Object.assign(new Error('WAIT_TIMEOUT'),{code:'WAIT_TIMEOUT'});
  let calls=0;
  const out=await collectPages({read:async page=>{
    calls++;
    if(page===1)return {rows:[{id:'a'}],complete:true};
    throw timeout;
  }});
  assert.equal(out.status,'incomplete');
  assert.equal(out.reason,'error');
  assert.equal(out.error,timeout);
  assert.deepEqual(out.ids,['a']);
  assert.equal(calls,2);
  assert.equal(out.pages,2);
});

test('the page limit and two frames without progress stop as incomplete',async()=>{
  let n=0;
  const endless=await collectPages({read:async()=>({rows:[{id:'x'+(++n)}],complete:true}),maxPages:3});
  assert.equal(endless.status,'incomplete');
  assert.equal(endless.reason,'limit');
  assert.deepEqual(endless.ids,['x1','x2','x3']);
  let calls=0;
  const stuck=await collectPages({read:async()=>{
    calls++;
    return calls===1?{rows:[{id:'a'},{id:'b'}],complete:true}:{rows:[{id:'b'}],complete:true};
  },maxPages:10});
  assert.equal(stuck.status,'incomplete');
  assert.equal(stuck.reason,'stalled');
  assert.equal(calls,3);
  assert.deepEqual(stuck.ids,['a','b']);
});

test('invalid options are refused before any read',async()=>{
  await assert.rejects(()=>collectPages(),TypeError);
  await assert.rejects(()=>collectPages({read:null}),TypeError);
  await assert.rejects(()=>collectPages({read:async()=>{},maxPages:0}),TypeError);
  await assert.rejects(()=>collectPages({read:async()=>{},maxPages:51}),TypeError);
  await assert.rejects(()=>collectPages({read:async()=>{},key:null}),TypeError);
});
