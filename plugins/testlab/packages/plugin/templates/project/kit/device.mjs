import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const targets=new WeakMap();

// Device refs live for one capture. Only stable, unambiguous selectors cross
// the boundary to Test Lab or a saved Playwright case.
function fields(node) {
  const secret = node.password || node.editable || /secure|password|textfield|edittext/i.test(node.type);
  return {
    id: node.identifier || node.resourceId,
    label: secret ? undefined : node.contentDescription || node.label,
    text: secret || node.textClipped ? undefined : node.text ?? node.label,
  };
}
function visible(node) {
  return node.ref && !node.systemBar && node.visibleToUser !== false && node.visible !== false &&
    (!node.rect || (node.rect.width > 0 && node.rect.height > 0));
}
const privateValue = /(?:\+?\d[\s-]*){7,}|\S+@\S+\.\S+|(?:token|password|secret|验证码|口令|密码)\s*[:=]|^\d{4,6}$/i;
// Test Lab drives test apps with test accounts. Login, verification and
// payment screens are automated, captured and replayed like any other page.
// The check below only reports whether a screen carries such fields so a
// report can label it. It never blocks an action, a read or a screenshot.
export function sensitiveScreen(tree) {
  return !tree?.nodes?.length || !!tree.truncated || tree.nodes.some(node=>shown(node) && (
    node.password || /secure|password/i.test(node.type) ||
    /(?:^|[.:/_-])(?:otp|password|login|auth|payment|passcode|phone|verification)(?:$|[.:/_-])/i.test(node.identifier||node.resourceId) ||
    [node.label,node.contentDescription,node.text,node.value].some(v=>typeof v==='string' && (
      privateValue.test(v) || /验证码|密码|手机号|登录|支付|银行卡|口令|password|sign[ -]?in|log[ -]?in|verification code|one.time code|passcode|payment|credit card/i.test(v)
      || (node.editable && v.trim() && !node.hintShowing)
    ))
  ));
}
export function inspect(snapshot) {
  const counts = new Map();
  const nodes = snapshot.nodes.filter(visible).map(node => {
    // Typed values such as phone numbers change between runs and make poor locators.
    const choices = Object.entries(fields(node)).filter(([k,v]) => typeof v === 'string' && v.trim() && !privateValue.test(v));
    for (const [k,v] of choices) counts.set(k+'\0'+v, (counts.get(k+'\0'+v) || 0) + 1);
    return {node, choices};
  });
  const elements = [];
  for (const {node,choices} of nodes) {
    const choice = choices.find(([k,v]) => counts.get(k+'\0'+v) === 1);
    if (!choice) continue;
    const [strategy,value] = choice;
    elements.push({role:node.type || node.kind, label:choices.find(([key])=>key!=='id')?.[1] || value,
      enabled:node.enabled !== false && !blocked(snapshot,node), locator:{strategy,value}, ref:'e'+(elements.length+1)});
    if (elements.length === 200) break;
  }
  return elements;
}
function ancestors(tree,node) {
  const parents=[];
  const nodes=new Map(tree.nodes.map(n=>[n.index,n]));
  for(let p=node;Number.isInteger(p?.parentIndex);) {
    p=nodes.get(p.parentIndex);
    if(!p || parents.includes(p))break;
    parents.push(p);
  }
  return parents;
}

function blocked(tree,node) {
  // UIKit also marks disabled controls as non-hittable. Keep explicit
  // occlusion, modal, viewport and keyboard checks independent of this flag.
  if(node.interactionBlocked==='covered' || node.coveredBy)return true;
  if(node.enabled!==false && (node.hittable===false || node.userInteractionEnabled===false))return true;
  const parents=ancestors(tree,node);
  if(parents.some(p=>!shown(p)||p.interactionBlocked==='covered'||p.coveredBy) ||
     tree.nodes.some(n=>isAlert(n)&&n!==node&&!parents.includes(n)))return true;
  const band=tree.keyboard?.frame, r=node.rect;
  if(!r)return false;
  const x=r.x+r.width/2,y=r.y+r.height/2;
  if(tree.viewport && (x<0 || y<0 || x>=tree.viewport.width || y>=tree.viewport.height))return true;
  return !!(band && !node.keyboardOwned && x>=band.x && y>=band.y && x<band.x+band.width && y<band.y+band.height);
}

// Some iOS snapshots expose a button title as its own hittable target.
// Resolve that one equivalent ref up front, never by repeating a failed press.
function buttonTitle(tree,button) {
  if(!/^(?:XCUIElementType)?Button$/.test(button.type) || button.enabled!==true ||
     button.hittable!==true || !Number.isInteger(button.index) || !button.rect ||
     !button.label?.trim() || button.actions?.length || tree.visibility?.partial ||
     tree.nodes.some(isAlert))return;
  const children=tree.nodes.filter(n=>n.parentIndex===button.index);
  if(children.length!==1)return;
  const [title]=children;
  if(!/^(?:XCUIElementType)?StaticText$/.test(title.type) ||
     (title.role && !['UIButtonLabel','UILabel','StaticText'].includes(title.role)) ||
     title.label!==button.label || title.textClipped || title.pid!==button.pid ||
     title.bundleId!==button.bundleId || title.identifier || title.resourceId ||
     title.clickable || title.longClickable || title.editable || title.scrollable ||
     title.actions?.length || title.roleDescription || title.subrole ||
     title.enabled!==true || title.hittable!==true || !visible(title) || blocked(tree,title) ||
     tree.nodes.some(n=>n.parentIndex===title.index))return;
  const b=button.rect,r=title.rect;
  if(r && r.x>=b.x && r.y>=b.y && r.x+r.width<=b.x+b.width && r.y+r.height<=b.y+b.height)return title;
}

// Driver messages, hints and selectors can include page content. Translate
// only known reason codes; only a proven pre-dispatch refusal is definitive.
const actionReasons=new Map([
  ['covered_by_interactive_descendants','子元素占用了可点击区域，请核对具体操作目标'],
  ['target_covered','目标被遮挡'],
  ['target_disabled','目标已禁用'],
  ['target_not_hittable','目标当前不可点击'],
  ['target_still_moving','目标仍在移动'],
  ['ref_not_found','目标已变化'],
]);
function actionFailure(error) {
  const details=error?.details;
  const reason=actionReasons.get(details?.reason);
  if(details?.dispatched==='no')return 'ACTION_BLOCKED · '+(reason||'驱动未发送操作，请核对目标状态');
  if(reason)return 'ACTION_UNCERTAIN · '+reason+'，请核对操作结果';
}

function selector(input) {
  const item=typeof input==='string'?{strategy:'id',value:input}:input;
  if(!item||!['id','label','text'].includes(item.strategy)||typeof item.value!=='string'||!item.value.trim()||
     (item.role!==undefined&&(typeof item.role!=='string'||!item.role.trim())))throw Error('INVALID_LOCATOR · 需要明确的定位条件');
  return node=>fields(node)[item.strategy]===item.value && (!item.role||[node.type,node.role,node.kind].includes(item.role));
}

// Evaluate all alternatives in one tree. A label that points at another
// control is ambiguous even if an id candidate matched first.
function match(tree,locator) {
  const items=Array.isArray(locator)?locator:[locator];
  if(!items.length||items.length>8)throw Error('INVALID_LOCATOR · 需要 1 到 8 个定位条件');
  const matches=new Set();
  let ambiguous=false;
  for(const item of items){
    const accepts=selector(item);
    let scope;
    if(item.within!==undefined){
      const inside=selector(item.within);
      const regions=tree.nodes.filter(n=>shown(n)&&inside(n));
      if(regions.length>1)ambiguous=true;
      if(regions.length!==1)continue;
      scope=regions[0];
    }
    let row;
    if(item.sameRowAs!==undefined){
      const anchor=selector(item.sameRowAs);
      const rows=tree.nodes.filter(n=>visible(n)&&anchor(n)&&(!scope||ancestors(tree,n).includes(scope)));
      if(rows.length>1)ambiguous=true;
      if(rows.length!==1||!rows[0].rect)continue;
      row=rows[0].rect;
    }
    for(const n of tree.nodes){
      if(row && !(n.rect && Math.abs(n.rect.y+n.rect.height/2-row.y-row.height/2)<Math.min(n.rect.height,row.height)/2))continue;
      if(visible(n)&&accepts(n)&&(!scope||ancestors(tree,n).includes(scope)))matches.add(n);
    }
  }
  const node=matches.size===1&&!ambiguous?[...matches][0]:undefined;
  const status=tree.truncated||!tree.nodes.length||['unsettled','loading'].includes(tree.postGestureOutcome)?'unknown'
    :ambiguous||matches.size>1?'ambiguous':!node?'missing':blocked(tree,node)?'covered':node.enabled===false?'disabled':'ready';
  return {node,tree,status,matches:matches.size};
}

function summary({status,matches,node,tree}) {
  const state={status,matches};
  if(node)for(const key of ['enabled','selected','checked','focused']){
    if(typeof node[key]==='boolean')state[key]=node[key];
  }
  return state;
}

// Inspect several locators in the same frame without retaining actionable refs.
export function stateIn(tree,locator) {
  return summary(match(tree,locator));
}

function limit(n,min,max) {
  if(!Number.isInteger(n)||n<min||n>max)throw Error('INVALID_WAIT · 请检查超时、间隔或滚动次数');
  return n;
}

function blockedError(status) {
  const reason={unknown:'页面未稳定或快照不完整',ambiguous:'存在多个候选，请限定范围',covered:'元素被遮挡或不在可操作区域',disabled:'元素不可用',missing:'没有匹配元素'};
  return Error('LOCATOR_'+status.toUpperCase()+' · '+(reason[status]||'未满足条件'));
}

function point(snapshot, node) {
  const r = node.rect, view = snapshot.viewport || snapshot.nodes[0]?.rect;
  if (!r || !view) return;
  const p = [(r.x+r.width/2)/view.width, (r.y+r.height/2)/view.height];
  if (p.every(v=>v>=0 && v<=1)) return p;
}

// Each rule is scoped to the app and an exact alert title. Never press an
// arbitrary button merely because its text occurs elsewhere in a snapshot.
const actions = {
  paste: ['不允许粘贴','Don’t Allow Paste',"Don't Allow Paste"],
  update: ['稍后','稍后更新','以后再说','Later','Not Now'],
  notice: ['关闭','Close'],
};
// Read-only hints. Never derive consent from an alert title or a button label.
const permissions = [
  ['paste','粘贴',/粘贴|\bpaste\b/i],
  ['localNetwork','本地网络',/本地网络|(?<!无线)局域网|local network/i],
  ['network','网络访问',/无线局域网|蜂窝数据|访问互联网|连接网络|使用网络|mobile data|access the internet/i],
  ['notifications','通知',/通知|notifications?/i],
  ['location','定位',/位置|定位|\blocation\b/i],
  ['camera','相机',/相机|摄像头|拍摄|camera|take pictures/i],
  ['microphone','麦克风',/麦克风|录音|microphone|record audio/i],
  ['photos','照片和视频',/相册|照片|图库|\bphotos?\b|photo library/i],
  ['contacts','通讯录',/通讯录|联系人|contacts/i],
  ['bluetooth','蓝牙或附近设备',/蓝牙|附近的?设备|bluetooth|nearby devices/i],
  ['tracking','跟踪',/跟踪|追踪|\btrack(?:ing)?\b/i],
];
const shown=n=>n.visible!==false && n.visibleToUser!==false &&
  (!n.rect || n.rect.width>0 && n.rect.height>0);
const isAlert=n=>shown(n) && /^(?:XCUIElementType)?(?:Alert|Dialog|AlertDialog|Sheet|android\.app\.AlertDialog)$/i.test(n.type || n.role);
const controller=n=>/^(?:com\.(?:android|google\.android)\.(?:permissioncontroller|packageinstaller)):id\/(?:permission_message|permission_\w+_button)$/.test(n.resourceId || n.identifier);
export function permissionPrompt(tree) {
  const nodes=tree.nodes.filter(shown);
  const alerts=nodes.filter(isAlert);
  const managed=nodes.filter(controller);
  if (!alerts.length && !managed.length) return;
  const unknown={kind:'unknown',label:'系统授权'};
  if (alerts.length>1) return unknown;
  // Do not use text from the underlying page, editable fields or the clipboard.
  const text=n=>{const f=fields(n);return f.label || f.text || '';};
  const title=managed.length ? managed.filter(n=>/:id\/permission_message$/.test(n.resourceId || n.identifier)).map(text).join(' ') : text(alerts[0]);
  if (!managed.length && !/允许|想要|请求访问|是否同意|\ballow\b|would like to|wants to/i.test(title)) return;
  const matches=permissions.filter(([, , pattern])=>pattern.test(title));
  if(matches.length!==1) return unknown;
  const [[kind,label]]=matches;
  return {kind,label};
}

function dialogTarget(tree,rules,app) {
  const alerts=tree.nodes.filter(isAlert);
  const prompt=permissionPrompt(tree);
  if (prompt && (prompt.kind!=='paste' || tree.nodes.some(n=>shown(n)&&controller(n))))
    throw Error('DIALOG_BLOCKED · '+prompt.label+'需要确认，请核对请求方和用途');
  if (!alerts.length) return;
  const alert=alerts[0], title=alert.label || alert.contentDescription || alert.text;
  const matches=rules.filter(r=>r.app===app && r.title===title);
  const rule=matches[0];
  if (alerts.length!==1 || matches.length!==1 || !Number.isInteger(alert.index) ||
      !title?.trim() || (alert.bundleId && alert.bundleId!==app && alert.bundleId!=='com.apple.springboard') ||
      (prompt && rule.kind!=='paste') || !Object.hasOwn(actions,rule.kind) || !actions[rule.kind].includes(rule.button) ||
      (rule.kind==='paste' && !/粘贴|paste/i.test(title)) ||
      (rule.kind==='update' && !/更新|升级|update/i.test(title)))
    throw Error('DIALOG_BLOCKED · 发现未确认的弹窗，请检查后继续');
  const byIndex=new Map(tree.nodes.map(node=>[node.index,node]));
  const inside=node=>{
    const visited=new Set();
    while (Number.isInteger(node?.parentIndex) && !visited.has(node.parentIndex)) {
      visited.add(node.parentIndex);
      node=byIndex.get(node.parentIndex);
      if (node===alert) return true;
    }
    return false;
  };
  const buttons=tree.nodes.filter(n=>visible(n) && inside(n) && n.enabled!==false && n.hittable!==false &&
    /^(?:XCUIElementType|android\.widget\.)?Button$/i.test(n.type || n.role) &&
    (fields(n).label || fields(n).text)===rule.button);
  if (buttons.length!==1) throw Error('DIALOG_BLOCKED · 缺少唯一可用的弹窗按钮');
  return {rule,ref:'@'+buttons[0].ref.replace(/^@/,'')};
}

function deviceHost(stateDir) {
  const env = {...process.env};
  delete env.TESTLAB_WRITE_SOCKET;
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
    return {stateDir,host,async stop() {
      try { if (connection.started) await sdk.stopDaemon(connection,{host,clean:true}); }
      finally { await cleanup(); }
    }};
  } catch (error) { await cleanup(); throw error; }
}

// A Test Lab service that exits during an upgrade or crash leaves its device
// daemon running with no one to release the device. Only reclaim our own
// sessions, and only when the daemon's parent is gone.
const processInfo=async pid=>{
  try {
    const {stdout}=await promisify(execFile)('/bin/ps',['-o','ppid=,command=','-p',String(pid)],{timeout:5000});
    const m=stdout.trim().match(/^(\d+)\s+(.*)$/s);
    return m && {ppid:Number(m[1]),command:m[2]};
  } catch { return null; }
};
export async function reclaimOrphanedSession(sdk,error,{inspect:info=processInfo,temp=tmpdir()}={}) {
  const owner=error?.details?.owner;
  if(process.platform==='win32'||error?.code!=='DEVICE_IN_USE'||typeof owner?.stateDir!=='string'||
     !/^testlab-[0-9a-f-]{36}$/.test(owner.session??''))return false;
  let dir,daemon;
  try {
    dir=await realpath(owner.stateDir);
    if(dirname(dir)!==await realpath(temp)||!basename(dir).startsWith('tl-'))return false;
    daemon=JSON.parse(await readFile(join(dir,'daemon.json'),'utf8'));
  } catch { return false; }
  if(!Number.isInteger(daemon.pid)||daemon.pid<=1)return false;
  const proc=await info(daemon.pid);
  if(!proc||proc.ppid!==1||!/agent-device/.test(proc.command))return false;
  const host=deviceHost(dir);
  try { await sdk.createAgentDeviceClient({session:owner.session,stateDir:dir},{host}).sessions.close({noRecord:true,signal:AbortSignal.timeout(15000)}); } catch {}
  try {
    const connection=await sdk.ensureDaemon({stateDir:dir,host});
    await sdk.stopDaemon(connection,{host,clean:true});
  } catch {}
  await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  return true;
}

export async function openDevice({platform, app, activity, serial, relaunch=false, dialogs, screenshots=true, fallback, sdk}) {
  if(![true,false,'all','failures'].includes(screenshots))throw Error('无效的截图设置');
  // Capture every step by default, login and verification pages included.
  const allScreens=screenshots===true||screenshots==='all';
  const ios = platform === 'ios';
  const assigned=process.env[ios?'TESTLAB_IOS_UDID':'TESTLAB_ANDROID_SERIAL'];
  const expected=process.env[ios?'TESTLAB_IOS_APP_ID':'TESTLAB_ANDROID_APP_ID'];
  serial ||= assigned;
  const runId=process.env.TESTLAB_RUN_ID;
  if(runId && (!assigned||assigned!==serial||(expected&&expected!==app)))
    throw Error('DEVICE_SCOPE · 应用或设备与本次分配不一致');
  const iosXctestrunFile=ios&&runId&&serial===assigned&&process.env.TESTLAB_IOS_XCTESTRUN;
  if ((!ios && platform !== 'android') || !serial || !app) throw Error('请指定平台、设备和应用');
  const shared = !sdk && process.env.TESTLAB_DEVICE_STATE_DIR;
  sdk ||= await import(process.env.TESTLAB_DEVICE_SDK || 'agent-device');
  const runtime = shared ? undefined : await startRuntime(sdk);
  const stateDir = shared || runtime.stateDir;
  const host = deviceHost(stateDir);
  const options = (ms=30000) => ({noRecord:true,signal:AbortSignal.timeout(ms),...(iosXctestrunFile&&{iosXctestrunFile})});
  const target = {platform,app,...(ios ? {udid:serial} : {serial,activity})};
  const session = 'testlab-'+crypto.randomUUID();
  const sink=globalThis[Symbol.for('testlab.mobile.evidence')];
  let client, device, closing, unregister;
  function close() {
    return closing ||= (async () => {
      unregister?.();
      if(device)targets.delete(device);
      try {
        await client?.sessions.close(options(10000));
      } finally {
        await runtime?.stop();
      }
    })();
  }
  let firstSnapshot=false;
  async function open(restart) {
    const result=await client.apps.open({...target,...options(170000),snapshot:false,relaunch:restart});
    firstSnapshot=ios;
    return result;
  }
  const launch = () => open(relaunch);
  async function snapshot(ms=90000) {
    const request=options(ms);
    // XCTest can briefly lose the viewport during navigation or relaunch.
    // Retry only the read, within the original deadline. Never replay a gesture.
    for(let attempt=0;;attempt++) {
      try {
        const result=await client.capture.snapshot(request);
        firstSnapshot=false;
        return result;
      } catch (error) {
        if(request.signal.aborted)throw Error('WAIT_TIMEOUT · 读取设备页面超时',{cause:error});
        if(!ios || attempt>=4 || !error?.message?.includes('regular iOS snapshot presentation requires a valid viewport'))throw error;
        try {await delay(250*2**attempt,undefined,{signal:request.signal});}
        catch {throw Error('WAIT_TIMEOUT · 读取设备页面超时',{cause:error});}
      }
    }
  }
  // Opt in to automatic dismissal. [] means "stop on any dialog". Raw
  // snapshots and exploration never act, including during permission tests.
  async function page(policy=dialogs,deadline=Infinity) {
    const seen=new Set();
    for (;;) {
      const tree=await snapshot(Math.max(1,Math.min(90000,deadline-Date.now())));
      if(Date.now()>=deadline)throw Error('WAIT_TIMEOUT · 等待页面超时');
      if (policy===undefined) return tree;
      let target=dialogTarget(tree,policy,app);
      if (!target) return tree;
      if (seen.has(target.rule) || seen.size>=3) throw Error('DIALOG_BLOCKED · 弹窗未消失或连续弹窗过多');
      if(allScreens&&sink?.dialog) {
        await sink.dialog();
        // The image may take time. Discard the old ref and revalidate the exact rule.
        if(Date.now()>=deadline)throw Error('WAIT_TIMEOUT · 等待页面超时');
        const current=await snapshot(Math.max(1,Math.min(90000,deadline-Date.now())));
        const fresh=dialogTarget(current,policy,app);
        if(!fresh)return current;
        if(fresh.rule!==target.rule||Date.now()>=deadline)throw Error('DIALOG_BLOCKED · 弹窗状态已变化');
        target=fresh;
      }
      seen.add(target.rule);
      await client.interactions.press({ref:target.ref,...options(Math.max(1,Math.min(30000,deadline-Date.now())))});
      await delay(Math.max(0,Math.min(300,deadline-Date.now())));
    }
  }
  async function returnTo(locator,{back=0,navigate,restart=false}={}) {
    if (!Number.isInteger(back) || back<0 || back>5) throw Error('返回次数必须是 0 到 5');
    const reached=async()=>{
      const result=match(await page(dialogs??[]),locator);
      if(['ambiguous','covered'].includes(result.status)||result.tree.truncated)throw blockedError(result.status);
      return !!result.node;
    };
    if (await reached()) return 'current';
    for (let i=0;i<back;i++) {
      await client.command.back(options());
      await delay(400);
      if (await reached()) return 'back';
    }
    if (navigate) {
      await navigate();
      if (await reached()) return 'navigate';
    }
    if (restart===true) {
      await open(true);
      await locate(locator);
      return 'restart';
    }
    throw Error('NAVIGATION_BLOCKED · 未到达目标页面，未重启应用');
  }
  async function poll(observe,{timeoutMs=firstSnapshot?45000:15000,intervalMs=250,stableMs=0}={}) {
    const end=Date.now()+limit(timeoutMs,1,120000);
    limit(intervalMs,10,10000);
    limit(stableMs,0,timeoutMs);
    let previous,since,last;
    do {
      last=await observe(end);
      const now=Date.now();
      if(last.ok && now<=end){
        if(previous!==last.key || since===undefined)since=now;
        if(now-since>=stableMs)return last.value;
        previous=last.key;
      } else since=undefined;
      if(now>=end)break;
      const remaining=last.ok && since!==undefined ? stableMs-(now-since) : intervalMs;
      await delay(Math.min(end-now,intervalMs,remaining));
    }while(Date.now()<end);
    if(last?.status && last.status!=='ready')throw blockedError(last.status);
    throw Error('WAIT_TIMEOUT · 目标状态未稳定');
  }
  function locate(locator, wait=true, enabled=false, timing) {
    return poll(async end=>{
      const found=match(await page(dialogs,end),locator);
      const {node,status}=found;
      if(status==='ambiguous' || (enabled && status==='covered')){
        if(wait)throw blockedError(status);
      }
      const ok=status==='ready'||(!enabled&&status==='disabled');
      // Compare stable properties, never device refs from another capture.
      const key=node&&JSON.stringify([fields(node),node.rect,node.selected,node.checked,status]);
      return {ok:ok||!wait,key,status,value:ok?found:undefined};
    },timing);
  }
  const waitPage=(check,{stopWhen,...timing}={})=>poll(async end=>{
    const tree=await page(dialogs,end);
    const ready=!tree.truncated&&tree.nodes.length&&!['unsettled','loading'].includes(tree.postGestureOutcome);
    if(!ready)return {ok:false};
    let timer;
    try {
      const timeout=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('WAIT_TIMEOUT · 等待状态超时')),Math.max(1,end-Date.now()));
      });
      const inspect=async()=>{
        if(stopWhen?.(tree)===true)throw Error('WAIT_BLOCKED · 页面已进入指定的终止状态');
        return await check(tree)===true;
      };
      const ok=await Promise.race([inspect(),timeout]);
      return {ok,value:tree};
    } finally {clearTimeout(timer);}
  },timing);
  async function waitUntil(check,timing) {
    await waitPage(check,timing);
    return true;
  }
  // The caller explicitly identifies both the destination and safe origins.
  // A loading or unrelated page never triggers navigation or a blind retry.
  async function ensurePage(check,{from,navigate,...timing}={}) {
    if(!navigate)return waitPage(check,timing);
    if(typeof from!=='function'||typeof navigate!=='function')throw Error('PAGE_ROUTE · 需要出发页面条件和导航方法');
    let destination=false;
    const tree=await waitPage(t=>{
      destination=check(t);
      const origin=destination===false?from(t):false;
      if(typeof destination!=='boolean'||typeof origin!=='boolean')throw Error('PAGE_ROUTE · 页面条件应同步返回布尔值');
      return destination||origin;
    },timing);
    if(destination)return tree;
    await navigate(tree);
    return waitPage(check,timing);
  }
  async function scrollTo(locator,{direction='down',maxScrolls=5,...timing}={}) {
    if(!['up','down','left','right'].includes(direction))throw Error('INVALID_SCROLL · 滚动方向无效');
    limit(maxScrolls,0,30);
    let passes=0,previous;
    return poll(async end=>{
      const tree=await page(dialogs??[],end);
      const {status,node}=match(tree,locator);
      if(status==='ambiguous'||status==='covered')throw blockedError(status);
      if(status==='ready'||status==='disabled')return {ok:true,key:JSON.stringify([fields(node),node.rect]),value:node};
      if(status==='unknown')return {ok:false,status};
      if(passes>=maxScrolls)throw blockedError(status);
      const key=JSON.stringify(tree.nodes.filter(visible).map(n=>[fields(n),n.rect]));
      if(key===previous||tree.postGestureOutcome==='no-effect')throw Error('SCROLL_STOPPED · 页面没有变化');
      previous=key;
      passes++;
      await client.interactions.scroll({direction,...options(Math.max(1,end-Date.now()))});
      return {ok:false,status};
    },timing);
  }
  async function screenshot(ms=30000) {
    // Only an explicit screenshots:false or lab.sensitive() block in the test skips capture.
    if(!screenshots||sink?.blocked?.())throw Error('SENSITIVE_SCREEN · 用例关闭了当前画面的截图');
    const path=join(stateDir,session+'-'+crypto.randomUUID()+'.png');
    try {
      await client.capture.screenshot({path,...options(ms)});
      return await readFile(path);
    } finally {await rm(path,{force:true});}
  }
  // An optional project-local reader returns a count or flag, never an
  // actionable locator. Never pass pixels or the raw tree to a reporter.
  async function readFallback(source) {
    if(!['webview','ocr'].includes(source)||typeof fallback?.[source]!=='function')
      throw Error('FALLBACK_UNAVAILABLE · 未配置对应的本地观察器');
    const image=source==='ocr'?await screenshot():undefined;
    try {
      const value=await fallback[source]({platform,app,image});
      if(typeof value!=='boolean'&&!Number.isSafeInteger(value))throw Error();
      return value;
    } catch {throw Error('FALLBACK_INCONCLUSIVE · 辅助读取未取得可验证的状态');}
    finally{image?.fill(0);}
  }
  async function act(action, locator, text, wait=true) {
    if(!['tap','type','clear'].includes(action))throw Error('INVALID_ACTION · 无效设备动作');
    const match = await locate(locator,wait,true);
    if (!match) return {outcome:'stale'};
    const {node,tree} = match;
    const prompt=permissionPrompt(tree);
    const target=ios&&action==='tap'&&!prompt ? buttonTitle(tree,node)??node : node;
    const ref = '@'+target.ref.replace(/^@/,'');
    const position = action==='tap' ? point(tree,target) : undefined;
    // Retry only observations. A failed mutation may already have reached the app.
    try {
      if (action==='tap') await client.interactions.press({ref,...options()});
      else await client.interactions.fill({ref,text,textStdin:true,...options()});
      return {outcome:'done',...(prompt&&{permission:prompt.kind}),point:position};
    } catch (error) {
      const reason=actionFailure(error);
      if (wait) throw Error(reason??'ACTION_UNCERTAIN · 设备操作结果不确定，请核对现场');
      return {outcome:'unknown',...(reason&&{reason}),point:position};
    }
  }
  try {
    client = sdk.createAgentDeviceClient({session,stateDir},{host});
    try {await launch();}
    catch(error){
      let failure=error;
      if(await reclaimOrphanedSession(sdk,error)){
        try {await launch(); failure=null;} catch(retry){failure=retry;}
      }
      if(failure)throw Error('APP_LAUNCH_FAILED · '+failure.message,{cause:failure});
    }
    device={
      snapshot:()=>snapshot(),permissionPrompt:async()=>permissionPrompt(await snapshot()),page:()=>page(),returnTo,act,close,launch,
      terminate:()=>client.apps.close({app,...options()}),
      tap:locator=>act('tap',locator),
      fill:(locator,text)=>act('type',locator,text),
      clear:locator=>act('clear',locator,''),
      dismissKeyboard:()=>client.command.keyboard({action:'dismiss',...options()}),
      async scroll(direction='down') {
        if(!['up','down','left','right'].includes(direction))throw Error('INVALID_SCROLL · 滚动方向无效');
        await client.interactions.scroll({direction,...options()});
        return {outcome:'done'};
      },
      async back() {await client.command.back(options());return {outcome:'done'};},
      async waitFor(locator,timing) {const {node}=await locate(locator,true,false,timing);return node;},
      async isVisible(locator) {return !!await locate(locator,false);},
      waitUntil,waitPage,ensurePage,scrollTo,readFallback,
      async state(locator) {return summary(match(await snapshot(),locator));},
      screenshot:()=>screenshot(),
    };
    if(runId&&serial===assigned)targets.set(device,{runId,platform,serial,app});
    if(sink){
      unregister=sink.register(()=>screenshot(5000),allScreens?'all':screenshots);
      for(const [key,label] of Object.entries({tap:'点击',fill:'输入',clear:'清空',waitFor:'等待元素',waitUntil:'等待状态',waitPage:'等待页面',ensurePage:'核对页面',scrollTo:'滚动定位',readFallback:'辅助读取',returnTo:'返回页面',page:'读取页面',launch:'打开应用',terminate:'关闭应用',dismissKeyboard:'收起键盘',scroll:'滚动',back:'返回',act:'设备操作'})){
        const call=device[key];
        device[key]=async(...args)=>{
          const started=Date.now();
          try{
            const value=await call(...args);
            await sink.note(label,Date.now()-started,value?.outcome==='unknown');
            return value;
          }catch(error){await sink.note(label,Date.now()-started,true);throw error;}
        };
      }
    }
    return device;
  } catch (error) { await close().catch(()=>{}); throw error; }
}

// Only a stable test identity, never a password, phone number or session token.
export function testAccountTag(id) {
  if(typeof id!=='string'||!id.trim()||id.length>256)throw Error('WRITE_ACCOUNT · 未取得测试账号身份');
  return createHash('sha256').update('testlab-account\0').update(id.trim()).digest('hex').slice(0,16);
}

// A live, one-use connection is held until the baseline has been verified.
// Test code receives no token to reuse or serialize on the next attempt.
export function preflightTestData(device,retry,mode='write') {
  return connectGrant(device,undefined,retry,mode,true);
}
export function claimTestData(device,accountTag,retry,mode='write') {
  return connectGrant(device,accountTag,retry,mode,false);
}
async function connectGrant(device,accountTag,retry,mode,probe) {
  const target=targets.get(device);
  const path=process.env.TESTLAB_WRITE_SOCKET;
  const reasons=new Map([
    ['expired\n','WRITE_SCOPE_EXPIRED · 已超过本次写入时限，先核对运行状态'],
    ['target\n','WRITE_TARGET · 请核对设备、应用、环境、运行和操作模式'],
    ['identity\n','WRITE_ACCOUNT · 当前设备登录账号与本次绑定不一致'],
    ['busy\n','WRITE_BUSY · 账号或数据被占用或尚未恢复'],
  ]);
  const denied=line=>Error('WRITE_NOT_AUTHORIZED · '+(reasons.get(line)??'当前运行、设备、账号或尝试没有有效授权'));
  if(!target||!path||retry!==0||target.runId!==process.env.TESTLAB_RUN_ID)throw denied();
  const socket=createConnection(path);
  socket.setEncoding('utf8');
  socket.on('error',()=>socket.destroy());
  const exchange=(message,expected)=>new Promise((resolve,reject)=>{
    let line='';
    const timeout=setTimeout(()=>socket.destroy(),5000);
    const finish=ok=>{
      clearTimeout(timeout);
      socket.off('data',receive);
      socket.off('close',broken);
      if(ok)resolve();
      else {socket.destroy();reject(denied(line));}
    };
    const broken=()=>finish(false);
    const receive=chunk=>{
      line+=chunk;
      if(line.includes('\n')||line.length>64)finish(line===expected+'\n');
    };
    if(socket.destroyed)return broken();
    socket.once('close',broken);
    socket.on('data',receive);
    socket.write(JSON.stringify(message)+'\n');
  });
  const context={...target,environment:process.env.TESTLAB_ENV,retry,mode};
  if(probe) {
    try {await exchange({...context,op:'preflight'},'available');}
    finally {socket.destroy();}
    return;
  }
  await exchange({...context,accountTag},'authorized');
  return {
    active:()=>targets.has(device)&&!socket.destroyed,
    begin:()=>exchange({op:'begin'},'begin'),
    async finish(verified){
      try {await exchange({outcome:verified?'verified':'unverified'},'closed');}
      finally {socket.destroy();}
    },
  };
}

// The report has a 2 MiB attachment budget. Transform the exact, already
// screened frame; capturing again could show an unrelated or sensitive page.
export async function reportImage(body) {
  const max=2*1024*1024;
  if(!Buffer.isBuffer(body))return;
  if(body.length<=max)return body;
  const png=body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const jpeg=data=>data[0]===0xff&&data[1]===0xd8&&data[2]===0xff;
  if(!png&&!jpeg(body))return;
  let dir;
  try {
    const {writeFile}=await import('node:fs/promises');
    const {execFile}=await import('node:child_process');
    const {promisify}=await import('node:util');
    dir=await mkdtemp(join(tmpdir(),'tl-image-'));
    const input=join(dir,png?'original.png':'original.jpg'),output=join(dir,'report.jpg');
    await writeFile(input,body,{mode:0o600,flag:'wx'});
    const signal=AbortSignal.timeout(4000);
    for(const [edge,quality] of [[0,90],[1920,86],[1440,82]]){
      const resize=edge?['-Z',String(edge)]:[];
      if(process.platform==='darwin')await promisify(execFile)('/usr/bin/sips',[...resize,'-s','format','jpeg','-s','formatOptions',String(quality),
        input,'--out',output],{signal,env:{TMPDIR:dir},maxBuffer:65536});
      else await promisify(execFile)('magick',[input,...(edge?['-resize',edge+'x'+edge+'>']:[]),'-quality',String(quality),output],
        {cwd:dir,signal,maxBuffer:65536});
      const result=await readFile(output);
      if(result.length<=max&&jpeg(result))return result;
    }
  } catch {return undefined;}
  finally {if(dir)await rm(dir,{recursive:true,force:true,maxRetries:2});}
}
