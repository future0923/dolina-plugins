import test from 'node:test';
import assert from 'node:assert/strict';
import {ensureAndroidScreen} from '../packages/plugin/dist/android-screen.mjs';
const delegate=(locked,extra='')=>`mOtherWindow:
  showing=false
KeyguardServiceDelegate
   showing=${locked}
   inputRestricted=${locked}
   userId=10
   simSecure=false
   ${extra.includes('screenState=')?'':'screenState=SCREEN_STATE_ON'}
   ${extra}
OtherWindow:
   showing=false`;
const none='  User 0\n    CredentialType: PIN\n  User 10\n    Quality: 0\n    CredentialType: NONE';
function fixture(states,credentials=none,hook=()=>{}) {
  const commands=[];
  const run=async(_,args)=>{
    assert.deepEqual(args.slice(0,3),['-s','emulator-5100','shell']);
    const cmd=args.slice(3).join(' ');
    commands.push(cmd);
    hook(cmd);
    if(cmd==='dumpsys window policy')return {stdout:states.length>1?states.shift():states[0]};
    if(cmd.startsWith('dumpsys lock_settings'))return {stdout:credentials};
    return {stdout:''};
  };
  return {commands,check:signal=>ensureAndroidScreen('emulator-5100',signal,run)};
}
test('an unlocked device needs only a policy read',async()=>{
  const f=fixture([delegate(false)]);
  await f.check();
  assert.deepEqual(f.commands,['dumpsys window policy']);
});
test('screen off wakes once and only a confirmed non-credential keyguard is dismissed',async()=>{
  const f=fixture([delegate(true,'screenState=SCREEN_STATE_OFF'),delegate(true,'screenState=SCREEN_STATE_ON'),delegate(true),delegate(false)]);
  await f.check();
  assert.deepEqual(f.commands.filter(c=>!c.startsWith('dumpsys')),['input keyevent KEYCODE_WAKEUP','wm dismiss-keyguard']);
  assert.equal(f.commands.at(-1),'dumpsys window policy');
});
test('credentials, an ambiguous user or unreliable policy never trigger dismissal',async()=>{
  for (const credentials of ['','User 0\n  CredentialType: NONE',none.replace('Quality: 0',''),none.replace('NONE','PIN'),none.replace('NONE','PASSWORD'),
    none.replace('NONE','PATTERN'),none.replace('Quality: 0','Quality: 123'),none+'\n CredentialType: PIN']) {
    const f=fixture([delegate(true)],credentials);
    await assert.rejects(f.check(),/DEVICE_LOCKED/);
    assert.ok(f.commands.every(c=>c.startsWith('dumpsys')));
  }
  for (const state of [delegate(true,'secure=unknown'),delegate(true,'secure=true'),delegate(true).replace('simSecure=false','simSecure=true'),
    'Permission denied','KeyguardServiceDelegate\n  showing=false',delegate(true).replace('userId=10','userId=unknown')]) {
    const f=fixture([state]);
    await assert.rejects(f.check(),/DEVICE_LOCKED|DEVICE_SCREEN_UNKNOWN/);
    assert.ok(f.commands.every(c=>c.startsWith('dumpsys')));
  }
});
test('cancellation and adb errors are redacted and never retried',async()=>{
  const controller=new AbortController();
  const f=fixture([delegate(true)],none,cmd=>{if(cmd.startsWith('dumpsys lock_settings'))controller.abort();});
  await assert.rejects(f.check(controller.signal),{name:'AbortError'});
  assert.equal(f.commands.length,2);
  const bad=fixture([delegate(true)],none,()=>{throw Error('sensitive shell output')});
  await assert.rejects(bad.check(),e=>e.message.startsWith('DEVICE_SCREEN_UNKNOWN')&&!e.message.includes('sensitive'));
  assert.equal(bad.commands.length,1);
});
test('successful command with a still locked screen blocks execution without a second dismissal',async()=>{
  const f=fixture([delegate(true)]);
  await assert.rejects(f.check(),/DEVICE_LOCKED/);
  assert.equal(f.commands.filter(c=>c==='wm dismiss-keyguard').length,1);
});
