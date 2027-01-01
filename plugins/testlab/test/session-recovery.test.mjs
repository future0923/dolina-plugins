// Use the actual Playwright worker, reporter and Test Lab event store.
// Identity is synthetic and never leaves this temporary suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cpSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {Runs}=await import(pathToFileURL(join(plugin,'dist/runs.mjs')));

async function run(t,body,purpose='regression'){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'tl-session-'));
  let service;
  t.after(async()=>{
    try{
      for(const runId of service?.active.keys()??[]){
        service.cancel(runId);
        await service.status({runId,waitFor:'completion',waitMs:10000});
      }
      service?.db.close();
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
  const suite=join(dir,'suite');
  cpSync(join(plugin,'templates/project/kit'),join(suite,'kit'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(suite,'node_modules'),'junction');
  writeFileSync(join(suite,'playwright.config.ts'),"export default {projects:[{name:'api'}],timeout:10000}");
  writeFileSync(join(suite,'session.spec.ts'),`
    import {test} from './kit/index';
    test('session',async({lab})=>{
      let loggedIn=false,logins=0;
      const account={
        label:'session',
        read:async()=>loggedIn?'ready':'missing',
        recover:async()=>{logins++;loggedIn=true;}
      };
      ${body}
    });
  `);
  service=new Runs(suite,join(dir,'data'));
  const {runId}=service.start({requestId:randomUUID(),projects:['api'],environment:'fixture',purpose,
    requiredChecks:['independent']},undefined,'owner');
  await service.status({runId,waitFor:'completion',waitMs:20000});
  return service.report(runId);
}

test('guest checks leave the session alone and setup restores it only when needed',async t=>{
  const report=await run(t,`
    await lab.ensure({label:'guest',read:async()=>loggedIn?'unknown':'ready'});
    await lab.check({label:'guest',actual:[loggedIn,logins],expected:[false,0]});
    await lab.ensure(account);
    await lab.ensure(account);
    await lab.check({label:'independent',actual:[loggedIn,logins],expected:[true,1]});
  `);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.acceptance.fullRegression,true);
  assert.deepEqual(report.cases[0].attempts[0].observations.map(o=>o.value),
    ['ready','missing','dispatch','ready','ready']);
});

for(const purpose of ['debug','regression'])test('an unexpected loss still fails after recovery and independent checks · '+purpose,async t=>{
  const report=await run(t,`
    loggedIn=true;
    await lab.ensure(account);
    loggedIn=false;
    try{
      await lab.check({label:'must stay signed in',actual:loggedIn,expected:true});
    }catch{
      await lab.ensure(account);
    }
    await lab.check({label:'independent',actual:[loggedIn,logins],expected:[true,1]});
  `,purpose);
  const attempt=report.cases[0].attempts[0];
  assert.deepEqual(attempt.observations.map(o=>o.value),['ready','missing','dispatch','ready']);
  assert.deepEqual(attempt.checks.map(c=>[c.label,c.expected,c.actual]),[
    ['must stay signed in',true,false],['independent',[true,1],[true,1]]
  ]);
  assert.equal(report.run.state,'failed');
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(attempt.status,'failed');
  assert.match(attempt.error,/must stay signed in/);
  assert.equal(report.acceptance.fullRegression,false);
});

test('a caught check group keeps the first failure, skips dependents and completes independent checks',async t=>{
  const report=await run(t,`
    let dependentReads=0;
    loggedIn=true;
    await lab.ensure(account);
    loggedIn=false;
    try{
      await lab.checkGroup([
        {label:'must stay signed in',dependsOn:[],expected:true,read:async()=>loggedIn},
        {label:'private',dependsOn:['must stay signed in'],expected:true,read:async()=>{dependentReads++;return true}},
        {label:'other mismatch',dependsOn:[],expected:1,read:async()=>2},
        {label:'independent',dependsOn:[],expected:0,read:async()=>dependentReads},
      ]);
    }catch{
      await lab.ensure(account);
    }
  `);
  const attempt=report.cases[0].attempts[0];
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(attempt.status,'failed');
  assert.match(attempt.error,/must stay signed in/);
  assert.deepEqual(report.verification[0].checkResults.map(c=>c.value),['failed','blocked','failed','passed']);
  assert.deepEqual(attempt.observations.filter(o=>o.kind==='prerequisite').map(o=>o.value),
    ['ready','missing','dispatch','ready']);
});

test('an actual recovery error remains visible alongside the failed session check',async t=>{
  const report=await run(t,`
    loggedIn=true;
    await lab.ensure(account);
    loggedIn=false;
    try{
      await lab.check({label:'must stay signed in',actual:loggedIn,expected:true});
    }catch{
      await lab.ensure({...account,recover:async()=>{throw Object.assign(Error('private recovery details'),{code:'ETIMEDOUT'})}});
    }
  `);
  const attempt=report.cases[0].attempts[0];
  assert.equal(report.run.outcome,'assertion_failed');
  assert.equal(attempt.status,'failed');
  assert.match(attempt.error,/session.*timeout/);
  assert.deepEqual(attempt.checks.map(c=>c.label),['must stay signed in']);
  assert.equal(attempt.observations.at(-1).reason,'timeout');
  assert.doesNotMatch(JSON.stringify(report),/private recovery details/);
});

const stalled=Array(4).fill('stalled');
for(const [name,states,dispatchAfter,reason,receipt] of [
  ['pending does not count as stalled',['pending','pending','pending','pending','ready']],
  ['loading breaks the consecutive window',['stalled','stalled','pending','stalled','stalled','ready']],
  ['confirmed stall re-enters once',[...stalled,'ready'],4],
  ['persistent stall blocks after one re-entry',[...stalled,'stalled'],4,'not-restored'],
  ['unknown state never authorizes re-entry',['stalled','stalled','stalled','unknown'],undefined,'unknown'],
  ['lost receipt only reads back',[...stalled,'pending','ready'],4,undefined,'unconfirmed']
])test('packaged read-only prerequisite · '+name,async t=>{
  const {readFile}=await import('node:fs/promises');
  const guide=await readFile(join(plugin,'skills/testlab/references/authoring.md'),'utf8');
  const example=guide.match(/```ts\n(const readPrerequisite = async [\s\S]*?)\n```/);
  assert.ok(example,'missing readPrerequisite example');
  const report=await run(t,`
    const states=${JSON.stringify(states)},dispatches:number[]=[];
    let reads=0,ready=false;
    const readState=async(signal:AbortSignal)=>{
      signal.throwIfAborted();
      return states[reads++]??'unknown';
    };
    const reenterOnce=async(signal:AbortSignal)=>{
      signal.throwIfAborted();
      dispatches.push(reads);
      return ${JSON.stringify(receipt)};
    };
    ${example[1]}
    try{await readPrerequisite();ready=true;}catch{}
    await lab.check({label:'independent',actual:[ready,dispatches,reads],expected:[
      ${!reason},${JSON.stringify(dispatchAfter?[dispatchAfter]:[])},${states.length}
    ]});
  `);
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  const facts=attempt.observations.filter(o=>o.kind==='prerequisite');
  assert.equal(new Set(facts.map(o=>o.id)).size,1);
  assert.equal(facts.filter(o=>o.value==='dispatch').length,dispatchAfter?1:0);
  assert.equal(facts.filter(o=>o.value==='unconfirmed').length,receipt?1:0);
  assert.equal(facts.at(-1).phase,dispatchAfter?'verify':'read');
  assert.equal(facts.at(-1).value,reason?'blocked':'ready');
  assert.equal(facts.at(-1).reason,reason);
  assert.equal(report.run.outcome,reason?'blocked':'passed');
  assert.equal(report.acceptance.fullRegression,!reason);
});
