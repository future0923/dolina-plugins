import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');
const {runHybrid}=await import(pathToFileURL(plugin+'/templates/project/kit/webview-hybrid.mjs'));
const {reportWebViews}=await import(pathToFileURL(plugin+'/dist/webview.mjs'));
const web={origin:'https://example.test',path:'/page',locator:{strategy:'id',value:'submit'}};
const counts={requests:4,documentFailures:0,resourceFailures:2,httpFailures:1,transportFailures:1};
const inspect={web,samePage:()=>true,timeoutMs:2500};
function run(request,options={}){
  let enabled,reads=0,probes=0;
  const io={
    platform:options.platform||'android',serial:'fixture',app:'fixture.app',allowNetwork:()=>!options.private,
    snapshot:async()=>({}),valid:()=>true,region:()=>({revision:'stable'}),
    connect:async(config,use)=>{
      enabled=config.includeNetwork===true;
      return use({
        recheck:async()=>true,
        evaluate:async expression=>{
          probes++;
          if(expression.includes('"send":true'))return {status:'sent'};
          if(expression.includes('"verify":true'))return {status:'checked',reached:true};
          return {status:'ready',generation:options.reload?probes:1,readyState:'complete',resources:10};
        },
        network:()=>{reads++;return options.counts||{...counts,raw:'private'};},
        scriptErrors:()=>1
      });
    }
  };
  return runHybrid({...inspect,...request},io).then(result=>({result,enabled,reads,probes}));
}

test('network evidence requires explicit opt-in, main frame and non-sensitive execution',async()=>{
  for(const [request,opts] of [[{},{}],[{includeNetwork:true},{private:true}],
    [{includeNetwork:true},{platform:'ios'}],[{includeNetwork:true,web:{...web,frame:{id:'frame',path:'/page'}}},{}]]){
    const {result,enabled,reads}=await run(request,opts);
    assert.equal(enabled,false);
    assert.equal(reads,0);
    assert.equal(result.network,undefined);
    assert.equal(result.status,'ready');
    if(request.includeNetwork)assert.ok(['disabled','unsupported'].includes(result.networkState));
  }
  await assert.rejects(run({includeNetwork:'yes'}),/INVALID_HYBRID/);
});

test('diagnostic window rechecks the document and only returns counters',async()=>{
  const {result,enabled,reads,probes}=await run({includeNetwork:true,observeMs:20});
  assert.ok(enabled);
  assert.equal(reads,1);
  assert.equal(probes,2);
  assert.deepEqual(result.network,counts);
  assert.equal(result.networkState,'observed');
  assert.equal(result.scriptErrors,1);
  const moved=await run({includeNetwork:true,observeMs:10},{reload:true});
  assert.equal(moved.result.status,'changed');
  assert.equal(moved.result.network,undefined);
  assert.equal(moved.reads,0);
  await assert.rejects(run({observeMs:10000}),/INVALID_HYBRID/);
});

test('network errors remain evidence, never the verdict on a verified action',async()=>{
  const {result}=await run({includeNetwork:true,action:'tap',after:{locator:web.locator,text:'ok'}});
  assert.equal(result.status,'verified');
  assert.deepEqual(result.network,counts);
  for(const bad of [{...counts,requests:-1},{...counts,httpFailures:9},{...counts,resourceFailures:0},{...counts,requests:'private'}]){
    const {result}=await run({includeNetwork:true},{counts:bad});
    assert.equal(result.status,'ready');
    assert.equal(result.networkState,'unavailable');
    assert.equal(result.network,undefined);
  }
});

test('report links only the latest attempt and its own business steps, ignores unrelated proxy traffic',()=>{
  const fact={kind:'webViewTarget',channel:'web',status:'ready',scriptErrors:1,networkState:'observed',
    network:{...counts,url:'private'},stepId:'private',raw:'private'};
  const step={stepId:'7',category:'test.step',evidence:[{kind:'observe',data:fact},{kind:'http',data:{status:500}}]};
  const old={steps:[step],observations:[fact]};
  const current={steps:[{...step,stepId:'8'}],observations:[fact]};
  const report=last=>reportWebViews([{project:'android',attempts:[old,last]}]);
  const summary=report(current);
  assert.deepEqual(summary.webView.android.targets,[{caseIndex:0,attempt:1,stepId:'8',channel:'web',status:'ready',
    scriptErrors:1,networkState:'observed',network:counts}]);
  assert.deepEqual(report({steps:[],observations:[fact]}),{});
  assert.deepEqual(report({steps:[{...step,stepId:'private'}]}),{});
  assert.deepEqual(report({steps:[{...step,evidence:[{kind:'observe',data:{...fact,status:'private'}}]}]}),{});
});
