import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Test the actual package export. Resolve Playwright from this workspace
// even if the staged service is immutable and has no development peers.
let entry='@dolina/testlab';
if(process.env.TESTLAB_STAGED_PLUGIN){
  const dir=mkdtempSync(join(tmpdir(),'testlab-helper-probe-'));
  test.after(()=>rmSync(dir,{recursive:true,force:true}));
  cpSync(join(process.env.TESTLAB_STAGED_PLUGIN,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'junction');
  entry=pathToFileURL(join(dir,'kit','index.ts'));
}
const {probeHelper,selectCandidate,compareMembership,planRecovery}=await import(entry);
const candidate=s=>selectCandidate({...s,key:r=>r.id,eligible:r=>r.eligible});
const edit=({before,after,requested,complete})=>!complete?'incomplete':
  before.id===after.id&&before.other===after.other&&after.value===requested?'match':'mismatch';

test('public synthetic probes call the same helpers, reproduce from seed and freeze all inputs',async()=>{
  for(const [kind,run,checked] of [['candidate',candidate,10],['membership',compareMembership,10],['edit',edit,6]]){
    const capture=async seed=>{
      const inputs=[];
      function frozen(value){
        if(typeof value!=='object')return;
        assert.ok(Object.isFrozen(value));
        for(const v of Object.values(value))frozen(v);
      }
      const receipt=await probeHelper({kind,seed,run:async sample=>{
        frozen(sample);
        inputs.push(sample);
        return run(sample);
      }});
      assert.equal(inputs.length,checked);
      assert.deepEqual(receipt,{kind,seed:receipt.seed,checked});
      return {receipt,inputs};
    };
    const first=await capture();
    assert.deepEqual(await capture(first.receipt.seed),first);
    assert.notDeepEqual((await capture(0)).inputs,(await capture(0xffffffff)).inputs);
  }
});

test('any eligible unique ID is valid and candidate selection must handle reordering and ambiguity',async()=>{
  await probeHelper({kind:'candidate',run:s=>candidate({...s,rows:s.rows.toReversed()})});
  for(const [scenario,run] of [
    ['excluded-first',s=>({status:'selected',id:s.rows[0].id})],
    ['disabled-first',s=>candidate({...s,rows:s.rows.map(r=>({...r,eligible:true}))})],
    ['duplicate-id',s=>candidate({...s,rows:s.rows.filter(r=>r.eligible)})],
    ['ambiguous',s=>candidate(s).status==='ambiguous'?{status:'none'}:candidate(s)],
    ['incomplete',s=>candidate({...s,complete:true})]
  ])await assert.rejects(probeHelper({kind:'candidate',seed:21,run}),
    {message:'PROBE_FAILED · candidate / '+scenario+' · seed=21'});
});

test('same count and a present target do not prove preservation, including repeated members',async()=>{
  for(const [scenario,run] of [
    ['same-count-substitution',()=> 'match'],
    ['same-count-substitution',s=>{
      compareMembership(s);
      return s.added.every(id=>s.after.includes(id))&&s.before.length+s.added.length===s.after.length?
        'match':'mismatch';
    }],
    ['multiplicity',s=>s.before.length===s.after.length&&s.before.every(id=>s.after.includes(id))?
        'match':compareMembership(s)],
    ['wrong-removal',s=>s.removed.length?'match':compareMembership(s)],
    ['incomplete',s=>compareMembership({...s,complete:true})],
    ['empty',()=> 'mismatch']
  ])await assert.rejects(probeHelper({kind:'membership',run,seed:42}),
    {message:'PROBE_FAILED · membership / '+scenario+' · seed=42'});
});

test('noncollection edit probes detect unchanged and wrong records as well as collateral changes',async()=>{
  for(const [scenario,run] of [
    ['unchanged',()=> 'match'],
    ['wrong-value',s=>s.after.value!==s.before.value?'match':'mismatch'],
    ['wrong-id',s=>s.after.value===s.requested?'match':'mismatch'],
    ['other-changed',s=>edit({...s,after:{...s.after,other:s.before.other}})],
    ['incomplete',s=>edit({...s,complete:true})]
  ])await assert.rejects(probeHelper({kind:'edit',run,seed:0}),
    {message:'PROBE_FAILED · edit / '+scenario+' · seed=0'});
});

test('cleanup requires independent evidence, even when business checks failed',async()=>{
  const samples=[];
  const receipt=await probeHelper({kind:'recovery',seed:21,run:async sample=>{
    assert.ok(Object.isFrozen(sample));
    samples.push(sample);
    return planRecovery(sample);
  }});
  assert.deepEqual(receipt,{kind:'recovery',checked:12,seed:21});
  assert.equal(samples.length,12);
  for(const sample of samples)
    assert.equal(planRecovery(sample),planRecovery({...sample,businessFailed:!sample.businessFailed}));
  for(const [scenario,run] of [
    ['business-failed',s=>s.businessFailed?'preserve':planRecovery(s)],
    ['independent-owner',s=>s.ownership==='verified'?'verify':planRecovery(s)],
    ['unknown-owner',s=>s.ownership==='unknown'?'undo-once':planRecovery(s)],
    ['unknown-result',s=>planRecovery({...s,state:'changed'})],
    ['not-exact',s=>planRecovery({...s,exactUndo:true})],
    ['revoked',s=>planRecovery({...s,authorized:true})],
    ['undo-attempted',s=>planRecovery({...s,undoAttempted:false})]
  ])await assert.rejects(probeHelper({kind:'recovery',run,seed:42}),
    {message:'PROBE_FAILED · recovery / '+scenario+' · seed=42'});
});

test('recovery advice never infers ownership from totals or retries an uncertain undo',()=>{
  const input={authorized:true,ownership:'receipt',state:'changed',exactUndo:true,
    undoAttempted:false,businessFailed:true};
  for(const key of ['authorized','ownership','state','exactUndo','undoAttempted']){
    for(const bad of [undefined,null,1,'true',{},[]])
      assert.notEqual(planRecovery({...input,[key]:bad}),'undo-once');
  }
  assert.equal(planRecovery({...input,ownership:'unknown',before:2,after:3}),'verify');
  assert.equal(planRecovery({...input,state:'conflict',undoAttempted:true}),'preserve');
  assert.equal(planRecovery({...input,state:'unknown',undoAttempted:true}),'verify');
  assert.equal(planRecovery({...input,state:'restored',ownership:'unknown'}),'restored');
});

test('probe rejects invalid inputs before executing and does not echo callback data, even from a getter',async()=>{
  let calls=0;
  const run=()=>{calls++;};
  for(const seed of [null,NaN,0x100000000,-1,Infinity,1.2,'synthetic-secret-value'])
    await assert.rejects(probeHelper({kind:'membership',seed,run}),/^Error: PROBE_INVALID · 需要纯函数/);
  await assert.rejects(probeHelper({kind:'synthetic-secret-value',run}),{message:'PROBE_INVALID · 未知的验证类别'});
  assert.equal(calls,0);
  for(const run of [
    ()=>{throw Error('synthetic-secret-value');},
    async()=>{throw Error('synthetic-secret-value');},
    ()=>({get status(){throw Error('synthetic-secret-value');}}),
    ()=>({status:'selected',id:'synthetic-secret-value'}),
    ()=>true,()=>undefined
  ])await assert.rejects(probeHelper({kind:'candidate',seed:10,run}),error=>{
    assert.equal(error.message,'PROBE_FAILED · candidate / eligible · seed=10');
    assert.equal(error.cause,undefined);
    assert.doesNotMatch(error.stack,/synthetic-secret-value/);
    return true;
  });
});
