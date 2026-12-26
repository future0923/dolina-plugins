import {test} from 'node:test';
import assert from 'node:assert/strict';
import {selectCandidate,compareMembership} from '../packages/plugin/templates/project/kit/index.ts';

test('selection needs complete data, unique identities and an eligible unsaved row',()=>{
  const choose=(rows,exclude=[],complete=true)=>selectCandidate({rows,exclude,complete,key:r=>r.id,eligible:r=>r.active});
  for(let i=0;i<12;i++){
    const [a,b,c,d]=Array.from({length:4},()=>crypto.randomUUID());
    const rows=Object.freeze([a,b,b,c,d].map((id,j)=>Object.freeze({id,name:'same',active:j!==1})));
    assert.deepEqual(choose(rows,[a]),{status:'selected',id:c,row:rows[3]});
    assert.equal(choose([...rows].reverse(),[a]).id,d);
    assert.equal(choose(rows,[a,c,d]).status,'ambiguous');
    assert.equal(choose(rows,[a,b,c,d]).status,'none');
    assert.equal(choose(rows,[],false).status,'incomplete');
    assert.equal(choose([...rows,{}]).status,'incomplete');
    assert.equal(choose(rows,['']).status,'incomplete');
    assert.equal(choose([{id:a,active:false}]).status,'none');
    assert.equal(choose([]).status,'none');
    assert.equal(choose([{id:a}]).status,'incomplete');
  }
});

test('a full baseline survives reorder and a round trip, but substitutions and extra copies fail',()=>{
  for(let i=0;i<12;i++){
    const [a,b,c,d]=Array.from({length:4},()=>crypto.randomUUID());
    const before=Object.freeze([a,b,b]);
    const inspect=(after,changes={})=>compareMembership({complete:true,before,after:Object.freeze(after),...changes});
    assert.equal(inspect([b,a,b]),'match');
    assert.equal(inspect([b,a,a]),'mismatch');
    assert.equal(inspect([c,b,b]),'mismatch');
    assert.equal(inspect([b,c,a,b],{added:[c]}),'match');
    assert.equal(inspect([b,c,a,c],{added:[c]}),'mismatch');
    assert.equal(inspect([b,b,a,d],{added:[c]}),'mismatch');
    assert.equal(inspect([b,a],{removed:[b]}),'match');
    assert.equal(inspect([c,b,b],{removed:[a],added:[c]}),'match');
    assert.equal(inspect([a,b,b],{removed:[c],added:[c]}),'mismatch');
    assert.equal(inspect([a,b,b],{complete:false}),'incomplete');
  }
});

test('the empty state requires verified complete input and valid identities',()=>{
  const ok={before:[],after:[],complete:true};
  assert.equal(compareMembership(ok),'match');
  assert.equal(compareMembership({...ok,complete:false}),'incomplete');
  assert.equal(compareMembership({...ok,before:['existing']}),'mismatch');
  for(const field of ['before','after','added','removed'])
    for(const invalid of [null,{},['  '],[123],[undefined],Array(1)])
      assert.equal(compareMembership({...ok,[field]:invalid}),'incomplete');
});

test('a mixed baseline never permits replacing a prior member or one extra duplicate, even at the expected size',()=>{
  for(const count of [2,1,0,1]){
    const before=Array.from({length:count},()=>crypto.randomUUID());
    const target=crypto.randomUUID(),wrong=crypto.randomUUID();
    const added=[target,...before].reverse();
    const inspect=(after,change={},complete=true)=>compareMembership({before,after,complete,...change});
    assert.equal(inspect(added,{added:[target]}),'match');
    assert.equal(inspect([wrong,...before],{added:[target]}),'mismatch');
    assert.equal(inspect([...added,target],{added:[target]}),'mismatch');
    assert.equal(inspect(before.toReversed()),'match');
    assert.equal(inspect(before,{},false),'incomplete');
    if(!count)continue;
    const substitution=[target,wrong,...before.slice(1)];
    assert.equal(substitution.length,added.length);
    assert.equal(inspect(substitution,{added:[target]}),'mismatch');
    assert.equal(inspect(substitution.slice(1)),'mismatch');
    assert.equal(inspect(before.slice(1)),'mismatch');
  }
});
