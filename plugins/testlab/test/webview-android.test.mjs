import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const {androidWebViewProbe}=await import(pathToFileURL(dist+'/webview-android.mjs'));
const {adb}=await import(pathToFileURL(dist+'/devices.mjs'));
const target={serial:'fixture:5555',app:'org.example.mobile'};
const focus='  mCurrentFocus=Window{31acf u0 org.example.mobile/.Details}';
const processes=` PID   UID NAME
  1      0 init
321  10001 org.example.mobile
345  10001 org.example.mobile:page
456  10002 org.example.mobile.other
567 1010001 org.example.mobile`;
const header='Num       RefCount Protocol Flags    Type St Inode Path';
const socket=name=>'0000000000000000: 00000002 00000000 00010000 0001 01 987654 @'+name;
const table=(...ids)=>[header,socket('unrelated'),...ids.map(id=>socket('webview_devtools_remote_'+id))].join('\n');
function fixture({windows=[focus],ps=[processes],sockets=table(345),version,flags}={}) {
  const calls=[];
  async function run(bin,args,options) {
    const cmd=args.slice(3).join(' ');
    calls.push({bin,args,cmd,options});
    if(cmd.startsWith('dumpsys window'))return {stdout:windows.length>1?windows.shift():windows[0]};
    if(cmd==='ps -A -o PID,UID,NAME')return {stdout:ps.length>1?ps.shift():ps[0]};
    if(cmd.startsWith('dumpsys webviewupdate')&&version)return {stdout:version};
    if(cmd.startsWith('dumpsys package '+target.app+' ')&&flags)return {stdout:flags};
    if(cmd==='cat /proc/net/unix')return {stdout:sockets};
    throw Error('unexpected command');
  }
  return {calls,read:()=>androidWebViewProbe(target,{run})};
}

test('checks the same foreground and process set around a target listener, without attaching',async()=>{
  for(const id of [321,345]){
    const f=fixture({sockets:table(456,id)});
    assert.deepEqual(await f.read(),{state:'detected',reason:'target-listener'});
    assert.deepEqual(f.calls.map(c=>c.cmd),["dumpsys window | grep 'mCurrentFocus='",'ps -A -o PID,UID,NAME','cat /proc/net/unix','ps -A -o PID,UID,NAME',"dumpsys window | grep 'mCurrentFocus='"]);
    for(const {bin,args,options} of f.calls){
      assert.equal(bin,adb);
      assert.deepEqual(args.slice(0,3),['-s',target.serial,'shell']);
      assert.ok(options.timeout>0&&options.timeout<=5000);
    }
  }
});

test('ignores another Android user, similarly named packages, PID prefixes and non-listening sockets',async()=>{
  const sockets=[table(456,567,3450,'321 extra'),socket('webview_devtools_remote_345').replace('00010000','00000000')].join('\n');
  assert.deepEqual(await fixture({sockets}).read(),{state:'not-detected',reason:'no-target-listener'});
});

test('missing or ambiguous context, target changes and unreadable tables are inconclusive',async()=>{
  for(const options of [
    {windows:['mCurrentFocus=null']},{windows:[focus+'\n'+focus]},
    {windows:[focus.replace(target.app,target.app+'.other')]},
    {windows:[focus,focus.replace('Details','Other')]},
    {ps:['PID UID NAME\n1 0 init']},{ps:[processes,processes.replace('345','346')]},
    {ps:[processes.replace('345  10001','345  10003')]},{ps:[processes.replace('345  10001','321  10001')]},
    {sockets:header+'\n'+socket('not-listening').replace('00010000','00000000')},
    {sockets:'Permission denied'}, {sockets:header}, {sockets:table(321,345)},
    {sockets:table(321)+'\ntruncated'}
  ])assert.equal((await fixture(options).read()).state,'unknown');
});

test('invalid targets and cancellation issue no commands, failures are redacted',async()=>{
  let calls=0;
  const run=async()=>{calls++;throw Error('sensitive details')};
  for(const request of [{...target,serial:''},{...target,app:'bad;name'},{...target,serial:'-d'}])
    assert.equal((await androidWebViewProbe(request,{run})).state,'unknown');
  assert.equal((await androidWebViewProbe(target,{run,signal:AbortSignal.abort()})).state,'unknown');
  assert.equal(calls,0);
  assert.deepEqual(await androidWebViewProbe(target,{run}),{state:'unknown',reason:'adb-unavailable'});
  assert.equal(calls,1);
});

test('one deadline bounds the entire probe even when a command ignores cancellation',async()=>{
  let signal;
  const run=(_bin,_args,options)=>{signal=options.signal;return new Promise(()=>{})};
  assert.deepEqual(await androidWebViewProbe(target,{run,timeoutMs:20}),{state:'unknown',reason:'timeout'});
  assert.ok(signal.aborted);
});

test('revocation stops the probe mid-command and does not issue follow-up reads',async()=>{
  const controller=new AbortController();
  let calls=0;
  const run=async()=>{
    calls++;
    controller.abort();
    return {stdout:focus};
  };
  assert.deepEqual(await androidWebViewProbe(target,{run,signal:controller.signal}),{state:'unknown',reason:'cancelled'});
  assert.equal(calls,1);
});

test('only expose provider major and debuggable on a missing listener, and omit uncertain build facts',async()=>{
  const version='  Current WebView package (name, version): (org.example.webview, 97.0.4692.98)';
  const flags='  flags=[ DEBUGGABLE OTHER ]';
  const missing={state:'not-detected',reason:'no-target-listener'};
  assert.deepEqual(await fixture({sockets:table(),version,flags}).read(),{...missing,webViewMajor:97,debuggable:true});
  assert.deepEqual(await fixture({sockets:table(),version:'no provider',flags:flags+'\n'+flags}).read(),missing);
  assert.deepEqual(await fixture({sockets:table(),flags:'flags=[ TEST ]'}).read(),{...missing,debuggable:false});
});

test('Android ps pads each column including the final one on some physical phones',async()=>{
  const padded=processes.split('\n').map(row=>row.padEnd(52)).join('\r\n');
  assert.equal((await fixture({ps:[padded],sockets:table(321)}).read()).state,'detected');
});
