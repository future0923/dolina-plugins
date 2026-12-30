// Loaded only in a Playwright worker after the service verified a physical
// iPhone. Existing project kits already import TESTLAB_DEVICE_SDK. Keep their
// audit IDs independent while borrowing exactly one preflight session.
import {openSync,closeSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';

const {TESTLAB_HANDOFF_SDK:entry,TESTLAB_IOS_SESSION:session,
  TESTLAB_DEVICE_STATE_DIR:stateDir,TESTLAB_IOS_UDID:udid,TESTLAB_IOS_APP_ID:app}=process.env;
const sdk=entry&&await import(entry);

export function createAgentDeviceClient(config,deps){
  if(!sdk||!stateDir||config.stateDir!==stateDir||!udid||!app||!/^testlab-[\da-f-]{36}$/.test(session))
    throw Error('DEVICE_SCOPE · 无法确认预检会话归属');
  const original=sdk.createAgentDeviceClient(config,deps);
  let current=original,borrowed=false,terminated=false,closed=false,android=false;
  const lock=join(stateDir,'iphone-worker.lock');
  async function open(options){
    if(closed)throw Error('DEVICE_CLOSED · 已释放设备');
    if(options.platform==='android'&&!borrowed){
      android=true;
      return original.apps.open(options);
    }
    if(android||options.platform!=='ios'||options.udid!==udid||options.app!==app)
      throw Error('DEVICE_SCOPE · 设备或应用与预检不符');
    if(!borrowed){
      // Covers concurrent workers as well as two clients in one process.
      // An interrupted worker leaves this run fenced until daemon teardown.
      try{closeSync(openSync(lock,'wx',0o600));}
      catch{throw Error('DEVICE_BUSY · 当前 iPhone 会话尚未释放');}
      borrowed=true;
      current=sdk.createAgentDeviceClient({...config,session},deps);
    }
    if(terminated||options.relaunch===true){
      const result=await current.apps.open(options);
      terminated=false;
      return result;
    }
    const {signal,noRecord,iosXctestrunFile}=options;
    const state=await current.command.appState({signal,noRecord,iosXctestrunFile});
    if(state?.platform!=='ios'||state.device_udid!==udid||state.appBundleId!==app||
       state.source!=='runner'||state.state!=='runningForeground')
      throw Error('IOS_SESSION_CHANGED · 未能确认预检应用仍在原真机前台，已停止交接，未重新启动');
    return {session,appBundleId:app,attached:true};
  }
  async function close(options){
    if(closed)return;
    closed=true;
    if(borrowed)unlinkSync(lock);
    else if(android)await original.sessions.close(options);
  }
  return {...original,
    get capture(){return current.capture;},
    get command(){return current.command;},
    get interactions(){return current.interactions;},
    apps:{...original.apps,open,async close(options){
      const result=await current.apps.close(options);
      if(borrowed)terminated=true;
      return result;
    }},
    sessions:{...original.sessions,close}};
}
