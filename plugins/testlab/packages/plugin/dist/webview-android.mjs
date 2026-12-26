import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {adb} from './devices.mjs';

const exec=promisify(execFile);
const unknown=reason=>({state:'unknown',reason});

// Keep the window identity and Android user local. A package can be installed
// in several profiles on the same phone. Reject multiple focused displays.
function foreground(text,app) {
  const lines=text.trim().split(/\r?\n/);
  if(lines.length!==1)return;
  const match=/^mCurrentFocus=Window\{\S+\s+u(\d+)\s+([^\s/]+)\/[^}]+\}$/.exec(lines[0]);
  if(match?.[2]===app)return {window:lines[0],user:Number(match[1])};
}

function processes(text,app,user) {
  const [header,...rows]=text.trim().split(/\r?\n/);
  if(!/^PID\s+UID\s+NAME$/.test(header.trim()))return;
  const ids=[];
  let owner;
  for(const row of rows) {
    const match=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row.trimEnd());
    if(!match)return;
    const [,pid,uid,name]=match;
    if(Math.floor(Number(uid)/100000)!==user)continue;
    if(name!==app&&!name.startsWith(app+':'))continue;
    if((owner!==undefined&&owner!==uid)||ids.includes(pid))return;
    owner=uid;
    ids.push(pid);
  }
  if(ids.length)return {owner,ids:ids.sort()};
}

// Only the Chromium-style abstract listener naming convention is
// recognized. A listener does not establish which page, if any, is inspectable.
function listeners(text,ids) {
  const [header,...rows]=text.trim().split(/\r?\n/);
  if(!/^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path$/.test(header))return unknown('listeners-unavailable');
  let visible=false,count=0;
  for(const row of rows) {
    const fields=row.trim().split(/\s+/);
    if(fields.length<7||!fields[0].endsWith(':')||!/^\d+$/.test(fields[6]))return unknown('listeners-unavailable');
    const [,,,flags,type,state,,path]=fields;
    if(flags!=='00010000'||type!=='0001'||state!=='01'||!path?.startsWith('@'))continue;
    visible=true;
    if(fields.length!==8)continue;
    const match=/^@webview_devtools_remote_(\d+)$/.exec(path);
    if(match&&ids.includes(match[1]))count++;
  }
  if(!visible)return unknown('listeners-unavailable');
  if(count>1)return unknown('ambiguous');
  return count?{state:'detected',reason:'target-listener'}:{state:'not-detected',reason:'no-target-listener'};
}

export async function androidWebViewProbe({serial,app},{run=exec,signal,timeoutMs=4000}={}) {
  if(typeof serial!=='string'||!/^[a-zA-Z0-9_.:\[\]-]{1,255}$/.test(serial)||serial.startsWith('-')||
    typeof app!=='string'||!/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(app))return unknown('invalid-target');
  if(signal?.aborted)return unknown('cancelled');
  const budget=Math.min(5000,Number.isFinite(timeoutMs)?Math.max(1,timeoutMs):4000);
  const deadline=performance.now()+budget;
  const controller=new AbortController();
  const stop=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const abort=()=>controller.abort();
  const timer=setTimeout(abort,budget);
  const cancelled=()=>unknown(signal?.aborted?'cancelled':'timeout');
  async function shell(...args) {
    stop.throwIfAborted();
    const timeout=Math.ceil(deadline-performance.now());
    if(timeout<=0)throw Error();
    const {stdout}=await run(adb,['-s',serial,'shell',...args],{signal:stop,timeout,maxBuffer:2*1024*1024});
    return stdout;
  }
  async function inspect() {
    // Only the validated dotted package name can enter the package query.
    const focus=()=>shell("dumpsys window | grep 'mCurrentFocus='");
    const before=foreground(await focus(),app);
    if(!before)return unknown('foreground-unverified');
    const list=async()=>processes(await shell('ps','-A','-o','PID,UID,NAME'),app,before.user);
    const first=await list();
    if(!first)return unknown('process-unverified');
    const result=listeners(await shell('cat','/proc/net/unix'),first.ids);
    // Optional hints, never evidence that the current page is debuggable.
    if(result.state==='not-detected'){
      const [provider,flags]=await Promise.all([
        shell("dumpsys webviewupdate | grep 'Current WebView package'").catch(()=>''),
        shell("dumpsys package "+app+" | grep -E '^ +flags='").catch(()=>''),
      ]);
      const major=provider.match(/Current WebView package [^\n]*?,\s*(\d{1,4})\./)?.[1];
      if(major)result.webViewMajor=Number(major);
      const entry=flags.trim().match(/^flags=\[([^\r\n\]]+)\]$/);
      if(entry)result.debuggable=/\bDEBUGGABLE\b/.test(entry[1]);
    }
    const last=await list();
    if(!last||first.owner!==last.owner||first.ids.join()!==last.ids.join()||
      foreground(await focus(),app)?.window!==before.window)return unknown('target-changed');
    return result;
  }
  try {
    const expired=new Promise(resolve=>stop.addEventListener('abort',()=>resolve(cancelled()),{once:true}));
    const result=await Promise.race([expired,inspect()]);
    return stop.aborted||performance.now()>=deadline?cancelled():result;
  } catch {
    return stop.aborted||performance.now()>=deadline?cancelled():unknown('adb-unavailable');
  } finally {
    clearTimeout(timer);
  }
}
