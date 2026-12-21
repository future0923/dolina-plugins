// Explicit opt-in smoke test for dedicated, booted simulators. Never pick
// a default device or install a device runtime in the user's Test Lab profile.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {initProject} from '../packages/plugin/dist/init.mjs';
import {deviceStatus,prepareDevice} from '../packages/plugin/dist/agent-device.mjs';
import {deviceList} from '../packages/plugin/dist/devices.mjs';

const targets = {ios:process.env.TESTLAB_IOS_UDID,android:process.env.TESTLAB_ANDROID_SERIAL};
const projects = Object.keys(targets).filter(p=>targets[p]);
if (!projects.length) throw Error('请指定专用模拟器 TESTLAB_IOS_UDID 或 TESTLAB_ANDROID_SERIAL');
const {devices}=await deviceList();
for (const platform of projects) {
  assert.ok(devices.some(d=>d.platform===platform && d.id===targets[platform] &&
    (platform==='ios' ? d.kind==='simulator' && d.state==='Booted' : d.kind==='emulator' && d.state==='device')),
    platform+' 模拟器未就绪');
}
const root=mkdtempSync(join(tmpdir(),'testlab-mobile-'));
let service;
try {
  const project=join(root,'project');
  await initProject(project);
  service=new Runs(project,join(root,'profile'));
  let result=await prepareDevice(service);
  while (result.state==='running') {
    await new Promise(resolve=>setTimeout(resolve,1000));
    result=await deviceStatus(service);
  }
  assert.equal(result.state,'ready');
  assert.equal((await prepareDevice(service)).cached,true);
  const {runId}=service.start({requestId:randomUUID(),environment:'local',projects});
  let state;
  do {
    ({state}=await service.status({runId,waitFor:'completion',waitMs:15000}));
  } while (['running','queued','building'].includes(state));
  const report=service.report(runId);
  assert.equal(state,'passed',JSON.stringify(report.errors));
  assert.deepEqual(report.cases.map(c=>c.project).sort(),projects.sort());
  console.log('agent-device',result.version,projects.join(', '),state);
} finally {
  service?.db.close();
  rmSync(root,{recursive:true,force:true});
}
