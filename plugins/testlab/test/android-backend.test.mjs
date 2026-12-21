import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {withAndroidBackend} from '../packages/plugin/templates/project/kit/index.ts';

test('Android loopback depends on an explicit emulator and valid ports', async () => {
  const old = process.env.TESTLAB_ANDROID_SERIAL;
  try {
    const never = () => assert.fail('must not start the test');
    for (const serial of ['', 'physical-123', 'emulator-1x']) {
      process.env.TESTLAB_ANDROID_SERIAL = serial;
      await assert.rejects(withAndroidBackend(8080, 8090, never), /模拟器/);
    }
    process.env.TESTLAB_ANDROID_SERIAL = 'emulator-8888';
    for (const port of [0, -1, 65536, 1.2, '9000']) {
      await assert.rejects(withAndroidBackend(8080, port, never), /端口/);
    }
  } finally {
    if (old === undefined) delete process.env.TESTLAB_ANDROID_SERIAL;
    else process.env.TESTLAB_ANDROID_SERIAL = old;
  }
});

test('cold boot, retries, conflicting mappings and disconnected emulator', async t => {
  const sdk = await mkdtemp(join(tmpdir(), 'android SDK '));
  const saved = {...process.env};
  t.after(async () => {
    for (const key of ['ANDROID_HOME','TESTLAB_ANDROID_SERIAL']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    await rm(sdk, {recursive:true,force:true});
  });
  process.env.ANDROID_HOME = sdk;
  process.env.TESTLAB_ANDROID_SERIAL = 'emulator-8888';
  const tools = join(sdk,'platform-tools');
  await mkdir(tools);
  const path = join(sdk,'mapping');
  await writeFile(join(tools,'adb'),`#!/bin/sh
set -eu
test "$1 $2 $3" = "-s emulator-8888 reverse"
f="$ANDROID_HOME/mapping"
case "$4" in
--list) if test -e "$f"; then cat "$f"; fi;;
--no-rebind) test ! -e "$f"; echo "host-1 $5 $6" > "$f";;
--remove) test "$5" = tcp:4010; rm "$f";;
*) exit 1;;
esac
`,{mode:0o700});
  const mapping = () => readFile(path,'utf8');
  const run = action => withAndroidBackend(4010, 9000, action);
  const expected = 'host-1 tcp:4010 tcp:9000\n';
  for (let n=0;n<2;n++) {
    assert.equal(await run(mapping), expected);
    await assert.rejects(mapping(), {code:'ENOENT'});
  }
  await assert.rejects(run(async () => { throw Error('step failed'); }),/step failed/);
  await assert.rejects(mapping(), {code:'ENOENT'});
  await writeFile(path,expected);
  assert.equal(await run(mapping),expected);
  assert.equal(await mapping(),expected);
  const other = expected.replace('9000','9001');
  await writeFile(path,other);
  await assert.rejects(run(mapping), /其他服务/);
  assert.equal(await mapping(),other);
  await rm(path);
  await run(() => writeFile(path,other));
  assert.equal(await mapping(),other);
  await rm(path);
  await assert.rejects(run(async () => {
    await rm(join(tools,'adb'));
    throw Error('emulator lost');
  }), /emulator lost/);
});
