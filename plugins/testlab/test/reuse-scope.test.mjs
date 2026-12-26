import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN??'packages/plugin');
const load=name=>import(pathToFileURL(join(plugin,'dist',name+'.mjs')));
const {Runs}=await load('runs');
const {lookup}=await load('code-index');

function fixture(t){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'testlab-helper-scope-'));
  const tests=join(root,'suite'),data=join(root,'data'),helper='helpers/stock.ts#stock';
  mkdirSync(join(tests,'helpers'),{recursive:true});
  cpSync(join(plugin,'templates/project/kit'),join(tests,'kit'),{recursive:true});
  writeFileSync(join(tests,'playwright.config.ts'),"export default {projects:[{name:'api'}]}");
  writeFileSync(join(tests,'helpers/stock.ts'),"import {amount} from './amount'; export async function stock(){return amount}");
  writeFileSync(join(tests,'helpers/amount.ts'),"import {quantity} from './quantity'; export const amount=quantity");
  const quantity=n=>writeFileSync(join(tests,'helpers/quantity.ts'),'export const quantity='+n);
  quantity(5);
  writeFileSync(join(tests,'inventory.spec.ts'),`
    import {test} from './kit/index';
    import {stock} from './helpers/stock';
    test('independent',async({lab})=>{
      await lab.checkGroup([
        {label:'stock',expected:5,dependsOn:[],read:stock},
        {label:'unrelated',expected:true,dependsOn:[],read:async()=>false}
      ])
    });
    test('another',async({lab})=>lab.check({label:'other',actual:await stock(),expected:9}));
    test('complete',async({lab})=>lab.check({label:'stock',actual:await stock(),expected:5}));
  `);
  symlinkSync(realpathSync('node_modules'),join(tests,'node_modules'),'junction');
  let service=new Runs(tests,data);
  t.after(()=>{
    service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const run=async(grep,environment='local')=>{
    const {runId}=service.start({requestId:randomUUID(),projects:['api'],environment,purpose:'debug',select:{grep}},undefined,'owner');
    await service.status({runId,waitFor:'completion',waitMs:20000});
    const report=service.report(runId);
    assert.equal(report.run.state,grep==='complete'?'passed':'failed',JSON.stringify(report.errors));
    service.db.close();
    service=new Runs(tests,data);
    return report.cases[0].caseId;
  };
  function evidence(options={},path=tests){
    return lookup({tests:path,db:service.db},{helper,environment:'local',...options}).matches[0].evidence;
  }
  return {run,evidence,tests,quantity,root};
}

test('case lookup cannot restore partial evidence hidden by another caller in the same run',async t=>{
  const {run,evidence}=fixture(t);
  const id=await run('independent|another');
  assert.equal(evidence()[0].local,undefined);
  assert.equal(evidence({caseId:id})[0].local,undefined);
});

test('case lookup respects later counterexamples in the same scope across restarts',async t=>{
  const {run,evidence}=fixture(t);
  const id=await run('independent');
  assert.equal(evidence({caseId:id})[0].local.kind,'groupCheck');
  await run('another','separate');
  assert.equal(evidence({caseId:id})[0].local.kind,'groupCheck');
  await run('another');
  assert.equal(evidence()[0].local,undefined);
  assert.equal(evidence({caseId:id})[0].local,undefined);
});

test('identical source in a different suite root cannot inherit execution proof',async t=>{
  const {run,evidence,tests,root}=fixture(t);
  await run('independent');
  const copy=join(root,'copy');
  cpSync(tests,copy,{recursive:true,filter:path=>path!==join(tests,'node_modules')});
  assert.equal(evidence()[0].local.kind,'groupCheck');
  assert.equal(evidence({},copy).length,0);
});

test('indirect lazy dependencies invalidate a successful helper without changing the helper source',async t=>{
  const {run,evidence,tests,quantity}=fixture(t);
  writeFileSync(join(tests,'helpers/stock.ts'),"import {amount} from './amount'; export async function stock(){return amount()}");
  writeFileSync(join(tests,'helpers/amount.ts'),"export const amount=()=>require('./quantity').quantity");
  await run('complete');
  assert.equal(evidence()[0].state,'debug_passed');
  quantity(7);
  assert.equal(evidence()[0].state,'changed');
});

test('an explicit caller cannot reuse a previous green proof after a failed caller, but fresh proof supersedes it',async t=>{
  const {run,evidence,quantity}=fixture(t);
  const id=await run('complete');
  const before=evidence({caseId:id})[0];
  assert.equal(before.state,'debug_passed');
  quantity(7);
  assert.equal(evidence({caseId:id})[0].state,'changed');
  quantity(5);
  await run('another');
  const stale=evidence({caseId:id})[0];
  assert.equal(stale.runId,before.runId);
  assert.equal(stale.caseId,id);
  assert.equal(stale.state,'recheck');
  await run('complete');
  assert.equal(evidence({caseId:id})[0].state,'debug_passed');
});

test('changing the shared kit invalidates helper proof even with identical test and helper bytes',async t=>{
  const {run,evidence,tests}=fixture(t);
  await run('complete');
  assert.equal(evidence()[0].state,'debug_passed');
  writeFileSync(join(tests,'unrelated.spec.ts'),'// unrelated case');
  assert.equal(evidence()[0].state,'debug_passed');
  writeFileSync(join(tests,'kit/device.mjs'),'export const newBehavior=true;');
  assert.equal(evidence()[0].state,'changed');
});

test('draft review checks the selected round-trip labels without executing callbacks, disclosing values or mixing other tests',async t=>{
  const {usesTestDataInSpec}=await load('code-index');
  const tests=mkdtempSync(join(realpathSync(tmpdir()),'testlab-roundtrip-review-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  const file='selected.spec.ts',requiredChecks=['private add','private detail','private remove'];
  writeFileSync(join(tests,'testlab.flows.json'),JSON.stringify([
    {id:'case',title:'case',projects:['android'],grep:'@case$',requiredChecks}
  ]));
  function inspect(body,plan='{...base,groups}'){
    const content=`throw Error('index must never execute this suite')
const labels = ${JSON.stringify(requiredChecks)} as const
const selected={...callbacks,checks:labels}
const groups = [selected] as const
const plan = ${plan} satisfies Plan
async function run(lab){await lab.roundTrip(plan)}
test('Read @read',async({lab})=>{})
test('Write @case',async({lab})=>{${body}})`;
    writeFileSync(join(tests,file),content);
    const {review}=lookup({tests});
    assert.equal(review.truncated,false);
    assert.doesNotMatch(JSON.stringify(review),/private/);
    assert.equal(usesTestDataInSpec({content,path:file},'@read'),false);
    assert.equal(usesTestDataInSpec({content,path:file},'@case'),true);
    return review.items;
  }
  assert.deepEqual(inspect('await run(lab)'),[]);
  assert.deepEqual(inspect('if(skip)return; await run(lab)'),[
    {kind:'branch-check',file,line:8,flow:1,conditional:3}
  ]);
  assert.deepEqual(inspect('if(empty)return run(lab); await run(lab)'),[]);
  for(const plan of ['{groups,...overrides}','{groups:[{checks:untrusted()}]}',
    '{groups:[{get checks(){throw Error("no")}}]}','{groups:[{checks:["private add"]}]}']){
    assert.deepEqual(inspect('await lab.roundTrip(plan)',plan),[
      {kind:'check-contract',file,line:8,flow:1,unconfirmed:3}
    ]);
  }
  const duplicate=inspect('await lab.roundTrip(plan)',`{groups:[{checks:['private add','private detail','private add']}]}`);
  assert.deepEqual(duplicate,[
    {kind:'check-contract',file,line:8,flow:1,unconfirmed:1},
    {kind:'duplicate-check',file,line:5}
  ]);
});

test('draft flags size comparisons, duplicates, literal self-checks and enabled restart recovery without reading values',t=>{
  const tests=mkdtempSync(join(realpathSync(tmpdir()),'testlab-weak-check-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  writeFileSync(join(tests,'audit.spec.ts'),`test('Sample',async({lab})=>{
    await lab.check({label:'private add',actual:after.length,expected:before.length+1})
    await lab.check({label:'private remove',actual:after.length===before.length,expected:true})
    await lab.check({label:'private add',actual:result,expected:goal})
    await lab.check({label:'constant',actual:true,expected:true})
    await device.returnTo(page,{restart:true})
    await device.returnTo(page,{restart:false})
    await lab.check({label:'explicit empty state',actual:after.length,expected:0})
  })`);
  const {review}=lookup({tests});
  assert.deepEqual(review.items.map(({line,kind})=>[line,kind]),[
    [2,'count-only'],[3,'count-only'],[4,'duplicate-check'],[5,'self-check'],[6,'app-restart']
  ]);
  assert.doesNotMatch(JSON.stringify(review),/private/);
});

test('round-trip plans retain actual public helper callers through groups and spread adapters, without granting proof',t=>{
  const tests=mkdtempSync(join(realpathSync(tmpdir()),'testlab-roundtrip-callers-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  mkdirSync(join(tests,'helpers'));
  writeFileSync(join(tests,'helpers/list.ts'),`throw Error('must not run')
    export async function readAll(){}
    export async function dispatch(){}
    export const adapter={read:readAll,act:dispatch}
  `);
  writeFileSync(join(tests,'scope.spec.ts'),`import {adapter} from './helpers/list'
    const group={...adapter,id:'g',checks:['one','two','three']}
    const groups=[group] as const
    const plan={groups,requireEmpty:true}
    test('Selected',async({lab})=>lab.roundTrip(plan))
    test('Unused',async({lab})=>lab.step('other',another))
  `);
  for(const helper of ['readAll','dispatch']){
    const {matches,review}=lookup({tests},{helper:'helpers/list.ts#'+helper});
    assert.deepEqual(matches[0].affected,[{file:'scope.spec.ts',line:5,debug:false}]);
    assert.equal(matches[0].unverified,true);
    assert.deepEqual(review.items,[{file:'scope.spec.ts',line:5,kind:'empty-list'}]);
  }
});

test('draft flags blanket viewport rejection without copying screen data',t=>{
  const tests=mkdtempSync(join(realpathSync(tmpdir()),'testlab-viewport-'));
  t.after(()=>rmSync(tests,{recursive:true,force:true}));
  writeFileSync(join(tests,'audit.spec.ts'),`const ready=t=>!t.visibility?.partial
  function cards(t){if(t.visibility.partial)return [];return ['private']}
  const other=t=>!t.data?.partial
  const diagnostic=t=>({partial:!!t.visibility?.partial})
  const guarded=t=>!t.truncated && canInspectViewport(t)`);
  const {review}=lookup({tests});
  assert.deepEqual(review.items.map(({line,kind})=>[line,kind]),[[1,'viewport-filter'],[2,'viewport-filter']]);
  assert.doesNotMatch(JSON.stringify(review),/private/);
});
