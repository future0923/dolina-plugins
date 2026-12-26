import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {linkSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {deliveryKey,reviewDelivery}=await import(pathToFileURL(join(plugin,'dist/unattended.mjs')));
const profiles=['mixed','empty','populated','mixed','populated'];

// Use actual receipt files and SQL rows. The service assessment and the
// host's receipt are independent inputs, neither of which can repair the other.
function fixture(t,batch=false) {
  const root=mkdtempSync(join(tmpdir(),'tl-delivery-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const owner=randomUUID(),turn=randomUUID(),batchId=randomUUID();
  const key=deliveryKey(owner,turn);
  assert.equal(key,createHash('sha256').update(JSON.stringify(['testlab.mobile',owner,turn])).digest('hex'));
  const dir=join(root,'turn-receipts');
  mkdirSync(dir);
  const path=join(dir,key+'.json');
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY,state TEXT,params TEXT); CREATE TABLE run_origins(run TEXT PRIMARY KEY,conversation TEXT)');
  const rounds=(batch?profiles:['mixed']).map((profile,i)=>({
    round:i+1,runId:randomUUID(),profile,state:'passed',required:12,verified:12,
    recovered:true,restarts:0,retries:0,mutations:8,durationMs:1000,assisted:false
  }));
  const params=i=>({receiptKey:key,unattended:true,...(batch&&{stability:{id:batchId,round:i+1}})});
  for(const [i,row] of rounds.entries()){
    db.prepare('INSERT INTO runs VALUES(?,?,?)').run(row.runId,row.state,JSON.stringify(params(i)));
    db.prepare('INSERT INTO run_origins VALUES(?,?)').run(row.runId,owner);
  }
  const record={key,clean:true,answer:true,sameRoute:true,intervened:false,
    results:rounds.map(r=>({id:r.runId,reported:true,referenced:true}))};
  const save=(value=record)=>writeFileSync(path,JSON.stringify(value));
  function read({index=rounds.length-1,trip={},fullRegression=true,batchFields={},request=params(index)}={}){
    const acceptance={fullRegression,
      roundTrip:{eligible:true,recovered:true,reasons:[],hostReview:'required',
        ...(batch&&{round:index+1,profile:profiles[index]}),...trip},
      ...(batch&&{stability:{status:'complete',completed:5,target:5,rounds:structuredClone(rounds),
        hostReview:'required',...batchFields}})};
    reviewDelivery(db,request,rounds[index].runId,acceptance,root);
    return acceptance;
  }
  return {db,owner,turn,record,save,read,path,rounds,params};
}

test('single and five-run delivery require the scoped host receipt; no host content is echoed',t=>{
  for(const batch of [false,true]){
    const f=fixture(t,batch);
    assert.equal(f.read().roundTrip.hostReview,'required');
    f.save();
    for(const index of f.rounds.keys()){
      const a=f.read({index});
      assert.equal(a.roundTrip.hostReview,'verified');
      if(batch)assert.equal(a.stability.hostReview,'verified');
      assert.deepEqual(a.delivery,{status:'verified',scope:'conversation',eligible:true,reasons:[]});
      for(const s of [f.record.key,f.owner,f.turn])assert.ok(!JSON.stringify(a).includes(s));
    }
  }
});

test('missing, unreadable, ambiguous and oversized receipts never establish delivery',t=>{
  const f=fixture(t);
  const requireProof=()=>{
    const a=f.read();
    assert.equal(a.roundTrip.hostReview,'required');
    assert.equal(a.delivery,undefined);
    assert.equal(a.roundTrip.recovered,true);
  };
  requireProof();
  writeFileSync(f.path,'{');
  requireProof();
  const [result]=f.record.results;
  for(const results of [[],null,[null],[{...result,id:randomUUID()}],[result,result],
    [result,...Array.from({length:32},()=>({...result,id:randomUUID()}))]]){
    f.save({...f.record,results});
    requireProof();
  }
  f.save({...f.record,padding:'x'.repeat(16384)});
  requireProof();
  f.save();
  linkSync(f.path,f.path+'.extra');
  requireProof();
});

test('a different owner or turn cannot inherit a run, including a copied receipt',t=>{
  const f=fixture(t);
  for(const key of [deliveryKey(randomUUID(),f.turn),deliveryKey(f.owner,randomUUID())]){
    assert.notEqual(key,f.record.key);
    f.save({...f.record,key});
    assert.equal(f.read().delivery,undefined);
    f.save();
    for(const receiptKey of [key,undefined,'../'+key]){
      assert.equal(f.read({request:{receiptKey}}).roundTrip.hostReview,'required');
    }
  }
});

for(const [field,value,reason] of [
  ['clean',false,'unfinished'],['answer',false,'answer'],['intervened',true,'intervention'],['sameRoute',false,'route']
])test('host review rejects negative or absent evidence for '+field,t=>{
  const f=fixture(t,true);
  for(const bad of [value,undefined,String(!value)]){
    f.save({...f.record,[field]:bad});
    const a=f.read();
    assert.equal(a.delivery.eligible,false);
    assert.deepEqual(a.delivery.reasons,[reason]);
    assert.equal(a.roundTrip.hostReview,'incomplete');
    assert.equal(a.stability.hostReview,'incomplete');
    assert.equal(a.roundTrip.recovered,true);
  }
});

test('presence in the final answer and receipt of the report are both required for each run',t=>{
  const f=fixture(t,true);
  for(const flag of ['referenced','reported']){
    for(const [index,row] of f.record.results.entries()){
      row[flag]=false;
      f.save();
      const affected=f.read({index});
      assert.equal(affected.delivery.eligible,false);
      assert.ok(affected.delivery.reasons.includes('reference'));
      const peer=f.read({index:(index+1)%5});
      assert.equal(peer.stability.hostReview,'incomplete');
      assert.equal(peer.delivery.eligible,false);
      assert.ok(peer.delivery.reasons.includes('batch'));
      row[flag]=true;
    }
  }
  f.record.results.splice(1,1);
  f.save();
  assert.equal(f.read().delivery.eligible,false);
});

test('an earlier run from another turn cannot complete this batch even with every ID cited',t=>{
  const f=fixture(t,true);
  f.save();
  const p={...f.params(2),receiptKey:deliveryKey(f.owner,randomUUID())};
  f.db.prepare('UPDATE runs SET params=? WHERE id=?').run(JSON.stringify(p),f.rounds[2].runId);
  assert.equal(f.read().delivery.eligible,false);
  f.db.prepare('DELETE FROM runs WHERE id=?').run(f.rounds[2].runId);
  assert.notEqual(f.read().delivery?.eligible,true);
});

test('delivery of a failure cannot upgrade the original business or restoration verdict',t=>{
  const f=fixture(t);
  f.save();
  for(const trip of [{eligible:false,recovered:true,reasons:['membership']},
    {eligible:false,recovered:false,reasons:['recovery']}]){
    const a=f.read({trip,fullRegression:false});
    assert.equal(a.delivery.eligible,false);
    assert.equal(a.fullRegression,false);
    assert.deepEqual(a.roundTrip,{...trip,hostReview:a.roundTrip.hostReview});
    assert.equal(f.read({trip}).delivery.eligible,false);
  }
  assert.equal(f.read({fullRegression:false}).delivery.eligible,false);
});

test('incomplete or stopped batches never count as autonomous completion',t=>{
  const f=fixture(t,true);
  f.save();
  for(const status of ['pending','stopped']){
    const a=f.read({batchFields:{status,completed:2,rounds:f.rounds.slice(0,2)}});
    assert.equal(a.stability.hostReview,'incomplete');
    assert.equal(a.delivery.eligible,false);
  }
});

test('a complete status cannot replace five distinct ordered passing and recovered reports',t=>{
  const f=fixture(t,true);
  f.save();
  for(const change of [
    b=>b.completed=4,
    b=>b.target=4,
    b=>b.rounds.pop(),
    b=>b.rounds[1].runId=b.rounds[0].runId,
    b=>b.rounds.reverse(),
    b=>b.rounds[2].state='failed',
    b=>b.rounds[2].recovered=false,
    b=>b.rounds[2].verified--,
    b=>b.rounds[2].verified=b.rounds[2].required=0
  ]){
    const b={rounds:structuredClone(f.rounds)};
    change(b);
    const a=f.read({batchFields:b});
    assert.equal(a.delivery.eligible,false,change.toString());
    assert.equal(a.stability.hostReview,'incomplete');
  }
  // Even a sixth, fully referenced ID of the same turn cannot stand in for
  // the run whose report is being reviewed.
  const substitute=randomUUID();
  f.db.prepare('INSERT INTO runs VALUES(?,?,?)').run(substitute,'passed',JSON.stringify(f.params(4)));
  f.record.results.push({id:substitute,reported:true,referenced:true});
  f.save();
  const rounds=structuredClone(f.rounds);
  rounds[4].runId=substitute;
  assert.equal(f.read({batchFields:{rounds}}).delivery.eligible,false);
});
