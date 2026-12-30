import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync,mkdirSync,cpSync,existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=process.env.TESTLAB_STAGED_PLUGIN||realpathSync('packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {Runs}=await load('runs');
const {lookup}=await load('code-index');
const hash=value=>createHash('sha256').update(value).digest('hex');
const helper='helpers/amount.ts#amount';

function fixture(t,late=false){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tl-input-')));
  const tests=join(root,'suite'),file=join(tests,'helpers','price.ts');
  mkdirSync(join(tests,'helpers'),{recursive:true});
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  cpSync(join(plugin,'templates/project/kit'),join(tests,'kit'),{recursive:true});
  writeFileSync(join(tests,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  writeFileSync(file,'export const price=11;');
  writeFileSync(join(tests,'helpers','amount.ts'),"import {price} from './price'; export function amount(){return price*2;}");
  const spec=join(tests,'checkout.spec.ts');
  writeFileSync(spec,[
    "import {test} from './kit/index';",
    "import {existsSync,writeFileSync} from 'node:fs';",
    late?'':"import {amount} from './helpers/amount';",
    "test('checkout',async({lab})=>{",
    "  writeFileSync('../ready','ready');",
    "  while(existsSync('../hold'))await new Promise(resolve=>setTimeout(resolve,20));",
    late?"  const {amount}=require('./helpers/amount');writeFileSync('../evaluated','ready');while(existsSync('../finish'))await new Promise(resolve=>setTimeout(resolve,20));":'',
    "  await lab.check({label:'total',expected:"+ (late?24:22)+",actual:amount()});",
    "});"
  ].join('\n'));
  const service=new Runs(tests,join(root,'store'));
  const start=()=>service.start({requestId:randomUUID(),projects:['api'],environment:'fixture',purpose:'regression',
    requiredChecks:['total']},undefined,'owner');
  const wait=async({runId})=>{
    await service.status({runId,waitFor:'completion',waitMs:25000});
    return service.report(runId);
  };
  const release=()=>rmSync(join(root,'hold'),{force:true});
  t.after(async()=>{
    release();
    rmSync(join(root,'finish'),{force:true});
    for(const runId of [...service.waiting.keys(),...service.active.keys()]){
      service.cancel(runId);
      await wait({runId});
    }
    service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const change=async()=>{
    writeFileSync(join(root,'hold'),'1');
    if(late)writeFileSync(join(root,'finish'),'1');
    const run=start();
    const until=Date.now()+15000;
    while(!existsSync(join(root,'ready'))&&Date.now()<until&&service.active.has(run.runId))await delay(20);
    assert.ok(existsSync(join(root,'ready')),JSON.stringify(service.report(run.runId).errors));
    writeFileSync(file,'export const price=12;');
    release();
    if(late){
      while(!existsSync(join(root,'evaluated'))&&Date.now()<until&&service.active.has(run.runId))await delay(20);
      assert.ok(existsSync(join(root,'evaluated')));
      writeFileSync(file,'export const price=11;');
      rmSync(join(root,'finish'),{force:true});
    }
    return wait(run);
  };
  return {service,tests,spec,change,start,wait};
}

test('attempt code pins the dependency evaluated before a concurrent edit across cold reads',async t=>{
  const {change,service,tests,spec,start,wait}=fixture(t);
  const old=await change();
  const attempt=old.cases[0].attempts[0];
  assert.equal(attempt.checks[0].actual,22);
  assert.equal(attempt.code?.state,'matched',JSON.stringify(attempt.code??null));
  assert.equal(attempt.code.spec,hash(readFileSync(spec)));
  assert.equal(attempt.code.kit,hash(readFileSync(join(tests,'kit','index.ts'))));
  assert.equal(attempt.code.modules[hash('helpers/price.ts')],hash('export const price=11;'));
  assert.equal(old.acceptance.fullRegression,true);
  assert.deepEqual(old.run.codeSummary,{matched:1,unknown:0,changed:0});
  assert.equal(lookup(service,{helper}).matches[0].evidence[0].state,'changed');
  const next=await wait(start());
  assert.equal(next.cases[0].attempts[0].checks[0].actual,24);
  assert.equal(next.cases[0].attempts[0].code.modules[hash('helpers/price.ts')],hash('export const price=12;'));
  assert.equal(next.run.state,'failed');
  assert.notEqual(old.run.inputDigest,next.run.inputDigest);
  assert.deepEqual(service.report(old.run.runId).cases[0].attempts[0].code,attempt.code);
});

test('attempt code catches late module changes even when the business assertion passes',async t=>{
  const {change,service}=fixture(t,true);
  const report=await change();
  const attempt=report.cases[0].attempts[0];
  assert.equal(attempt.status,'passed',attempt.error);
  assert.equal(attempt.code?.state,'changed',JSON.stringify(attempt.code??null));
  assert.equal(attempt.code.modules[hash('helpers/price.ts')],hash('export const price=12;'));
  assert.equal(report.acceptance.fullRegression,false);
  assert.equal(report.run.codeSummary.changed,1);
  assert.deepEqual(report.acceptance.changedCode,[report.cases[0].caseId]);
  assert.match(report.errors.join(' '),/CODE_CHANGED/);
  assert.notEqual(lookup(service,{helper}).matches[0].evidence[0].state,'passed');
});

test('attempt code leaves legacy kits explicitly unknown without breaking their checks',async t=>{
  const {tests,wait,start}=fixture(t);
  const kit=join(tests,'kit','index.ts');
  const source=readFileSync(kit,'utf8');
  writeFileSync(kit,source.replace(/ +const loaded=globals\.__dolinaTestLabLoaded.*\n +if\(loaded\)info.annotations.push.*\n/,''));
  const report=await wait(start());
  assert.equal(report.run.state,'passed');
  assert.equal(report.cases[0].attempts[0].code.state,'unknown');
  assert.equal(report.run.codeSummary.unknown,1);
  assert.equal(report.cases[0].attempts[0].checks[0].actual,22);
});

function managed(t){
  const f=fixture(t);
  cpSync(join(plugin,'templates/project/package.json'),join(f.tests,'package.json'));
  writeFileSync(f.spec,`
    import {test} from '@dolina/testlab';
    import {readFileSync,writeFileSync,existsSync} from 'node:fs';
    import {createRequire} from 'node:module';
    import {join} from 'node:path';
    import {setTimeout} from 'node:timers/promises';
    test('pinned', async({lab})=>{
      writeFileSync('ready','');
      for(let i=0;i<600&&!existsSync('continue');i++)await setTimeout(25);
      const kit=createRequire(join(process.cwd(),'entry.cjs')).resolve('@dolina/testlab');
      const price=await import('./helpers/price');
      await lab.check({label:'total',expected:[true,11],actual:[
        !readFileSync(kit,'utf8').includes('changed during run'),price.price
      ]});
    });
  `);
  const dir=run=>join(f.service.dir,run.runId,'execution');
  const ready=async run=>{
    const end=Date.now()+15000;
    while(f.service.active.has(run.runId)&&Date.now()<end&&!existsSync(join(dir(run),'ready')))await delay(25);
    assert.ok(existsSync(join(dir(run),'ready')),JSON.stringify(f.service.report(run.runId).errors));
  };
  return {...f,dir,ready};
}

test('managed runs release the source lock and keep kit and late imports on the original bytes',async t=>{
  const {start,wait,service,tests,dir,ready}=managed(t);
  const {editSuite}=await load('resource-lock');
  const run=start();
  assert.equal(run.codePinned,true);
  await ready(run);
  const kit=join(tests,'kit','index.ts');
  const original=readFileSync(kit,'utf8');
  editSuite(service,root=>{
    assert.equal(root,tests);
    writeFileSync(kit,original+'\n// changed during run');
    writeFileSync(join(root,'helpers','price.ts'),'export const price=12;');
  });
  writeFileSync(join(dir(run),'continue'),'');
  const report=await wait(run);
  assert.equal(report.run.state,'passed',JSON.stringify(report.errors));
  assert.equal(report.run.codePinned,true);
  assert.equal(report.cases[0].attempts[0].code.kit,hash(original));
  assert.equal(existsSync(dir(run)),false);
  assert.equal(readFileSync(kit,'utf8'),original+'\n// changed during run');
});

test('cancellation removes just the working copy and unsupported inputs keep the original lock',async t=>{
  const {start,wait,service,tests,dir,ready}=managed(t);
  const {editSuite}=await load('resource-lock');
  const run=start();
  await ready(run);
  service.cancel(run.runId);
  assert.equal((await wait(run)).run.state,'cancelled');
  assert.equal(existsSync(dir(run)),false);
  assert.ok(existsSync(join(tests,'node_modules','@playwright','test')));
  writeFileSync(join(tests,'.local-input'),'local');
  writeFileSync(join(tests,'continue'),'');
  const custom=start();
  assert.equal(custom.codePinned,false);
  assert.throws(()=>editSuite(service,()=>{}),/REUSE_BUSY/);
  assert.equal((await wait(custom)).run.state,'passed');
  assert.equal(existsSync(dir(custom)),false);
});

test('startup reaps interrupted run copies only after their last worker releases the private lease',async t=>{
  const {service,tests,start,wait,dir,ready}=managed(t);
  const {advanceData,pin}=await load('resource-lock');
  const run=start();
  await ready(run);
  service.cancel(run.runId);
  await wait(run);
  // Recreate the files left behind if the owner exits before cleanup.
  const copy=dir(run);
  mkdirSync(copy);
  const ticket=advanceData(join(copy,'.run-lease.sqlite'));
  const lock=pin(ticket);
  const reopen=()=>{
    const peer=new Runs(tests,join(tests,'..','store'));
    peer.db.close();
  };
  try{
    reopen();
    assert.ok(existsSync(copy));
  } finally {lock.close();}
  reopen();
  assert.equal(existsSync(copy),false);
  assert.throws(()=>pin(ticket));
  assert.ok(existsSync(join(tests,'kit','index.ts')));
});

test('returned adapter methods prove actual worker inputs without crediting uncalled methods',async t=>{
  const {tests,start,wait,service}=fixture(t);
  writeFileSync(join(tests,'helpers','amount.ts'),[
    "import {price} from './price';",
    "function adapter(){return {read(){return price},unused(){throw Error()}}}",
    "const factory=()=>({read(){return price}});",
    "export function amount(){return adapter().read()+factory().read()}"
  ].join('\n'));
  const result=await wait(start());
  assert.equal(result.cases[0].attempts[0].code.state,'matched');
  for(const name of ['adapter.read','factory.read','adapter.unused']){
    const evidence=lookup(service,{helper:'helpers/amount.ts#'+name}).matches[0].evidence;
    assert.equal(evidence.some(e=>e.state==='passed'),name!=='adapter.unused');
  }
});

test('inline object arguments keep separate worker evidence for each method and call site',async t=>{
  const {tests,start,wait,service}=fixture(t);
  writeFileSync(join(tests,'helpers','amount.ts'),[
    "import {price} from './price';",
    "function read(adapter){return adapter.pick()}",
    "export function amount(){",
    "  const first=read({pick(){return price},unused(){throw Error()}});",
    "  if(!price)read({pick(){throw Error()}});",
    "  return first+price;",
    "}"
  ].join('\n'));
  const result=await wait(start());
  assert.equal(result.cases[0].attempts[0].code.state,'matched');
  assert.ok(lookup(service,{helper}).matches[0].evidence.some(e=>e.state==='passed'));
  const {rows}=(await load('code-index')).indexSuite(tests);
  const callbacks=rows.filter(row=>row.name.startsWith('read.argument.'));
  assert.equal(callbacks.length,3);
  assert.equal(new Set(callbacks.map(row=>row.id)).size,3);
  const end=service.db.prepare("SELECT body FROM events WHERE json_extract(body,'$.kind')='case.end'").get();
  const hits=new Set(JSON.parse(end.body).helpers.map(([key])=>key));
  for(const row of callbacks)assert.equal(hits.has(row.key),row.line===4&&row.name.endsWith('.pick'));
});

test('an unresolved computed method in an argument still prevents complete worker evidence',async t=>{
  const {tests,start,wait}=fixture(t);
  writeFileSync(join(tests,'helpers','amount.ts'),[
    "import {price} from './price';",
    "function read(adapter){return adapter.pick()}",
    "const key='pick';",
    "export function amount(){return read({[key](){return price*2}})}"
  ].join('\n'));
  const result=await wait(start());
  assert.equal(result.run.state,'passed');
  assert.equal(result.cases[0].attempts[0].code.incomplete,true);
  assert.equal(result.cases[0].attempts[0].code.state,'unknown');
});
