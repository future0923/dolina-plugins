import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Device refs live for one capture. Only stable, unambiguous selectors cross
// the boundary to Test Lab or a saved Playwright case.
function fields(node) {
  const secret = node.password || node.editable || /secure|password|textfield|edittext/i.test(node.type);
  return {
    id: node.identifier || node.resourceId,
    label: secret ? undefined : node.contentDescription || node.label,
    text: secret ? undefined : node.text,
  };
}
function visible(node) {
  return node.ref && !node.systemBar && node.visibleToUser !== false && node.visible !== false &&
    (!node.rect || (node.rect.width > 0 && node.rect.height > 0));
}
export function inspect(snapshot) {
  const counts = new Map();
  const nodes = snapshot.nodes.filter(visible).map(node => {
    const choices = Object.entries(fields(node)).filter(([,v]) => typeof v === 'string' && v.trim());
    for (const [k,v] of choices) counts.set(k+'\0'+v, (counts.get(k+'\0'+v) || 0) + 1);
    return {node, choices};
  });
  const elements = [];
  for (const {node,choices} of nodes) {
    const choice = choices.find(([k,v]) => counts.get(k+'\0'+v) === 1);
    if (!choice) continue;
    const [strategy,value] = choice;
    elements.push({role:node.type || node.kind, label:fields(node).label || fields(node).text || value,
      enabled:node.enabled !== false, locator:{strategy,value}, ref:'e'+(elements.length+1)});
    if (elements.length === 200) break;
  }
  return elements;
}
function resolve(snapshot, locator) {
  const {strategy,value} = typeof locator === 'string' ? {strategy:'id',value:locator} : locator;
  const matches = snapshot.nodes.filter(n => visible(n) && fields(n)[strategy] === value);
  return matches.length === 1 ? matches[0] : undefined;
}
function point(snapshot, node) {
  const r = node.rect, view = snapshot.viewport || snapshot.nodes[0]?.rect;
  if (!r || !view) return;
  const p = [(r.x+r.width/2)/view.width, (r.y+r.height/2)/view.height];
  if (p.every(v=>v>=0 && v<=1)) return p;
}

function deviceHost(stateDir) {
  const env = {...process.env};
  for (const k in env) if (/^(AGENT_DEVICE_|NODE_OPTIONS$|NODE_PATH$)/i.test(k)) delete env[k];
  const android = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(homedir(),'Library','Android','sdk');
  env.PATH = [dirname(process.execPath),join(android,'platform-tools'),join(android,'emulator'),env.PATH].filter(Boolean).join(delimiter);
  return {env,cwd:stateDir};
}

// Test Lab owns this daemon for the lifetime of a mobile run. Keeping ownership
// outside Playwright lets us release the device even after a worker is killed.
export async function startRuntime(sdk) {
  const stateDir = await mkdtemp(join(tmpdir(),'tl-'));
  const host = deviceHost(stateDir);
  const cleanup = () => rm(stateDir,{recursive:true,force:true,maxRetries:3});
  try {
    const connection = await sdk.ensureDaemon({stateDir,host});
    return {stateDir,async stop() {
      try { if (connection.started) await sdk.stopDaemon(connection,{host,clean:true}); }
      finally { await cleanup(); }
    }};
  } catch (error) { await cleanup(); throw error; }
}

export async function openDevice({platform, app, activity, serial, relaunch=true, sdk}) {
  const ios = platform === 'ios';
  serial ||= process.env[ios ? 'TESTLAB_IOS_UDID' : 'TESTLAB_ANDROID_SERIAL'];
  if ((!ios && platform !== 'android') || !serial || !app) throw Error('请指定平台、设备和应用');
  const shared = !sdk && process.env.TESTLAB_DEVICE_STATE_DIR;
  sdk ||= await import(process.env.TESTLAB_DEVICE_SDK || 'agent-device');
  const runtime = shared ? undefined : await startRuntime(sdk);
  const stateDir = shared || runtime.stateDir;
  const host = deviceHost(stateDir);
  const options = (ms=30000) => ({noRecord:true,signal:AbortSignal.timeout(ms)});
  const target = {platform,app,...(ios ? {udid:serial} : {serial,activity})};
  const session = 'testlab-'+crypto.randomUUID();
  let client, closing;
  function close() {
    return closing ||= (async () => {
      try {
        await client?.sessions.close(options(10000));
      } finally {
        await runtime?.stop();
      }
    })();
  }
  const launch = () => client.apps.open({...target,...options(170000),snapshot:false,relaunch});
  const snapshot = () => client.capture.snapshot(options(90000));
  async function locate(locator, wait=true, enabled=false) {
    const until = Date.now()+15000;
    do {
      const tree = await snapshot();
      const node = resolve(tree,locator);
      if (node && (!enabled || node.enabled !== false)) return {node,tree};
      if (!wait) return;
      await delay(250);
    } while (Date.now()<until);
    throw Error('找不到唯一可用元素 '+JSON.stringify(locator));
  }
  async function act(action, locator, text, wait=true) {
    const match = await locate(locator,wait,true);
    if (!match) return {outcome:'stale'};
    const {node,tree} = match;
    const ref = '@'+node.ref.replace(/^@/,'');
    const position = action==='tap' ? point(tree,node) : undefined;
    // Retry only observations. A failed mutation may already have reached the app.
    try {
      if (action==='tap') await client.interactions.press({ref,...options()});
      else await client.interactions.fill({ref,text,textStdin:true,...options()});
      return {outcome:'done',point:position};
    } catch (error) {
      if (wait) throw error;
      return {outcome:'unknown',point:position};
    }
  }
  try {
    client = sdk.createAgentDeviceClient({session,stateDir},{host});
    await launch();
    return {
      snapshot,act,close,launch,
      terminate:()=>client.apps.close({app,...options()}),
      tap:locator=>act('tap',locator),
      fill:(locator,text)=>act('type',locator,text),
      clear:locator=>act('clear',locator,''),
      dismissKeyboard:()=>client.command.keyboard({action:'dismiss',...options()}),
      async waitFor(locator) { const {node}=await locate(locator); return node; },
      async isVisible(locator) { return !!await locate(locator,false); },
      async screenshot() {
        const path = join(stateDir,session+'.png');
        try {
          await client.capture.screenshot({path,...options()});
          return await readFile(path);
        } finally { await rm(path,{force:true}); }
      },
    };
  } catch (error) { await close().catch(()=>{}); throw error; }
}
