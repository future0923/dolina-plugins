import {test} from 'node:test';
import assert from 'node:assert/strict';
import {physicalPhones} from '../packages/plugin/dist/devices.mjs';

const phone = (udid, tunnelState, pairingState='paired') => ({
  hardwareProperties:{udid, reality:'physical', platform:'iOS'},
  connectionProperties:{tunnelState, pairingState}
});
const xcode = identifier => ({identifier, simulator:false, platform:'com.apple.platform.iphoneos', available:true});

test('connected phones do not need a second scan, simulators are excluded', async () => {
  let scans = 0;
  const result = await physicalPhones([phone('live','connected'),
    {hardwareProperties:{reality:'simulated', platform:'iOS',udid:'sim'}}], async () => { scans++; });
  assert.equal(scans, 0);
  assert.deepEqual(result.map(d => d.state), ['device']);
});

test('an idle tunnel requires Xcode to confirm the same usable physical phone', async () => {
  const entries = ['usb','absent','error','sim','unavailable'].map(id => phone(id,'disconnected'));
  entries.push(phone('unpaired','disconnected','unpaired'));
  let scans = 0;
  const result = await physicalPhones(entries, async () => {
    scans++;
    return [xcode('usb'), xcode('unpaired'), {...xcode('error'),error:{}},
      {...xcode('sim'),simulator:true}, {...xcode('unavailable'),available:false}];
  });
  assert.equal(scans, 1);
  assert.deepEqual(result.filter(d => d.state === 'device').map(d => d.id), ['usb']);
});

test('failed secondary check preserves direct connections and never guesses online', async () => {
  const result = await physicalPhones([phone('a','connected'),phone('b','disconnected')],
    async () => { throw Error('timeout'); });
  assert.deepEqual(result.map(d => d.state), ['device','offline']);
});

import {deviceAction,devicePreview} from '../packages/plugin/dist/fleet.mjs';

test('a tool argument cannot impersonate a device page gesture', async () => {
  for (const gesture of [undefined, false, 'true']) {
    await assert.rejects(deviceAction({}, {action:'preview',gesture:true}, gesture), /设备页/);
  }
});

test('only the registered online phone is captured, without storing its screen', async () => {
  const d = {platform:'ios',id:'usb',kind:'device',state:'device'};
  const service = {db:{prepare(sql) {
    assert.match(sql, /^SELECT model /);
    return {get:key=>key==='ios:usb' ? {model:JSON.stringify(d)} : undefined};
  }}};
  let count = 0;
  const capture = async live => { assert.deepEqual(live,d); count++; return 'jpeg'; };
  for (const change of [{id:'other'}, {platform:'android'}, {state:'offline'}, {kind:'simulator'}]) {
    await assert.rejects(devicePreview(service,d,true,async()=>({devices:[{...d,...change}]}),capture),/断开/);
  }
  await assert.rejects(devicePreview(service,{...d,id:'other'},true,async()=>({devices:[d]}),capture),/未登记/);
  assert.deepEqual(await devicePreview(service,d,true,async()=>({devices:[d]}),capture),{preview:'jpeg'});
  assert.equal(count,1);
});

test('manual simulator preview bypasses a fresh cache and updates only the selected simulator', async t => {
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE devices(key TEXT PRIMARY KEY, model TEXT, preview TEXT, captured INTEGER)');
  const sims = ['a','b'].map(id => ({platform:'ios',id,kind:'simulator',state:'Booted'}));
  for (const sim of sims) db.prepare('INSERT INTO devices VALUES(?,?,?,?)')
    .run('ios:'+sim.id,JSON.stringify(sim),'cached',Date.now());
  let captures = 0;
  const scan = async options => {
    assert.deepEqual(options,{simulatorPlatforms:['ios']});
    return {devices:sims};
  };
  const capture = async d => { captures++; return 'fresh-'+d.id; };
  await assert.rejects(devicePreview({db},sims[1],false,scan,capture),/设备页/);
  assert.deepEqual(await devicePreview({db},sims[1],true,scan,capture),{preview:'fresh-b'});
  assert.equal(captures,1);
  assert.deepEqual(db.prepare('SELECT preview FROM devices ORDER BY key').all().map(r=>r.preview),['cached','fresh-b']);
  sims[1].state = 'Shutdown';
  await assert.rejects(devicePreview({db},sims[1],true,scan,capture),/断开/);
  assert.equal(captures,1);
});
