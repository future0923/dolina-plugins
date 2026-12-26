import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {duplexPair} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=name=>import(pathToFileURL(resolve(dist,name+'.mjs')));
const {reportWebViews}=await load('webview');
const {Runs}=await load('runs');
const {serveClient}=await load('protocol');
const repeated={status:'repeated-white',samples:2,whiteSamples:2,spanMs:500};
const sample=facts=>({kind:'webViewSample',label:'网页区域取样',...facts});
const gap=status=>({status,samples:0,whiteSamples:0,spanMs:0});
const view=(...observations)=>reportWebViews([{project:'android',attempts:[{observations}]}]);

test('only the latest explicit sample of the current attempt is summarized',()=>{
  const fact=sample({...repeated,extra:'private payload',caseIndex:99,attempt:42});
  assert.deepEqual(view(sample(gap('timeout')),fact,{kind:'device'}),
    {webView:{android:{diagnostics:[{caseIndex:0,attempt:0,...repeated}]}}});
  assert.deepEqual(reportWebViews([
    {project:'android',attempts:[{observations:[fact]},{observations:[]}]},
    {project:'api',attempts:[{observations:[fact]}]},
  ]),{});
  assert.deepEqual(view({kind:'device',label:'网页区域取样',...repeated}),{});
});

test('invalid latest records cannot resurrect an older sample or publish malformed data',()=>{
  for(const change of [{status:'private'}, {samples:-1}, {samples:1.5}, {samples:'2'},
    {samples:2**53},{whiteSamples:0},{whiteSamples:3},{spanMs:NaN},{spanMs:Infinity},
    {spanMs:499},{status:'white-sample'},{status:'changed'},{status:'content-sample'},
    {status:'loading'},{status:'unknown'},{status:['repeated-white']}])
    assert.deepEqual(view(sample(repeated),sample({...repeated,...change})),{});
});

test('all defined states survive in a bounded summary without reporting continuous blank duration',()=>{
  for(const item of [repeated,{status:'white-sample',samples:1,whiteSamples:1,spanMs:0},
    {status:'changed',samples:2,whiteSamples:1,spanMs:64},
    {status:'content-sample',samples:1,whiteSamples:0,spanMs:0},
    ...['timeout','loading','unbound','unavailable','unknown'].map(gap)])
    assert.deepEqual(view(sample(item)).webView.android.diagnostics,[{caseIndex:0,attempt:0,...item}]);
  const cases=Array.from({length:13},()=>({project:'ios',attempts:[{observations:[sample(repeated)]}]}));
  const {ios}=reportWebViews(cases).webView;
  assert.equal(ios.diagnostics.length,12);
  assert.equal(ios.truncated,true);
});

test('MCP full and brief summaries separate observations from failure advice and suppress stale attempts',async t=>{
  const root=mkdtempSync(resolve(tmpdir(),'webview-report-'));
  const service=new Runs(root,resolve(root,'data'));
  const [client,server]=duplexPair();
  serveClient(server,service);
  t.after(()=>{
    client.destroy();server.destroy();service.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  let id=0;
  const rpc=async(method,params)=>{
    const reply=once(client,'data');
    client.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    return JSON.parse((await reply)[0]).result;
  };
  const runId='sample',now=new Date().toISOString();
  service.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?,?)').run(runId,'fixture',
    JSON.stringify({projects:['android','ios'],environment:'test'}),'failed',process.pid,now,now);
  await rpc('initialize',{});
  const report=async(brief=false)=>{
    const result=await rpc('tools/call',{name:'run_report',arguments:{runId,brief}});
    assert.equal(result.isError,undefined);
    return JSON.parse(result.content[0].text);
  };
  const attempt=(project,n,facts,error)=>{
    const base={caseId:'demo-'+project,project,attempt:n};
    service.append(runId,{...base,kind:'case.begin',title:'fixture'});
    if(facts)service.append(runId,{...base,kind:'observe',data:sample(facts)});
    service.append(runId,{...base,kind:'case.end',result:error?'failed':'passed',
      outcome:error?'unexpected':'expected',error});
  };
  attempt('android',0,repeated,'WAIT_TIMEOUT · 读取设备页面超时 · 原生快照含 WebView，网页内容需另行核实');
  attempt('ios',0,gap('unavailable'));
  const full=await report();
  assert.equal(full.run.state,'failed');
  assert.deepEqual((await report(true)).webView,full.webView);
  assert.equal(full.webView.android.reason,'historical');
  assert.deepEqual(full.webView.android.diagnostics,[{caseIndex:0,attempt:0,...repeated}]);
  assert.deepEqual(full.webView.ios,{diagnostics:[{caseIndex:1,attempt:0,...gap('unavailable')}]});
  attempt('android',1,gap('timeout'));
  attempt('ios',1);
  assert.deepEqual((await report(true)).webView,
    {android:{diagnostics:[{caseIndex:0,attempt:1,...gap('timeout')}]}});
  const base={caseId:'demo-android',project:'android',attempt:2};
  const target={channel:'web',status:'verified',scriptErrors:1,networkState:'observed',
    network:{requests:2,documentFailures:0,resourceFailures:1,httpFailures:1,transportFailures:0}};
  const data={kind:'webViewTarget',label:'fixture',...target};
  service.append(runId,{...base,kind:'case.begin',title:'fixture'});
  service.append(runId,{...base,kind:'step.begin',category:'test.step',stepId:'10',title:'validate'});
  service.append(runId,{...base,kind:'step.end',stepId:'11',evidenceStepId:'10',
    evidence:[{kind:'observe',data}]});
  service.append(runId,{...base,kind:'step.end',stepId:'10',durationMs:2000});
  service.append(runId,{...base,kind:'observe',data});
  service.append(runId,{...base,kind:'case.end',result:'passed',outcome:'expected'});
  for(const brief of [true,false]){
    const result=await report(brief);
    assert.deepEqual(result.webView,{android:{targets:[{caseIndex:0,attempt:2,stepId:'10',...target}]}});
  }
});
