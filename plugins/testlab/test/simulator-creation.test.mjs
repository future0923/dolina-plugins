import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deviceState,simulatorReady} from '../packages/plugin/dist/fleet.mjs';

const ios = {id:'sim',kind:'simulator',platform:'ios',state:'Booted'};
const android = {id:'avd',serial:'emulator-5554',kind:'emulator',platform:'android',state:'device'};

test('an iOS inventory entry marked Booted does not imply readiness', async () => {
  const service = {};
  const waiting = async live => simulatorReady(live, async (cmd,args) => {
    assert.deepEqual(args,['simctl','bootstatus','sim']);
    throw Error('waiting for SpringBoard');
  });
  assert.equal(await deviceState(service,ios,ios,waiting),'booting');
  assert.equal(await deviceState(service,ios,ios,async()=>true),'booting');
  assert.equal(await deviceState(service,ios,ios,async()=>true),'idle');
  assert.equal(await deviceState(service,ios,{...ios,state:'Shutdown'}),'offline');
});

test('cold Android start covers missing adb transport, waiting, timeout and recovery',async () => {
  const service = {simulatorStarts:new Map([['android:avd',{since:10}]])};
  assert.equal(await deviceState(service,android,null,null,1000),'booting');
  const read = value => live => simulatorReady(live,async (_cmd,args)=>{
    assert.deepEqual(args,['-s','emulator-5554','shell','getprop','sys.boot_completed']);
    return {stdout:value};
  });
  assert.equal(await deviceState(service,android,android,read('0'),3000),'booting');
  assert.equal(await deviceState(service,android,null,null,180010),'timeout');
  assert.equal(await deviceState(service,android,android,read('1\n'),182000),'idle');
  assert.equal(await deviceState(service,android,null,null,190000),'offline');
});

test('a physical device never invokes a simulator probe', async () => {
  const phone = {...ios,kind:'device',state:'device'};
  assert.equal(await deviceState({},phone,phone,()=>assert.fail('unexpected probe')),'idle');
});

test('iOS waits for the desktop after migration and never asks simctl to start a device', async () => {
  for (const [signal, ready] of [['0',false],['84400',true],['unknown',false]]) {
    const seen = [];
    const value = await simulatorReady(ios,async (_cmd,args)=>{
      seen.push(args);
      return {stdout:'com.apple.springboard.finishedstartup '+signal+'\n'};
    });
    assert.equal(value,ready);
    assert.deepEqual(seen,[['simctl','bootstatus','sim'],['simctl','spawn','sim','notifyutil','-g','com.apple.springboard.finishedstartup']]);
  }
});
