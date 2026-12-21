import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {Runs} from '../packages/plugin/dist/runs.mjs';

async function waitFor(service, id, predicate) {
  let seq=0;
  while (true) {
    const {state,nextSeq} = await service.status({runId:id,afterSeq:seq,waitMs:300});
    if(predicate(state)) return state;
    assert(!['error','passed','failed','cancelled'].includes(state), `unexpected terminal state ${state}`);
    seq=nextSeq;
  }
}

test('build slot, FIFO queue, cancellation before launch, and setup errors', {timeout:30000}, async t=>{
  const project=await mkdtemp(join(tmpdir(),'testlab-queue-'));
  const service=new Runs(project,join(project,'data'));
  service.capacity=1;
  t.after(async()=>{service.db.close();await rm(project,{recursive:true,force:true});});
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)),join(project,'node_modules'));
  await writeFile(join(project,'playwright.config.ts'),`export default {projects:[{name:'build',testMatch:'build.spec.ts',metadata:{testlab:{phase:'build'}}},{name:'api',testMatch:'api.spec.ts',dependencies:['build']}]}`);
  await writeFile(join(project,'build.spec.ts'),`import {test} from '@playwright/test';import {existsSync} from 'node:fs';test('compile',async()=>{while(!existsSync('release'))await new Promise(r=>setTimeout(r,25));});`);
  await writeFile(join(project,'api.spec.ts'),`import {test} from '@playwright/test';test('smoke',()=>{});`);
  const start=(id,projects=['api'])=>service.start({requestId:id,projects,environment:'fixture'});
  const first=start('first').runId;
  await waitFor(service,first,s=>s==='building');
  const second=start('second');
  assert.equal(second.state,'queued');
  assert.equal(start('second').runId,second.runId);
  const cancelled=start('stop-before-launch').runId;
  const waitingForCancel = service.status({runId:cancelled, waitFor:'completion'});
  assert.equal(service.cancel(cancelled).state,'cancelled');
  assert.deepEqual(await waitingForCancel, {runId:cancelled,state:'cancelled'});
  assert.deepEqual(await service.status({runId:second.runId,waitFor:'completion',waitMs:5}), {runId:second.runId,state:'queued'});
  const finished = service.status({runId:first, waitFor:'completion'});
  await writeFile(join(project,'release'),'');
  await waitFor(service,second.runId,s=>s==='passed');
  assert.deepEqual(await finished, {runId:first,state:'passed'});
  assert.equal(service.report(first).summary.total,1);
  assert.equal(service.report(cancelled).cases.length,0);
  const bad=start('missing-config-project',['missing']).runId;
  await waitFor(service,bad,s=>s==='error');
  assert(service.report(bad).errors.length>0);
  const interrupted = start('external-signal').runId;
  service.active.get(interrupted).child.kill('SIGTERM');
  await waitFor(service, interrupted, s=>s==='error');
  assert.match(service.report(interrupted).errors.join('\n'), /SIGTERM/);
});
