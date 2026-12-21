// Exercise the installed-format writer and reporter in a fresh local test project.
// The Rust fixture owns the output path. No browser, emulator, model or remote API.
import assert from 'node:assert/strict';
import { backup } from 'node:sqlite';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Runs } from '../../packages/plugin/dist/runs.mjs';

const [project, snapshot] = process.argv.slice(2);
const data = join(project, 'test-data');
await mkdir(data);
await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(project, 'node_modules'));
await writeFile(join(project, 'playwright.config.ts'),
  "export default { projects:[{ name:'api' }], timeout:10000, globalTimeout:30000 }");
await writeFile(join(project, 'retry.spec.ts'), `
import {test} from '@dolina/testlab';
test('offline retry', async ({lab}, info) => {
  await lab.step('详情', async () => {
    const pixel = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082','hex');
    await info.attach('sample', {body:pixel, contentType:'image/png'});
    await lab.check({label:'金额核对', expected:1000, actual:info.retry ? 1000 : 900});
  });
});
`);
const service = new Runs(project, data);
try {
  assert.equal(service.inspect().state, 'ready');
  const {runId} = service.start({
    requestId: 'snapshot-retry', projects:['api'], environment:'fixture', retries:1,
  });
  const result = await service.status({runId, waitFor:'completion', waitMs:30000});
  if (!['passed','failed','error'].includes(result.state)) service.cancel(runId);
  const report = service.report(runId);
  assert.equal(result.state, 'passed', JSON.stringify(report.errors));
  const item = report.cases[0];
  assert.equal(item.result, 'flaky');
  const links = item.attempts.map((attempt, index) => {
    const check = attempt.steps.find(s => s.title === '金额核对');
    const parent = attempt.steps.find(s => s.stepId === check.parentId);
    assert.equal(check.evidence[0].data.actual, index === 0 ? 900 : 1000);
    return { key:{run:runId, case:item.caseId, attempt:index, step:check.stepId},
      image:parent.artifacts[0].id };
  });
  assert.equal(links.length, 2);
  assert.notEqual(links[0].image, links[1].image);
  // Read a consistent snapshot while the legacy WAL writer is still open.
  await backup(service.db, snapshot);
  process.stdout.write(JSON.stringify(links));
} finally {
  service.db.close();
}
