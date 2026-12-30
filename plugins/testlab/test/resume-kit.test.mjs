import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

// Real fixture lifecycle and report attachments, with no browser, phone, model or network.
function run(t,source,env={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'testlab-resume-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
  cpSync(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  symlinkSync(resolve('node_modules'),join(dir,'node_modules'),process.platform==='win32'?'junction':'dir');
  writeFileSync(join(dir,'package.json'),'{"type":"module"}');
  writeFileSync(join(dir,'playwright.config.ts'),'export default {workers:1}');
  writeFileSync(join(dir,'review.spec.ts'),`
    import {test,debugStep} from './kit/index';
    import {appendFileSync,unlinkSync,writeFileSync} from 'node:fs';
    const log=(name:string)=>appendFileSync('events',name+' ');
    const A='a'.repeat(64),B='b'.repeat(64),C='c'.repeat(64);
    ${source}
  `);
  const result=spawnSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=json'],{
    cwd:dir,encoding:'utf8',env:{...process.env,TESTLAB_RUN_ID:'offline',TESTLAB_DEBUG_STEP:'',TESTLAB_ACTION_PERMIT:'',...env},
    timeout:60000
  });
  assert.ok([0,1].includes(result.status),result.stderr+String(result.error));
  const report=JSON.parse(result.stdout);
  assert.deepEqual(report.errors,[]);
  const attempts=Object.fromEntries(report.suites[0].specs.map(spec=>{
    const {attachments,error,status}=spec.tests[0].results[0];
    const facts=attachments.filter(a=>a.contentType==='application/vnd.dolina.testlab+json')
      .map(a=>JSON.parse(Buffer.from(a.body,'base64').toString()));
    assert.doesNotMatch(JSON.stringify(facts),/[abc]{64}|private-object/);
    return [spec.title,{status,error:error?.message,checks:facts.filter(f=>Object.hasOwn(f,'actual')),
      device:facts.filter(f=>f.kind==='device').map(f=>f.label),
      results:facts.filter(f=>f.kind==='groupCheck'&&f.value!=='planned').map(f=>[f.label,f.value,f.blockedBy])}];
  }));
  return {attempts,events:readFileSync(join(dir,'events'),'utf8').trim()};
}

test('only the selected debug entry may reuse a freshly matched prerequisite, never business assertions',t=>{
  const {attempts,events}=run(t,`
    const binding={identity:A,object:B,page:C,data:A,code:B,dependencies:C,lease:A};
    const steps=['entry','middle','last'].map(label=>({label,binding,read:async()=>{log(label);return binding}}));
    test('ordinary',async({lab})=>{
      await lab.checkpoints(steps);
      await lab.check({label:'business',expected:true,actual:true});
    });
    debugStep('resume','partial',async({lab})=>{
      await lab.checkpoints(steps);
      for(const key of Object.keys(binding)){
        log(key);
        let rebuilt=false;
        const tail={...steps[2],read:async()=>{
          log('tail');
          if(rebuilt)return binding;
          if(!changed){changed=true;return {...binding,[key]:binding[key]===C?A:C}}
          return 'missing';
        },recover:async()=>{log('recover');rebuilt=true}};
        let changed=false;
        await lab.checkpoints([...steps.slice(0,2),tail]);
      }
      try{await lab.check({label:'business',expected:true,actual:false})}catch{}
    });
  `,{TESTLAB_DEBUG_STEP:'resume'});
  assert.equal(attempts.ordinary.status,'passed');
  assert.equal(attempts['partial @tl-step-resume'].status,'failed');
  assert.equal(attempts['partial @tl-step-resume'].checks[0].actual,false);
  assert.equal(events,'entry middle last last '+['identity','object','page','data','code','dependencies','lease']
    .map(name=>name+' tail middle tail recover tail').join(' '));
});

const reviews=`
  const review=(label:string,target:string,dependsOn:string[]=[])=>({
    label,target,expected:true,dependsOn,deadlineAt:Date.now()+5000,intervalMs:10,
    read:async()=>{log(label);return {target,actual:true}}
  });
`;

test('barrier reads only affected targets and dependencies, then drains pending work fairly',t=>{
  const {attempts,events}=run(t,reviews+`
    test('scope',async({lab})=>{
      const result=await lab.withReviews(async reviews=>{
        let reads=0;
        const first={...review('dependency',A),done:true};
        await reviews.defer(first);
        first.expected=false;
        await reviews.defer(review('same',B,['dependency']));
        await reviews.defer({...review('late',C),ready:async()=>{log('ready');return ++reads>1}});
        log('independent');
        await reviews.before([B]);
        log('overwrite');
        await reviews.defer(review('after',B));
        return 'value';
      });
      log(result);
    });
  `);
  assert.equal(attempts.scope.status,'passed',attempts.scope.error);
  assert.equal(events,'independent dependency same overwrite ready after ready late value');
  assert.deepEqual(attempts.scope.checks.map(f=>f.label),['dependency','same','after','late']);
});

test('a failed barrier stays failed, independent checks finish and cleanup never masks a failure',t=>{
  const {attempts,events}=run(t,reviews+`
    test('mismatch',async({lab})=>{
      try {
        await lab.withReviews(async reviews=>{
          await reviews.defer({...review('original',A),read:async()=>{log('original');return {target:A,actual:false}}});
          await reviews.defer(review('dependent',B,['original']));
          await reviews.defer(review('independent',C));
          try{await reviews.before([B]);log('unsafe')}catch{}
          await reviews.before([C]);
          log('cleanup');
          throw Error('later failure');
        });
      }catch{}
    });
    test('work error',async({lab})=>{
      await lab.withReviews(async reviews=>{
        await reviews.defer({...review('wrong',A),read:async()=>{log('wrong');return {target:B,actual:true}}});
        throw Error('original work failure');
      });
    });
    test('wrong target',async({lab})=>{
      try{await lab.withReviews(async reviews=>{
        await reviews.defer({...review('wrong',A),read:async()=>{log('different');return {target:B,actual:true}}});
      })}catch{}
    });
  `);
  assert.equal(events,'original independent cleanup wrong different');
  assert.match(attempts.mismatch.error,/original/);
  assert.deepEqual(attempts.mismatch.results,[
    ['original','failed',undefined],['dependent','blocked',['original']],['independent','passed',undefined]
  ]);
  assert.match(attempts['work error'].error,/original work failure/);
  assert.match(attempts['wrong target'].error,/REVIEW_UNVERIFIED/);
  assert.deepEqual(attempts['wrong target'].checks,[]);
});

test('deadlines apply to late receipts and revoked permits prevent further reads or repairs',t=>{
  const {attempts,events}=run(t,reviews+`
    test('late receipt',async({lab})=>{
      try{await lab.withReviews(async reviews=>{
        await reviews.defer({...review('late',A),deadlineAt:Date.now()+200,read:async signal=>{
          log('read');await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
          log('late');return {target:A,actual:true}
        }});
        await reviews.defer({...review('expired',B),deadlineAt:Date.now()-1});
      })}catch{}
    });
    test('revoked',async({lab})=>{
      try{await lab.withReviews(async reviews=>{
        await reviews.defer({...review('stop',A),read:async()=>{log('stop');unlinkSync('permit');return 'pending'}});
        await reviews.defer(review('never',B));
      })}catch{}
      try{await lab.checkpoints([{label:'no action',read:async()=>{log('unsafe');return 'missing'},
        binding:{identity:A,object:B,page:C,data:A,code:B,dependencies:C,lease:A},recover:async()=>log('repair')}])}catch{}
    });
    test.beforeEach(async()=>{writeFileSync('permit','')});
  `,{TESTLAB_ACTION_PERMIT:'permit'});
  assert.equal(events,'read late stop');
  assert.equal(attempts['late receipt'].status,'failed');
  assert.deepEqual(attempts['late receipt'].checks,[]);
  assert.deepEqual(attempts['late receipt'].results.map(f=>f.slice(0,2)),[['expired','error'],['late','error']]);
  assert.match(attempts.revoked.error,/DEVICE_STOPPED/);
});

test('unknown dependencies, missing binding fields and inconclusive observations cannot be swallowed',t=>{
  const {attempts,events}=run(t,reviews+`
    test('invalid',async({lab})=>{
      try{await lab.withReviews(async reviews=>{
        await reviews.defer(review('unregistered',A,['missing']));
      })}catch{log('invalid')}
    });
    test('bad binding',async({lab})=>{
      try{await lab.checkpoints([{label:'entry',binding:{page:A},read:async()=>log('unsafe')}])}
      catch{log('invalid')}
    });
    test('unknown',async({lab})=>{
      try{await lab.checkpoints([{label:'entry',binding:{identity:A,object:B,page:C,data:A,code:B,dependencies:C,lease:A},
        read:async()=>{log('unknown');return 'unknown'},recover:async()=>log('unsafe')}])}catch{}
    });
  `);
  assert.equal(events,'invalid invalid unknown');
  assert.match(attempts.invalid.error,/REVIEW_INVALID/);
  assert.match(attempts['bad binding'].error,/CHECKPOINT_INVALID/);
  assert.match(attempts.unknown.error,/unknown/);
});

test('hidden data guard projects only fixed recovery facts and explicit sensitive work stays hidden',t=>{
  const {attempts}=run(t,`
    test('private',async({lab})=>{
      const sink=globalThis[Symbol.for('testlab.mobile.evidence')];
      await lab.step('guard',async()=>{
        // Guard the step tail without invoking any device or acquiring a grant.
        try{await lab.verifyTestData({})}catch{}
        if(sink.hidden())log('hidden');
        for(const action of ['scroll','tap']){
          await sink.note('private-object',10,false,action);
          await sink.note('private-object',10,true,action);
        }
        await lab.sensitive(()=>sink.note('private-object',10,false,'tap'));
      });
    });
  `);
  assert.equal(attempts.private.status,'passed',attempts.private.error);
  assert.deepEqual(attempts.private.device,['滚动回执丢失 · 两次回读已确认目标','导航回执丢失 · 两次回读已确认目标']);
});
