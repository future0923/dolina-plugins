import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {adb} from './devices.mjs';

const exec=promisify(execFile);
const locked='DEVICE_LOCKED · 请在 Android 设备上解锁，保持亮屏后重试';
const unknown='DEVICE_SCREEN_UNKNOWN · 无法确认 Android 屏幕状态，请确认设备已亮屏并解锁后重试';

function policy(text) {
  // The delegate is scoped to the foreground user. Other sections include
  // unrelated "showing" and "secure" flags for windows and displays.
  const lines=text.split(/\r?\n/);
  const header=lines.findIndex(line=>/^\s*KeyguardServiceDelegate\s*:?\s*$/.test(line));
  if(header===-1)return {};
  const indent=lines[header].search(/\S/);
  const fields=Object.create(null);
  for(const line of lines.slice(header+1)) {
    if(!line.trim())continue;
    if(line.search(/\S/)<=indent)break;
    const pair=/^\s*(\w+)\s*=\s*(\S+)\s*$/.exec(line);
    if(!pair)continue;
    if(Object.hasOwn(fields,pair[1]))return {};
    fields[pair[1]]=pair[2];
  }
  return fields;
}

// Only ask the device to return user boundaries and credential *types*.
// Never transfer lock metadata, try a credential or change the lock method.
const credentials="dumpsys lock_settings | grep -E '^[[:space:]]*(User [0-9]+|CredentialType:|Quality:)'";
function swipeOnly(fields,text) {
  if(!/^\d+$/.test(fields.userId)||fields.simSecure!=='false'||(fields.secure!==undefined&&fields.secure!=='false'))return false;
  let current=false;
  const types=[],qualities=[];
  for(const line of text.split(/\r?\n/)) {
    if(/^\s*User /.test(line))current=/^\s*User (\d+):?\s*$/.exec(line)?.[1]===fields.userId;
    else if(current) {
      const pair=/^\s*(CredentialType|Quality):\s*(\S+)\s*$/.exec(line);
      if(pair)(pair[1]==='CredentialType'?types:qualities).push(pair[2]);
    }
  }
  return types.length===1 && types[0]==='NONE' && qualities.length===1 && qualities[0]==='0';
}

// Called under the device lease only, for an actual exploration or run.
// Listing, app checks, and taking a dashboard preview never wake a device.
export async function ensureAndroidScreen(serial,signal,run=exec) {
  if(!serial)throw Error(unknown);
  async function shell(...args) {
    signal?.throwIfAborted();
    try {
      const {stdout}=await run(adb,['-s',serial,'shell',...args],{signal,timeout:2500,maxBuffer:524288});
      return stdout;
    } catch {
      signal?.throwIfAborted();
      throw Error(unknown);
    }
  }
  const inspect=async()=>policy(await shell('dumpsys','window','policy'));
  const asleep=s=>s.screenState==='SCREEN_STATE_OFF'||s.interactiveState==='INTERACTIVE_STATE_SLEEP';
  const awake=s=>s.screenState==='SCREEN_STATE_ON'&&!asleep(s);
  const ready=s=>awake(s)&&s.showing==='false'&&s.inputRestricted==='false';
  async function settle(done) {
    for(let i=0;i<6;i++) {
      await delay(125,undefined,{signal});
      const s=await inspect();
      if(done(s))return s;
    }
    throw Error(locked);
  }
  let state=await inspect();
  if(state.screenState?.startsWith('SCREEN_STATE_TURNING_'))
    state=await settle(s=>awake(s)||s.screenState==='SCREEN_STATE_OFF');
  if(ready(state))return;
  if(asleep(state)) {
    await shell('input','keyevent','KEYCODE_WAKEUP');
    state=await settle(awake);
    if(ready(state))return;
  }
  if(!awake(state)||state.showing!=='true'||state.inputRestricted!=='true')throw Error(unknown);
  if(!swipeOnly(state,await shell(credentials)))throw Error(locked);
  // Let Android dismiss a non-secure keyguard once, then verify the result.
  // A successful exit status does not mean input is available yet.
  await shell('wm','dismiss-keyguard');
  await settle(ready);
}
