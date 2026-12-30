import {ensureAndroidScreen} from './android-screen.mjs';
import {trackApp,requireInstalled,discoverDevices} from './readiness.mjs';
import {mutation} from './writer.mjs';
import {deviceModule} from './agent-device.mjs';
import {iosDriver} from './ios-driver.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openDevice, scene, inspect, nativeObservation, permissionPrompt, webViewAppMatches } from '../templates/project/kit/device.mjs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {exploreWebView,inspectionAdvice} from './webview.mjs';
import { lockDevice } from './device-lock.mjs';

const exec=promisify(execFile);
const TTL=600000;
const live=new Map();
export function exploring(service, platform, id){return [...live.values()].find(s=>s.service===service && s.platform===platform && [s.serial,s.device].includes(id));}
export function screenPreview(id){const s=live.get(id);return s?.state==='active'&&s.snapshotId?s.image:undefined;}
export function hasExploration(service){return [...live.values()].some(s=>s.service===service);}
async function capturePreview(s) {
  const dir = await mkdtemp(join(tmpdir(),'testlab-explore-'));
  try {
    const png = await s.driver.screenshot();
    if (png.length>15e6 || png.length<24 || png.toString('ascii',1,4)!=='PNG') throw Error('截图格式或大小无效');
    const input=join(dir,'shot.png'),output=join(dir,'small.jpg');
    s.screenSize=[png.readUInt32BE(16),png.readUInt32BE(20)];
    await writeFile(input,png);
    if(process.platform==='darwin')
      await exec('/usr/bin/sips',['-Z','840','-s','format','jpeg',input,'--out',output],{timeout:6000});
    else
      await exec('magick',[input,'-resize','840x840>','-quality','85',output],{cwd:dir,timeout:6000});
    return (await readFile(output)).toString('base64');
  } finally { await rm(dir,{recursive:true,force:true}); }
}
// Names and device frame the host shows as they are. Computed on read so older records get them too.
function presented(data) {
  const short = data.deviceName?.replace(/^Test Lab · /, '');
  const deviceLabel = short && short !== data.deviceName ? short.replace(/ · [0-9a-f]{6}$/i, '') : data.deviceName;
  const appLabel = data.appName || ({'com.apple.Preferences':'设置','com.android.settings':'设置'})[data.app] || data.app?.split('.').pop();
  const generation = Number(deviceLabel?.match(/^iPhone (\d+)/)?.[1]);
  const island = data.platform === 'ios' && (deviceLabel?.startsWith('iPhone 14 Pro') || generation >= 15 && !deviceLabel.includes('16e'));
  return {...data, purpose:'explore', deviceLabel, appLabel, frame: island ? 'island' : 'plain', savedIn: 'testlabd'};
}

// Keep login detection generic and intentionally discard page text.  The
// result is a safe precondition hint for the Agent, never a credential or a
// page dump.  Apps can use different labels, so match the common login and
// verification terms across platforms.
export function manualPrecondition(tree) {
  const values = (tree?.nodes ?? []).flatMap(node => [node?.label, node?.text, node?.value])
    .filter(value => typeof value === 'string' && value.trim())
    .join(' ');
  if (!values || /退出登录|注销|sign\s*out|log\s*out/i.test(values)) return;
  const login = /登录|登陆|sign\s*in|log\s*in/i.test(values);
  const challenge = /手机号|验证码|密码|verification\s*code|one[- ]time\s*code|password/i.test(values);
  if (!login || !challenge) return;
  return {
    kind: 'login',
    status: 'required',
    message: '当前应用未登录。用户已提供测试账号时直接用 explore_act 在设备上输入并登录，只询问缺少的登录信息。',
  };
}
function save(s) {
  const {id, device, deviceName, platform, app, appName, started, expires, ended, state,
    launch, observation, screenSize, actions, image, findings, nextRun} = s;
  const data = {sessionId:id, scope:s.scope, device, deviceName, platform, app, appName, started, expires,
    ended, state, launch, observation, screenSize, actions, image, findings, nextRun};
  mutation(s.service.db, 'explore').run(id, JSON.stringify(data));
  return presented(data);
}

export function describeSnapshot(tree){
  return {elements:inspect(tree),observation:nativeObservation(tree),
    permission:permissionPrompt(tree),precondition:manualPrecondition(tree)};
}

async function snapshot(s, record) {
  s.snapshotId=null;
  const began = Date.now();
  const tree = await s.driver.snapshot();
  const frame=describeSnapshot(tree);
  const {elements:next,observation,permission,precondition}=frame;
  // Finish the bounded read before an error can release the device lease.
  const [preview,discovery]=await Promise.allSettled([capturePreview(s),exploreWebView(s,frame)]);
  if(preview.status==='rejected'&&!preview.reason?.message?.startsWith('SENSITIVE_SCREEN'))throw preview.reason;
  const image=preview.value,webView=discovery.value;
  const nav = tree.nodes.find(n=>n.kind==='navigation-bar');
  const page = image ? nav?.identifier || nav?.label : undefined;
  s.observation = {...observation,count:next.length, page, duration:Date.now()-began};
  if (!s.launch) {
    s.launch = {duration:s.started-s.launchStarted, count:next.length, page};
    if(image)s.appName = tree.appName || (s.platform==='ios' ? tree.nodes[0]?.label : undefined);
  }
  if (record) record.result = s.observation;
  s.snapshotId=randomUUID();
  s.scene=scene(tree);
  s.webViewBound=!!observation.webViews && !permission && !tree.visibility?.partial &&
    tree.foreground!==false && !tree.locked && webViewAppMatches(tree,s.app);
  s.elements=next;
  s.image=image;
  // Frame bytes live in the artifact store, never in the growing action list.
  // Keep only a single live preview inline for older clients.
  const owner=record?.result??(!s.launch.frameId && !s.actions.length?s.launch:null);
  if(image && owner) {
    const db=s.service.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      owner.frameId=s.snapshotId;
      mutation(db,'artifact').run(s.snapshotId,'explore:'+s.id,'image/jpeg',Buffer.from(image,'base64'),8640000000000000);
      save(s);
      db.exec('COMMIT');
    } catch(error) {
      delete owner.frameId;
      if(db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  } else save(s);
  return {purpose:'explore',sessionId:s.id,snapshotId:s.snapshotId,elements:next,observation,
    ...(webView&&{webView}), ...(permission&&{permission}), ...(precondition&&{precondition})};
}
async function stop(s) {
  if (s.closing) return s.closing;
  s.closing = (async () => {
    clearTimeout(s.timer);
    let closed=false;
    try {
      await s.driver?.close();
      closed=true;
    } finally {
      s.state=closed?'ended':'interrupted';
      s.ended=Date.now();
      s.expires=0;
      const key=s.platform+':'+s.serial;
      const queued=[...s.service.waiting].filter(([,job])=>job.deviceIds.includes(key));
      live.delete(s.id);
      s.release();
      try {
        if (queued.length) {
          s.service.dispatch();
          s.nextRun=queued.find(([id])=>s.service.active.has(id))?.[0];
        }
      } finally {
        save(s);
        s.service.changes.emit('finished');
      }
    }
  })();
  return s.closing;
}
function renew(s){clearTimeout(s.timer);s.expires=Math.min(Date.now()+TTL,s.deadline);s.timer=setTimeout(()=>{if(!s.busy)void stop(s).catch(()=>{});},Math.max(0,s.expires-Date.now()));}
function owner(s,conversation){if(conversation!==s.owner)throw Error('探索租约属于其他对话');}
async function explorationSDK(service,found) {
  const sdk=await import(deviceModule(service));
  if(found.platform!=='ios'||found.kind!=='device')return sdk;
  const driver=await (service.iosDriver??iosDriver)(found.id);
  // A physical iPhone exploration owns an isolated daemon. Releasing it
  // via startRuntime.stop drains the runner and checks device claims.
  // sessions.close would additionally terminate the foreground application.
  return {...sdk,createAgentDeviceClient:(config,deps)=>{
    const client=sdk.createAgentDeviceClient(driver.state==='matched'?
      {...config,iosXctestrunFile:driver.path}:config,deps);
    return {...client,sessions:{...client.sessions,close:async()=>{}}};
  }};
}
export async function start(service,args,conversation){
  const {platform,device,app,activity,budget={}}=args;if(!['ios','android'].includes(platform)||typeof device!=='string'||typeof app!=='string'||!/^[\w.-]{2,180}$/.test(app))throw Error('请选择设备及有效的 App 标识');
  if(activity!==undefined && (typeof activity!=='string'||!/^[\w.$-]{1,180}$/.test(activity)))throw Error('无效的 activity');
  const minutes=budget.maxMinutes??30,max=budget.maxActions??100;
  if(!Number.isInteger(minutes)||minutes<1||minutes>120||!Number.isInteger(max)||max<1||max>300)throw Error('无效探索预算');
  const {devices,issues}=await discoverDevices(service,platform);
  const found=devices.find(d=>d.platform===platform&&d.id===device);
  if(found?.state==='unauthorized')throw Error('DEVICE_UNAUTHORIZED · 请解锁手机并确认 USB 调试授权');
  if(found?.state==='no permissions')throw Error('DEVICE_PERMISSION · 请检查本机 USB 访问权限和 udev 规则');
  const registered=service.db.prepare('SELECT model FROM devices WHERE key=?').get(platform+':'+device);
  if(!registered)throw Error('未找到目标设备，请检查连接或重新添加已移除的设备');
  const model=JSON.parse(registered.model);
  if(found && model.kind!==found.kind)throw Error('DEVICE_CHANGED · 设备类型与登记不符，请重新核对');
  if(!found && issues?.some(i=>i.platform===platform))throw Error('DEVICE_CHECK_FAILED · 请先核对设备列表中的问题');
  if(found?.kind==='simulator' && found.state==='Shutdown')
    throw Error('DEVICE_OFFLINE · 模拟器尚未启动。使用 app_prepare，或 device_manage(action=start) 启动已有应用的设备');
  if(!found||!['device','Booted'].includes(found.state))throw Error('DEVICE_OFFLINE · 设备尚未就绪，请检查连接和解锁状态');
  if(typeof conversation!=='string'||!conversation.trim())throw Error('探索需要当前对话标识');
  const serial=found.serial??found.id,release=lockDevice(service,platform,serial);
  const s={id:randomUUID(),scope:service.team?.scope,service,owner:conversation,platform,device,serial,kind:model.kind,deviceName:model.name || found.name,app,release,launchStarted:Date.now(),started:Date.now(),actions:[],state:'starting',max,deadline:0};live.set(s.id,s);
  try{
    trackApp(service,conversation,platform,device,app);
    await requireInstalled(found,app,service.probeInstallation);
    const sdk = await explorationSDK(service,found);
    await keepAwake(s);
    // Exploration imports the managed SDK itself. Bind the same launcher
    // probes as the runner explicitly, or sessions.close() stops the app
    // before the next driver can inspect it. An injected screen controller
    // must also supply its own probes, never fall through to the host's adb.
    const attach=platform==='android'&&found.kind==='device'&&!activity;
    const androidState=attach?(service.androidState??(service.ensureAndroidScreen?undefined:'adb')):undefined;
    s.driver = await openDevice({platform,serial,app,activity,sdk,projectDir:service.tests,relaunch:false,
      androidState,androidAttachOnly:attach},release);
    s.started=Date.now();
    s.deadline=s.started+minutes*60000;
    const first=await snapshot(s);
    if(Date.now()>=s.deadline)throw Error('探索租约已到期');
    s.state='active';
    renew(s);
    save(s);
    // Let a virtualized receipt reserve the phone's aspect ratio before
    // explore_status arrives. Older receipts have no hint at all.
    return {...first,screenSize:s.image?s.screenSize:null};
  } catch(e) { await stop(s); throw e; }
}
// Android may lock itself during a long exploration. Check the screen before
// every device action, the same way exploration start does, so a swipe-only
// keyguard is dismissed again and a secure one reports DEVICE_LOCKED.
export async function keepAwake(s){if(s.platform==='android')await (s.service.ensureAndroidScreen??ensureAndroidScreen)(s.serial);}
export function status(service,{sessionId,frameId}) {
  const row=service.db.prepare('SELECT body FROM explorations WHERE id=?').get(sessionId);
  if(!row)throw Error('找不到探索记录');
  const result=JSON.parse(row.body);
  if(result.scope!==service.team?.scope)throw Error('找不到探索记录');
  if(frameId!==undefined) {
    if(typeof frameId!=='string'||!frameId||result.archived||result.purged||
      ![result.launch,...result.actions.map(a=>a.result)].some(o=>o?.frameId===frameId))throw Error('找不到该步骤的截图');
    const frame=service.db.prepare('SELECT bytes FROM artifacts WHERE run=? AND id=?').get('explore:'+sessionId,frameId);
    return frame?.bytes?{body:Buffer.from(frame.bytes).toString('base64'),contentType:'image/jpeg'}:{purged:true};
  }
  if(!live.has(sessionId)&&result.state!=='ended'){result.state='interrupted';result.expires=0;}
  return presented(result);
}
export async function manage(service,{sessionId,action,snapshotId,ref,text,direction,findings,web,includeNetwork=false,observeMs=0},conversation,userGesture=false){
  const s=live.get(sessionId);
  if(!s||s.service!==service||s.scope!==service.team?.scope||s.state!=='active'||s.closing)throw Error('探索租约已结束');
  if(!userGesture||!['extend','end'].includes(action))owner(s,conversation);
  if(s.busy)throw Error('正在执行探索动作');
  if(Date.now()>=s.expires){await stop(s);throw Error('探索租约已到期');}
  s.busy=true;try{
    if(action==='end'){
      if (findings!==undefined) {
        if (!Array.isArray(findings) || findings.length>16 || findings.some(f=>typeof f!=='string'||!f.trim()||f.length>512)) throw Error('请提供最多 16 条疑点，每条 1 至 512 字');
        s.findings=findings.map(f=>f.trim());
      }
      await stop(s);return {sessionId,state:'ended'};
    }
    if(action==='extend'){s.deadline=Math.min(s.started+120*60000,Math.max(s.deadline,Date.now()+TTL));renew(s);save(s);return {sessionId,expires:s.expires};}
    const current=()=>{
      const remaining=s.expires-Date.now();
      if(remaining<=0)throw Error('探索租约已到期');
      if(s.scope!==service.team?.scope||s.closing)throw Error('探索租约已结束');
      return remaining;
    };
    const fresh=snapshotId&&snapshotId===s.snapshotId;
    if(action==='sampleWebView'||action==='inspectWebView'){
      // The kit checks samePage before and after each capture. Consume the
      // frame even on failure, never wake the phone or refresh it implicitly.
      const result={purpose:'explore',sessionId};
      if(!fresh)return {...result,outcome:'stale'};
      s.snapshotId=null;
      const inspect=action==='inspectWebView';
      if(!s.scene||!s.webViewBound)return inspect?{...result,webViewTarget:{channel:'none',status:'unbound'}}:
        {...result,webViewSample:{status:'unbound',samples:0,whiteSamples:0,spanMs:0}};
      const check={
        samePage:tree=>{current();return s.scene===scene(tree)&&webViewAppMatches(tree,s.app);},
        timeoutMs:Math.min(30000,current()),
      };
      const evidence=inspect?{webViewTarget:await s.driver.hybrid({...check,action:'inspect',web,includeNetwork,observeMs})}:
        {webViewSample:await s.driver.sampleWebView(check)};
      current();
      const next=inspect&&inspectionAdvice(evidence.webViewTarget);
      return {...result,...evidence,...(next&&{next})};
    }
    if(action!=='snapshot'&&!fresh)return {outcome:'stale',...await snapshot(s)};
    await keepAwake(s);
    if(action==='snapshot')return await snapshot(s);
    if(s.actions.length>=s.max)throw Error('探索已达到动作上限');
    const navigation=action==='scroll'||action==='back';
    const item=s.elements.find(e=>e.ref===ref);
    if(!navigation&&(!item?.enabled||!['tap','clear','type'].includes(action)))throw Error('元素或动作不可用');
    if(action==='type'&&(typeof text!=='string'||text.length>4096))throw Error('输入超过限制');
    if(action==='scroll'&&direction!==undefined&&!['up','down','left','right'].includes(direction))throw Error('direction 只能是 up、down、left 或 right');
    const before=Date.now();
    const record={action,outcome:'unknown',duration:0};
    if(action==='back')record.label='系统返回';
    else if(action==='scroll'){
      record.direction=direction??'down';
      record.label=({up:'向上',down:'向下',left:'向左',right:'向右'})[record.direction];
    }else Object.assign(record,{label:item.label,locator:item.locator});
    s.snapshotId=null;
    const accept=tree=>{
      current();
      if(!s.scene||s.scene!==scene(tree))return false;
      // A crash between dispatch and acknowledgement must not turn this
      // gesture into a replayable step. Never store input text.
      s.actions.push(record);
      save(s);
      current();
      return true;
    };
    let result;
    if(navigation){
      if(!accept(await s.driver.snapshot()))return {outcome:'stale',...await snapshot(s)};
      try {result=action==='scroll'?await s.driver.scroll(record.direction):await s.driver.back();}
      catch {result={outcome:'unknown'};}
    }else{
      result=await s.driver.act(action,item.locator,action==='type'?text:'',false,accept);
      if(result.outcome==='stale')return {outcome:'stale',...await snapshot(s)};
    }
    Object.assign(record,result,{duration:Date.now()-before});
    if(Date.now()<s.expires)renew(s);
    save(s);
    return {outcome:record.outcome,...(record.reason&&{reason:record.reason}),...await snapshot(s,record)};
  }finally{s.busy=false;if(!s.closing&&Date.now()>=s.expires)await stop(s);}
}
export function draft(service,args) {
  const trace=status(service,args);
  if(trace.archived)throw Error("详细记录已清理，无法导出草稿");
  let input=0;
  const lines=[];
  for (const {action,locator,direction,outcome,permission} of trace.actions) {
    if (permission) {
      // A granted permission may not ask again. Let the dialogs rule handle it.
      lines.push('  // 系统授权弹窗交给 openDevice 的 dialogs 规则处理，重跑时可能不再出现。');
      continue;
    }
    if (outcome!=='done') {
      lines.push('  // 动作结果不确定，核对现场后再继续。');
      break;
    }
    if (action==='scroll') { lines.push('  await device.scroll('+JSON.stringify(direction??'down')+');'); continue; }
    if (action==='back') { lines.push('  await device.back();'); continue; }
    const method=action==='type'?'fill':action;
    const value=action==='type'?', inputs['+(input++)+']':'';
    lines.push('  await device.'+method+'('+JSON.stringify(locator)+value+');');
  }
  const code=["import type { Device } from '@dolina/testlab';",'',
    'export async function replay(device: Device, inputs: string[] = []) {',
    ...(input?['  if (inputs.length < '+input+') throw Error("请提供回放所需的输入");']:[]),
    ...lines,'}',''].join('\n');
  return {sessionId:trace.sessionId,fileName:'探索草稿.spec.ts',code,
    review:'轨迹只代表本次现场。保存用例前，保留业务指定的目标，其余从实际可用数据中选取并绑定身份。换账号、顺序和历史记录复核。'};
}
