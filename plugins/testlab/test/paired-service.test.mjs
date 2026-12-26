import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolatedRelayEnv,waitForRelayExit} from './relay-fixture.mjs';
import {endpoint} from '../packages/plugin/dist/location.mjs';
import {stagePairedService} from './paired-service.mjs';

const staged=process.env.TESTLAB_STAGED_PLUGIN;
test('MCP retests Android on a new helper while iOS keeps the original source and preserves evidence across restart',
  {timeout:60000,skip:!staged&&'requires TESTLAB_STAGED_PLUGIN'},async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'testlab-pair-'));
  let stop;
  t.after(async()=>{
    try {await stop?.();}
    finally {rmSync(root,{recursive:true,force:true});}
  });
  const project=join(root,'project'),suite=join(project,'testlab'),pkg=join(root,'plugin'),data=join(root,'data');
  const {targets,trace}=stagePairedService(staged,pkg,join(data,'testlab'));
  mkdirSync(join(suite,'tests/mobile'),{recursive:true});
  for(const file of ['package.json','playwright.config.ts','testlab.config.ts','kit'])
    cpSync(join(pkg,'templates/project',file),join(suite,file),{recursive:true});
  symlinkSync(realpathSync(fileURLToPath(new URL('../node_modules',import.meta.url))),join(suite,'node_modules'),'junction');
  writeFileSync(join(suite,'testlab.environments.json'),JSON.stringify({local:{baseURL:'http://localhost/'}}));
  const helper='tests/mobile/status.ts';
  const original="export function ready(row,platform:string){return platform==='ios'?row.ready:row.status}";
  const fixed="export function ready(row){return row.ready}";
  const barrier=join(root,'barrier');
  mkdirSync(barrier);
  const observed=platform=>readFileSync(join(barrier,platform+'.seen'),'utf8').trim().split('\n');
  writeFileSync(join(suite,helper),original);
  writeFileSync(join(suite,'tests/mobile/paired.spec.ts'),`
    import {test} from '../../kit/index';
    import {ready} from './status';
    import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
    import {join} from 'node:path';
    import {setTimeout} from 'node:timers/promises';
    test('parallel', async({lab},info)=>{
      const platform=info.project.name;
      const barrier=join(process.env.HOME,'barrier');
      writeFileSync(join(barrier,platform+'.ready'),'');
      const wait=async name=>{
        const file=join(barrier,name);
        for(let i=0;i<800&&!existsSync(file);i++)await setTimeout(25);
        if(!existsSync(file))throw Error('barrier timeout '+file);
      };
      await wait(platform==='ios'?'android.ready':'ios.ready');
      if(platform==='ios')await wait('finish-slow');
      // A cached static import alone would also pass without run isolation.
      const source=readFileSync(new URL('./status.ts',import.meta.url),'utf8');
      appendFileSync(join(barrier,platform+'.seen'),source+'\\n');
      await lab.check({label:'status',expected:true,actual:ready({ready:true},platform)});
    });
  `);
  const release=()=>writeFileSync(join(barrier,'finish-slow'),'');
  const relay=endpoint(project,join(data,'testlab'));
  async function connect(owner){
    const child=spawn(process.execPath,[join(pkg,'dist/testlabd.mjs')],{cwd:project,
      windowsHide:true,env:isolatedRelayEnv(root,data),stdio:['pipe','pipe','inherit']});
    const exit=once(child,'exit');
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let sequence=0;
    async function rpc(method,params) {
      const id=++sequence;
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n');
      const next=await lines.next();
      assert.ok(!next.done,'MCP exited');
      const reply=JSON.parse(next.value);
      assert.equal(reply.id,id);
      if(reply.error)throw Error(reply.error.message);
      return reply.result;
    }
    async function call(name,args,meta={'dolina/sourceConversation':owner}) {
      const completion=name==='run_status'&&args.waitFor==='completion'&&args.waitMs===undefined;
      let result;
      // Mirror Dolina's continuation protocol. A quiet wait returns no new
      // cursor. Keep the original subscription until it delivers a change.
      do {
        result=await rpc('tools/call',{name,arguments:args,_meta:completion
          ?{...meta,'dolina/completionWaitMs':result?5000:1}:meta});
        if(!result._meta?.['dolina/pending'])break;
        assert.ok(completion);
        const waiting=JSON.parse(result.content[0].text);
        assert.equal(waiting.runId,args.runId);
        assert.ok(['running','queued','building'].includes(waiting.state));
      } while(true);
      if(result.isError)throw Error(name+': '+result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    stop=async()=>{
      release();
      child.stdin.end();
      await exit;
      await waitForRelayExit(relay);
    };
    await rpc('initialize',{protocolVersion:'2025-03-26'});
    return call;
  }
  let call=await connect('isolated-owner');
  const registered=await call('device_list',{}, {'dolina/managedRead':true});
  assert.equal(registered.devices.length,2);
  const initial=await call('run_start',{requestId:'both',projects:['ios','android'],purpose:'regression',
    environment:'local',...targets,independentDevices:true,requiredChecks:['status']});
  assert.equal(initial.codePinned,true);
  const report=()=>call('run_report',{runId:initial.runId});
  const follow=({nextForResult:next})=>call(next.name,next.arguments);
  const finish=async receipt=>{
    while(receipt.nextForResult?.name==='run_status')receipt=await follow(receipt);
    return call('run_report',{runId:receipt.runId});
  };
  let update=initial;
  do {
    update=await follow(update);
    if(update.state!=='running')assert.fail(JSON.stringify((await report()).errors));
  } while(!update.projectResults?.some(p=>p.project==='android'&&p.released));
  const any=await call('run_wait_any',{runs:[{runId:initial.runId,afterSeq:0}],waitMs:0});
  assert.equal(any.results[0].state,'running');
  assert.equal(update.codePinned,true);
  assert.equal(any.results[0].codePinned,true);
  const partial=await report();
  assert.equal(partial.run.codePinned,true);
  assert.equal(partial.run.state,'running');
  assert.equal(partial.cases.find(c=>c.project==='android')?.result,'failed');
  writeFileSync(join(suite,helper),fixed);
  const debug=await finish(await call('run_start',{requestId:'recheck',projects:['android'],purpose:'debug',
    environment:'local',androidDevice:targets.androidDevice,appId:targets.appIds.android,requiredChecks:['status']}));
  assert.equal(debug.run.state,'passed',JSON.stringify(debug.errors));
  assert.equal(debug.run.codePinned,true);
  assert.notEqual(debug.run.inputDigest,partial.run.inputDigest);
  assert.deepEqual(observed('android'),[original,fixed]);
  assert.equal((await report()).run.state,'running');
  release();
  const result=await finish(update);
  assert.equal(result.run.state,'failed');
  assert.equal(result.cases.find(c=>c.project==='ios')?.result,'passed');
  assert.deepEqual(observed('ios'),[original]);
  assert.equal(debug.acceptance.fullRegression,false);
  assert.equal(result.acceptance.fullRegression,false);
  // New Dolina conversation on the same project. A single debug run cannot
  // certify the other platform, even though its original case passed.
  await stop();
  call=await connect('isolated-next');
  async function evidence(platform) {
    const inspected=await call('project_inspect',{draft:true,reuse:{helper:helper+'#ready',platform}});
    const [match]=inspected.preflight.reuse.matches;
    assert.equal(match?.helper,helper+'#ready');
    return match.evidence[0];
  }
  const android=await evidence('android');
  assert.equal(android?.runId,debug.run.runId);
  assert.equal(android.state,'debug_passed');
  const ios=await evidence('ios');
  assert.equal(ios?.runId,initial.runId);
  assert.equal(ios.state,'changed');
  const final=await finish(await call('run_start',{requestId:'both-fixed',projects:['ios','android'],purpose:'regression',
    environment:'local',...targets,independentDevices:true,requiredChecks:['status']}));
  assert.equal(final.run.state,'passed',JSON.stringify(final.errors));
  assert.equal(final.acceptance.fullRegression,true);
  assert.equal(final.run.inputDigest,debug.run.inputDigest);
  assert.deepEqual(observed('android'),[original,fixed,fixed]);
  assert.deepEqual(observed('ios'),[original,fixed]);
  for(const platform of ['android','ios']){
    const proof=await evidence(platform);
    assert.equal(proof?.runId,final.run.runId);
    assert.equal(proof.state,'passed');
  }
  const raw=readFileSync(trace,'utf8');
  assert.doesNotMatch(raw,/device_list|test-android|isolated-owner|isolated-next|org.example|parallel/);
  const rows=raw.trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(r=>r.phase==='reply'&&r.tool==='run_report'&&r.state==='running'&&r.runId===initial.runId));
  assert.ok(rows.some(r=>r.phase==='reply'&&r.tool==='run_wait_any'&&r.changes&&r.runId===initial.runId));
  assert.deepEqual(rows.filter(r=>r.fullRegression).map(r=>r.runId),[final.run.runId]);
  assert.ok(rows.some(r=>r.phase==='reply'&&r.tool==='run_status'&&r.changes&&r.source));
});
