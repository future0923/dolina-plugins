import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Duplex} from 'node:stream';
import test from 'node:test';
import {deviceStatus,deviceVersion,prepareDevice} from '../packages/plugin/dist/agent-device.mjs';
import {repair} from '../packages/plugin/dist/environment.mjs';
import {serveClient} from '../packages/plugin/dist/protocol.mjs';

const lock = readFileSync(new URL('../packages/plugin/dist/agent-device-lock.json',import.meta.url));
const digest = createHash('sha256').update(lock).digest('hex');
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'agent-device-test-'));
  const service={dir:join(root,'project')};
  mkdirSync(service.dir);
  const env=process.env;
  process.env={HOME:root,PATH:root,NPM_CONFIG_OFFLINE:'true'};
  t.after(()=>{process.env=env;rmSync(root,{recursive:true,force:true});});
  return {root,service,dir:join(root,'agent-device')};
}

async function client(t,service) {
  let reply;
  const socket=new Duplex({read(){}, write(data,_,done){reply(JSON.parse(data).result);done();}});
  serveClient(socket,service);
  t.after(()=>socket.destroy());
  const rpc=(method,params={})=>new Promise(resolve=>{
    reply=resolve;
    socket.push(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n');
  });
  await rpc('initialize');
  const tool=(await rpc('tools/list')).tools.find(tool=>tool.name==='agent_device_prepare');
  assert.equal(tool.annotations.dolina.category,'execute');
  assert.deepEqual(tool.inputSchema.properties,{});
  return async args=>{
    const result=await rpc('tools/call',{name:'agent_device_prepare',arguments:args});
    if(result.isError)throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
}

test('the agent-device lock pins the measured versions and public integrity-checked tarballs',()=>{
  const packages=JSON.parse(lock).packages;
  const compat=JSON.parse(readFileSync(new URL('../packages/plugin/compat.json',import.meta.url)));
  const pkg = JSON.parse(readFileSync(new URL('../packages/plugin/templates/project/package.json',import.meta.url)));
  assert.deepEqual(packages[''].dependencies,{'agent-device':compat.runtime['agent-device']});
  assert.equal(pkg.devDependencies['agent-device'],compat.runtime['agent-device']);
  for (const [path,pkg] of Object.entries(packages)) {
    if (!path || pkg.inBundle) continue;
    assert.equal(new URL(pkg.resolved).origin,'https://registry.npmjs.org');
    assert.match(pkg.integrity,/^sha512-/);
  }
});

test('discovery is read-only and does not follow PATH, a foreign activation marker or a symlink',async t=>{
  const {root,service,dir}=fixture(t);
  writeFileSync(join(root,'agent-device-cli'),'#!/bin/sh\nexit 1',{mode:0o700});
  assert.equal((await deviceStatus(service)).state,'missing');
  assert.equal(await deviceVersion(service),null);
  assert.deepEqual(readdirSync(root).sort(),['agent-device-cli','project']);
  mkdirSync(dir);
  writeFileSync(join(dir,digest),'../../outside');
  assert.equal(Boolean(deviceVersion(service)),false);
  const fakeId='install-11111111-1111-1111-1111-111111111111';
  writeFileSync(join(dir,digest),fakeId);
  symlinkSync(root,join(dir,fakeId));
  assert.equal(Boolean(deviceVersion(service)),false);
});

test('MCP rejects package overrides, serializes projects and removes failed offline installations',async t=>{
  const {service,dir}=fixture(t);
  const prepare=await client(t,service);
  await assert.rejects(prepare({registry:'https://example.invalid'}),/Invalid tool arguments/);
  mkdirSync(dir);
  const other=new DatabaseSync(join(dir,'prepare.sqlite'));
  other.exec('BEGIN IMMEDIATE');
  try { await assert.rejects(prepare({}),/另一个项目/); } finally {other.close();}
  await assert.rejects(prepare({}),/离线缓存/);
  assert.equal((await deviceStatus(service)).state,'error');
  assert.ok(!readdirSync(dir).some(name=>name.startsWith('install-') || name===digest));
  assert.equal(Boolean(deviceVersion(service)),false);
});

test('concurrent prepare requests reuse one job and cancelling leaves no active installation',async t=>{
  const {service,dir}=fixture(t);
  const pending=prepareDevice(service);
  assert.deepEqual(await prepareDevice(service),{state:'running',next:'doctor'});
  assert.deepEqual(repair(service,{id:'agent-device',action:'cancel'}),{state:'cancelling'});
  assert.deepEqual(await pending,{state:'cancelled'});
  assert.equal(Boolean(deviceVersion(service)),false);
  assert.ok(!readdirSync(dir).some(name=>name.startsWith('install-') || name===digest));
});

test('published generations remain usable across projects while a repair holds the install lock',async t=>{
  const {stageDeviceStub}=await import('./device-stub.mjs');
  const {root,service,dir}=fixture(t);
  const entry=stageDeviceStub(root);
  writeFileSync(entry,'export const ensureDaemon=()=>{}, stopDaemon=()=>{}, createAgentDeviceClient=()=>{};');
  const lock=new DatabaseSync(join(dir,'prepare.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try {
    const other={dir:join(root,'second')};
    const results=await Promise.all([prepareDevice(service),prepareDevice(other)]);
    for(const result of results) assert.deepEqual(result,{cached:true,version:'0.22.4',state:'ready'});
  } finally { lock.close(); }
});
