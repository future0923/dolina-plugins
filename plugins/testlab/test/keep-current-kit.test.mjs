import {test} from 'node:test';
import {execFile} from 'node:child_process';
import {cp,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';

const plugin=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin');

test('keep-current kit negotiates both boundaries, verifies independently and distinguishes kept from restored',
  {timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tl-keep-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await cp(join(plugin,'templates/project/kit'),join(dir,'kit'),{recursive:true});
  await symlink(resolve('node_modules'),join(dir,'node_modules'),'junction');
  const endpoint=process.platform==='win32'?'\\\\.\\pipe\\tl-'+randomUUID():join(dir,'g');
  await writeFile(join(dir,'sample.spec.ts'),`
import {test,openDevice} from './kit/index';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

const sdk={ensureDaemon:async()=>({started:false}),createAgentDeviceClient:()=>({
  apps:{open:async()=>{}},sessions:{close:async()=>{}}
})};
test('run and read-only review',async({lab},info)=>{
  let scenario='';
  const messages=[];
  const server=createServer(socket=>{
    createInterface({input:socket}).on('line',line=>{
      const msg=JSON.parse(line);
      messages.push(msg);
      if(msg.op==='preflight')return socket.end((scenario==='old probe'?'available':'available-keep-current')+'\\n');
      if(msg.accountTag)return socket.write((scenario==='old claim'?'authorized':'authorized-keep-current')+'\\n');
      if(msg.op==='begin')return socket.write('begin\\n');
      socket.end((msg.outcome==='kept'&&scenario!=='bad receipt'?'closed-kept':'closed')+'\\n');
    });
  });
  server.listen(process.env.TESTLAB_WRITE_SOCKET);
  await once(server,'listening');
  try {
    for(scenario of ['old probe','old claim','write','bad receipt','false','unknown','exception','identity',
                     'read identity','review','review unknown','caught failure']) {
      const device=await openDevice({sdk,platform:'ios',app:'sample.app',screenshots:false});
      const start=info.attachments.length;
      messages.length=0;
      let writes=0,reads=0,prepares=0,identity='sample-account';
      const review=scenario.startsWith('review');
      const plan={device,label:'sample',disposition:'keep-current',account:async()=>identity,
        verifyCurrent:async(...args)=>{
          reads++;
          assert.deepEqual(args,review?[]:['private-state']);
          if(scenario==='read identity')identity='other';
          return scenario.endsWith('unknown')?undefined:scenario!=='false';
        }};
      const writePlan={...plan,capture:async()=>'private-state',
        prepare:{label:'session',read:async()=>{prepares++;return 'ready';},recover:async()=>assert.fail()}};
      const work=async()=>{
        writes++;
        if(scenario==='exception')throw Error('work interrupted');
        if(scenario==='identity')identity='other';
        if(scenario==='caught failure')
          await lab.check({label:'failed business assertion',expected:1,actual:0}).catch(()=>{});
        return 17;
      };
      try {
        if(scenario==='old probe'){
          await assert.rejects(lab.withTestData({...writePlan,restore:async()=>{}},work),/WRITE_DISPOSITION/);
          await assert.rejects(lab.withTestData({...writePlan,verifyCurrent:undefined},work),/WRITE_DISPOSITION/);
          await assert.rejects(lab.verifyTestData(writePlan),/WRITE_DISPOSITION/);
          await assert.rejects(lab.recoverTestData(plan),/WRITE_DISPOSITION/);
          assert.equal(messages.length,0);
        }
        const call=review?lab.verifyTestData(plan):lab.withTestData(writePlan,work);
        const success=scenario==='write'||scenario==='review';
        if(success)assert.equal(await call,review?undefined:17);
        else await assert.rejects(call,scenario.startsWith('old')||scenario==='bad receipt'?/WRITE_NOT_AUTHORIZED/:
          scenario==='exception'?/work interrupted/:scenario.endsWith('identity')?/WRITE_ACCOUNT/:/WRITE_DISPOSITION/);
        const incompatible=scenario.startsWith('old');
        assert.equal(prepares,review||scenario==='old probe'?0:1,scenario);
        assert.equal(writes,review||incompatible?0:1,scenario);
        assert.equal(reads,incompatible||scenario==='exception'||scenario==='identity'?0:1,scenario);
        const handshakes=messages.filter(m=>m.mode);
        assert.equal(handshakes.length,scenario==='old probe'?1:2);
        assert.ok(handshakes.every(m=>m.supportsKeepCurrent===true&&m.mode===(review?'verify':'write')));
        assert.deepEqual(messages.filter(m=>m.op==='begin'),incompatible||scenario==='review unknown'?[]:
          review?[{op:'begin',readOnly:true}]:[{op:'begin'}],scenario);
        assert.deepEqual(messages.filter(m=>m.outcome),incompatible?[]:success||scenario==='bad receipt'?
          [{outcome:'kept',confirmed:true}]:[{outcome:'unverified'}],scenario);
        const attachments=info.attachments.slice(start);
        assert.doesNotMatch(attachments.map(a=>a.body?.toString()).join(''),/sample-account|private-state/);
        const events=attachments.filter(a=>a.name==='observe').map(a=>JSON.parse(a.body));
        assert.deepEqual(events.filter(e=>e.kind==='restore').map(e=>e.value),
          incompatible?[]:['pending',success?'kept':'unverified'],scenario);
      } finally {await device.close();}
    }
  } finally {await new Promise(resolve=>server.close(resolve));}
  // Only the fixture teardown should fail, rethrowing the caught business assertion.
  test.fail();
});
`);
  await promisify(execFile)(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--reporter=line','--workers=1'],{
    cwd:dir,env:{...process.env,TESTLAB_IOS_UDID:'phone',TESTLAB_IOS_APP_ID:'sample.app',
      TESTLAB_IOS_XCTESTRUN:'/fixture-only/driver.xctestrun',TESTLAB_RUN_ID:randomUUID(),TESTLAB_ENV:'fixture',TESTLAB_WRITE_SOCKET:endpoint}
  }).catch(error=>{throw Error(error.stdout+' '+error.stderr);});
});
