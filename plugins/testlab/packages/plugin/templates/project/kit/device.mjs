import { AsyncLocalStorage } from 'node:async_hooks';
import {existsSync} from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {runHybrid} from './webview-hybrid.mjs';
import {androidSdkRoot} from './webview-android.mjs';
import {sampleRegion} from './webview-pixels.mjs';
import {summarizeFrames} from './webview-timeline.mjs';

const targets=new WeakMap();
// Permit files survive a relay crash. A disconnected write scope must not
// keep driving a device just because its stale file still exists.
const writeConnections=new WeakMap();
const navigators=new WeakMap();
const assignedDrivers=new Set();
// A second Device object in this worker must not replay an unconfirmed
// app open. Ordinary device-only reads and recovery remain available.
const pendingBindings=new Set();

// Compare the visible scene in memory. Ignore ephemeral driver refs and
// system clocks. No page values or fingerprints are stored in the trace.
// XCTest serializes geometry dictionaries in arbitrary key order. Keep all
// dimensions and any additional fields, but compare them in a stable order.
function geometry(value){
  return value&&Object.keys(value).sort().map(key=>[key,value[key]]);
}
export function scene(tree){
  if(tree.truncated||!tree.nodes.length||['unsettled','loading'].includes(tree.postGestureOutcome))return;
  const nodes=tree.nodes.filter(n=>!n.systemBar&&n.visible!==false&&n.visibleToUser!==false)
    .map(n=>[n.type,n.kind,n.identifier,n.resourceId,n.label,n.text,n.contentDescription,n.value,
      n.enabled,n.checked,n.selected,n.focused,geometry(n.rect),n.interactionBlocked]);
  if(nodes.length)return createHash('sha256').update(JSON.stringify([tree.appName,geometry(tree.viewport),nodes])).digest('hex');
}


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
// A different timestamp or a sibling changing state can change the whole
// scene. This local comparison is only a diagnostic, never a locator or proof.
function tapSite(node){
  const {label,text}=fields(node);
  const kind=node.type||node.kind;
  if(!kind||!(label||text)||!node.rect||!visible(node))return;
  return createHash('sha256').update(JSON.stringify([kind,label,text,geometry(node.rect)])).digest('hex');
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
// Only structural facts. A native WebView is not evidence that its DOM is
// accessible, that a page is blank or that an application is at fault.
const isWebView=n=>shown(n)&&[n.type,n.role,n.kind].some(value=>
  /^(?:android\.webkit\.|XCUIElementType|WK)?web-?view$/i.test(value));
export function nativeObservation(tree) {
  const state=tree.truncated?'incomplete':!tree.nodes.length?'empty':
    ['unsettled','loading'].includes(tree.postGestureOutcome)?tree.postGestureOutcome:'stable';
  const webViews=tree.nodes.filter(isWebView).length;
  return {state,webViews};
}

// agent-device may mark an otherwise usable viewport partial because a
// scrollable list continues off screen. No node or list is proven by this.
function scrollOnlyVisibility(reasons) {
  return Array.isArray(reasons)&&reasons.length>0&&reasons.every(r=>
    r==='offscreen-nodes'||r==='scroll-hidden-above'||r==='scroll-hidden-below');
}
export function canInspectViewport(tree) {
  if(!Array.isArray(tree?.nodes)||tree.foreground===false||tree.locked||
    nativeObservation(tree).state!=='stable'||tree.nodes.some(isAlert)||permissionPrompt(tree))return false;
  if(!tree.visibility?.partial)return true;
  const {width,height}=tree.viewport??{};
  return scrollOnlyVisibility(tree.visibility.reasons)&&Number.isFinite(width)&&width>0&&
    Number.isFinite(height)&&height>0;
}

// Only compare idle native routes. A stable accessibility tree alone says
// nothing about loading, another app, a WebView or a hidden tap target.
function otherApp(tree,app){
  return [tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId,
    tree.androidSnapshot?.foregroundWindowPackage].some(id=>id&&id!==app);
}
function idleRoute(tree,app,site,allowScroll=false){
  if((!allowScroll&&tree.visibility?.partial)||tree.loading||tree.busy||!canInspectViewport(tree)||otherApp(tree,app)||
    tree.nodes.some(n=>shown(n)&&(isWebView(n)||n.busy||n.loading||
      [n.type,n.role,n.kind].some(v=>/(?:progressbar|progressindicator|activityindicator)$/i.test(v)))))return false;
  if(!site)return true;
  const matches=tree.nodes.filter(n=>tapSite(n)===site);
  const node=matches[0];
  return matches.length===1&&node.enabled!==false&&!blocked(tree,node)&&!uncertainButton(tree,node);
}

export function webViewAppMatches(tree,app) {
  const ids=[tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId,...tree.nodes.filter(isWebView).flatMap(n=>[n.packageName,n.bundleId])].filter(Boolean);
  return ids.length>0&&ids.every(id=>id===app);
}

// Nested accessibility wrappers may describe one region. They do not
// identify a DOM target. Siblings or different bounds remain ambiguous.
function visualTarget(tree,app,samePage) {
  const {state}=nativeObservation(tree);
  const views=tree.nodes.filter(isWebView);
  if(!['stable','loading'].includes(state)||!views.length||views.length>8||
    tree.visibility?.partial||tree.foreground===false||tree.locked||permissionPrompt(tree))
    return {gap:'unbound'};
  if(!webViewAppMatches(tree,app)||views.some(n=>blocked(tree,n))||
    !views.some(n=>{
      const parents=ancestors(tree,n);
      return views.every(other=>other===n||parents.includes(other));
    }))return {gap:'unbound'};
  const {width:w,height:h}=tree.viewport??{};
  const {x,y,width,height}=views[0].rect??{};
  const overlaps=r=>r&&r.x<x+width&&r.y<y+height&&r.x+r.width>x&&r.y+r.height>y;
  // A native placeholder can be a sibling over the whole WebView while
  // Android still exposes the underlying node as hittable.
  const outer=views.find(n=>!ancestors(tree,n).some(isWebView));
  if(!outer||tree.nodes.some(n=>shown(n)&&overlaps(n.rect)&&(
    n.inputMethodWindow||n.systemBar||n!==outer&&n.parentIndex===outer.parentIndex
  )))return {gap:'unbound'};
  if(![x,y,width,height,w,h].every(Number.isFinite)||x<0||y<0||x+width>w||y+height>h||
    views.some(({rect:r})=>r?.x!==x||r.y!==y||r.width!==width||r.height!==height)||
    overlaps(tree.keyboard?.frame)||
    samePage(tree)!==true)return {gap:'unbound'};
  if(state==='loading')return {gap:'loading'};
  return {revision:scene(tree),rect:{x,y,width,height},aspect:w/h,region:{x:x/w,y:y/h,width:width/w,height:height/h}};
}

const webKey=value=>typeof value==='string'&&!!value.trim()&&value.length<=256;
const webIdentity=['app','page','context','frame','step'];
// A reader supplies independent, fresh bindings around its observations.
// Never forward its raw data, DOM, identifiers, errors or network details.
function webFacts(sample,expected,from,to,allowRender) {
  if(!sample)return {status:'unavailable'};
  const {before,after,dom,render,networkFailure}=sample;
  const matches=value=>webIdentity.every(key=>value?.[key]===expected[key]);
  const bound=value=>matches(value)&&value.foreground===true&&value.unique===true&&
    value.unobscured===true&&Number.isFinite(value.at);
  if(!bound(before)||!bound(after)||!webKey(before.generation)||before.generation!==after.generation||
    before.at<from||after.at<before.at||after.at>to)return {status:'unbound'};
  const result={status:'observed',readyState:'unknown',target:'unknown',render:'unknown',
    networkFailure:'unknown',display:'unverified'};
  if(['loading','interactive','complete'].includes(dom?.readyState)) {
    result.readyState=dom.readyState;
    if(['visible','covered','hidden','missing','ambiguous'].includes(dom.target))result.target=dom.target;
  }
  const attributed=event=>matches(event)&&event.generation===before.generation&&
    Number.isFinite(event.at)&&event.at>=expected.startedAt&&event.at<=after.at;
  if(allowRender&&attributed(render)&&render.at>=before.at&&render.region===expected.region&&
    ['content','blank'].includes(render.state)){
    result.render=render.state;
    // Only a continuous foreground observation can prove a duration.
    // DOM readiness or two isolated blank snapshots cannot replace it.
    if(render.state==='blank'&&Number.isFinite(render.blankSince)&&render.blankSince>=0&&render.blankSince<=render.at){
      result.blankMs=Math.floor(render.at-Math.max(expected.startedAt,render.blankSince));
      if(expected.blankLimitMs!==undefined&&result.blankMs>=expected.blankLimitMs)result.display='blank-limit-exceeded';
    }
  }
  if(expected.includeNetwork===true&&attributed(networkFailure)&&
    ['transport','http','timeout'].includes(networkFailure.kind))result.networkFailure=networkFailure.kind;
  return result;
}

export function inspect(snapshot) {
  const settled=nativeObservation(snapshot).state==='stable';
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
      enabled:settled && node.enabled !== false && !blocked(snapshot,node) && !uncertainButton(snapshot,node), locator:{strategy,value}, ref:'e'+(elements.length+1)});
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

// A flattened accessibility tree can give a button its container's entire
// frame even when its title is clipped in the rendered app. A large frame
// alone proves nothing. Require both the inherited bounds and a displaced,
// much smaller title. Neither ref can establish a safe activation point.
function uncertainButton(tree,node) {
  if(!node.label||!node.rect)return false;
  const button=n=>/^(?:XCUIElementType)?Button$/.test(n.type);
  const title=n=>/^(?:XCUIElementType)?StaticText$/.test(n.type);
  if(!button(node)&&!title(node))return false;
  const same=(a,b)=>b&&['x','y','width','height'].every(k=>Math.abs(a[k]-b[k])<1);
  const suspect=b=>{
    const r=b.rect;
    if(!r||!Number.isInteger(b.index)||!Number.isInteger(b.parentIndex)||
       !tree.nodes.some(p=>p.index===b.parentIndex&&p!==b&&same(r,p.rect)))return false;
    return tree.nodes.some(t=>{
      if(!title(t)||t.label!==b.label||!t.rect||
         (t.parentIndex!==b.index&&t.parentIndex!==b.parentIndex)||(!button(node)&&t!==node))return false;
      const a=t.rect;
      return a.height>0&&r.height>=6*a.height&&a.width>0&&a.x>=r.x&&a.y>=r.y&&
        a.x+a.width<=r.x+r.width&&a.y+a.height<=r.y+r.height&&
        Math.abs((a.y+a.height/2)-(r.y+r.height/2))>a.height;
    });
  };
  return button(node)?suspect(node):tree.nodes.some(b=>button(b)&&b.label===node.label&&
    (b.index===node.parentIndex||b.parentIndex===node.parentIndex)&&suspect(b));
}

const blockReasons={
  occluded:'驱动报告有遮挡',interaction:'控件未开放交互',hit:'驱动报告点击测试未命中',
  ancestor:'上层容器隐藏或被遮挡',modal:'存在其他弹窗',clip:'目标中心被上层容器裁剪',
  viewport:'目标中心在视口外',keyboard:'目标中心在键盘范围内',frame:'屏幕已锁定或应用不在前台',
  anchor:'同行锚点不可见或被遮挡',geometry:'无法确认目标与视口的相交区域'
};
function blocked(tree,node) {
  if(tree.locked||tree.foreground===false)return 'frame';
  // UIKit also marks disabled controls as non-hittable. Keep explicit
  // occlusion, modal, viewport and keyboard checks independent of this flag.
  if(node.interactionBlocked==='covered' || node.coveredBy)return 'occluded';
  const parents=ancestors(tree,node);
  if(parents.some(p=>!shown(p)||p.interactionBlocked==='covered'||p.coveredBy))return 'ancestor';
  if(tree.nodes.some(n=>isAlert(n)&&n!==node&&!parents.includes(n)))return 'modal';
  if(node.enabled!==false&&node.userInteractionEnabled===false)return 'interaction';
  const hit=node.enabled!==false&&node.hittable===false?'hit':undefined;
  const band=tree.keyboard?.frame, r=node.rect;
  if(!r)return hit;
  if(![r.x,r.y,r.width,r.height].every(Number.isFinite))return 'geometry';
  const x=r.x+r.width/2,y=r.y+r.height/2;
  // Accessibility containers do not necessarily clip their descendants.
  // Only apply a non-empty parent's rectangle with an explicit clipping flag.
  if(parents.some(p=>{
    const a=p.rect;
    return a && (p.clipsToBounds===true||p.clipChildren===true) &&
      (x<a.x||y<a.y||x>=a.x+a.width||y>=a.y+a.height);
  }))return 'clip';
  if(x<0 || y<0 || (tree.viewport&&(x>=tree.viewport.width || y>=tree.viewport.height)))return 'viewport';
  if(band && !node.keyboardOwned && x>=band.x && y>=band.y && x<band.x+band.width && y<band.y+band.height)return 'keyboard';
  // A fixed bar may cover a scrolled row even if accessibility still
  // advertises the row as hittable. Controls belonging to the bar are valid.
  if(tree.nodes.some(n=>{
    const a=n.rect;
    // XCTest can report the full window as a toolbar's accessibility frame.
    // That rectangle alone cannot occlude a positively hit-tested control.
    if(a&&tree.viewport&&node.hittable===true&&!n.systemBar&&!n.inputMethodWindow&&
      /^(?:XCUIElementType)?Toolbar$/.test(n.type||n.role)&&
      a.x===0&&a.y===0&&a.width===tree.viewport.width&&a.height===tree.viewport.height)return false;
    return a&&n!==node&&shown(n)&&!parents.includes(n)&&
      (n.systemBar||n.inputMethodWindow&&!node.keyboardOwned||
        /^(?:XCUIElementType)?(?:TabBar|NavigationBar|Toolbar)$/.test(n.type||n.role))&&
      x>=a.x&&y>=a.y&&x<a.x+a.width&&y<a.y+a.height;
  }))return 'occluded';
  return hit;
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
  ['android_shell_text_unsupported','Android 当前输入通道仅支持可打印的 ASCII 文本，请核实输入框内容和可用输入方式'],
]);
function actionFailure(error) {
  const details=error?.details;
  const reason=actionReasons.get(details?.reason);
  if(details?.dispatched==='no')return 'ACTION_BLOCKED · '+(reason||'驱动未发送操作，请核对目标状态');
  if(reason)return 'ACTION_UNCERTAIN · '+reason+'，请核对操作结果';
}
function lostReceipt(error){
  if(error?.message?.startsWith('Android automation helper output could not be parsed'))return 'helper-parse';
  return requestCancelled(error)||error?.name==='AbortError'||error?.code==='ABORT_ERR'?'cancelled':'unknown';
}
// Only the SDK's explicit "no" proves non-dispatch. A missing marker
// could be a viewport read or the actual gesture. Never retain process text.
function helperFailure(error,details){
  const dispatch=details?.dispatched==='no'?'no':details?.dispatched==='unknown'?'unknown':'unspecified';
  const output=typeof details?.stdout==='string'?details.stdout.slice(0,8192):undefined;
  const reply=output===undefined?'unavailable':!output.trim()?'empty':
    /^INSTRUMENTATION_RESULT: shortMsg=Process crashed\b/m.test(output)?'crash':
    /^INSTRUMENTATION_ABORTED:/m.test(output)?'aborted':
    /^INSTRUMENTATION_FAILED:/m.test(output)?'failed':
    output.includes('...<truncated>')?'truncated':
    /^INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1\s*$/m.test(output)?'protocol':
    /^INSTRUMENTATION_RESULT:/m.test(output)?'result':'other';
  error.helper={dispatch,reply};
  const note=dispatch==='no'?'明确未派发':dispatch==='unknown'?'派发状态未知':'未提供派发状态';
  error.message+=' · '+note+' · helper='+reply;
  return error;
}
function unknownGesture(kind,reason){
  const marker=reason==='helper-parse'?' [helper-parse]':
    reason==='scroll_no_progress'?' [scroll_no_progress] 驱动未观察到内容移动':'';
  const label=kind==='tap'?'导航':kind==='refresh'?'下拉刷新':'滚动';
  return Object.assign(Error('ACTION_UNCERTAIN · '+label+'结果未确认，请先回读，勿重复操作'+marker),
    {code:'ACTION_UNCERTAIN',phase:'gesture',effect:'unverified',reason});
}

function selector(input) {
  const item=typeof input==='string'?{strategy:'id',value:input}:input;
  if(!item||Object.hasOwn(item,'rowSegment')||!['id','label','text'].includes(item.strategy)||typeof item.value!=='string'||!item.value.trim()||
     (item.role!==undefined&&(typeof item.role!=='string'||!item.role.trim())))throw Error('INVALID_LOCATOR · 需要明确的定位条件');
  return node=>fields(node)[item.strategy]===item.value && (!item.role||[node.type,node.role,node.kind].includes(item.role));
}

// A project may opt into a narrow, case-sensitive identifier variant.
// Never fold a package namespace, business text or editable value.
function identifierWords(value,strategy) {
  if(typeof value!=='string'||privateValue.test(value))return;
  const start=strategy==='id'?value.lastIndexOf('/')+1:0;
  const name=value.slice(start).trim();
  if(!/^[A-Za-z][A-Za-z0-9]*(?:(?:_| +)[A-Za-z0-9]+)+$/.test(name))return;
  return value.slice(0,start)+name.replace(/_| +/g,' ');
}

function rowOwner(tree,node){
  return ancestors(tree,node).find(p=>[p.type,p.role,p.kind].some(kind=>
    /^(?:XCUIElementType)?(?:Cell|Row|List[-_ ]?Item|TableRow)$/i.test(kind)));
}

// Two cards may share one accessibility Cell and a vertical centre. Only
// accept a complete sibling in the open horizontal gap between exact labels.
// Losing a boundary cannot establish absence or justify another route.
function segmentMatch(tree,locator){
  const {rowSegment:segment,...target}=locator;
  const only=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
    Object.keys(obj).every(k=>keys.includes(k));
  const exact=obj=>only(obj,['strategy','value','role']);
  if(!only(segment,['start','end'])||!exact(target)||!target.role||
      ![segment.start,segment.end].every(a=>exact(a)&&['label','text'].includes(a.strategy)))
    throw Error('INVALID_LOCATOR · 行内区间需要两个精确文字锚点和一个带角色的目标，不能组合其他定位方式');
  const accepts=selector(target),start=selector(segment.start),end=selector(segment.end);
  const observation=nativeObservation(tree);
  const result=(status='unknown',matches=0,node,reason='segment-geometry')=>{
    if(status==='unknown'){
      if(observation.state==='stable')observation.state='incomplete';
      observation.reason=reason;
    }
    return {tree,node,status,matches,observation,opted:true,segment:true};
  };
  const unknown=reason=>result('unknown',0,undefined,reason);
  if(observation.state!=='stable'||tree.foreground===false||tree.locked||permissionPrompt(tree))return unknown('unsafe-frame');
  // agent-device also calls a complete viewport partial when there are more
  // rows above/below it. Only a positive match with three fully observed,
  // independently hittable siblings can be established in that viewport.
  const partial=tree.visibility?.partial,reasons=tree.visibility?.reasons;
  if(partial&&(!scrollOnlyVisibility(reasons)||
      !Number.isFinite(tree.viewport?.width)||!Number.isFinite(tree.viewport?.height)))
    return unknown('partial-visibility');
  const shownNodes=tree.nodes.filter(n=>!n.systemBar&&shown(n));
  const left=shownNodes.filter(start),right=shownNodes.filter(end);
  if(left.length>1||right.length>1)return result('ambiguous');
  if(left.length!==1||right.length!==1)return unknown('anchor-missing');
  const a=left[0],b=right[0],parent=a.parentIndex;
  const uniqueIndex=index=>Number.isInteger(index)&&tree.nodes.filter(n=>n.index===index).length===1;
  const ref=n=>typeof n.ref==='string'?n.ref.replace(/^@/,''):'';
  const bound=n=>uniqueIndex(n.index)&&n.index!==parent&&/^([^@\s]+)$/.test(ref(n))&&
    tree.nodes.filter(other=>ref(other)===ref(n)).length===1;
  const valid=r=>r&&[r.x,r.y,r.width,r.height].every(Number.isFinite)&&r.width>0&&r.height>0;
  const inside=r=>r.x>=0&&r.y>=0&&(!tree.viewport||
    (r.x+r.width<=tree.viewport.width&&r.y+r.height<=tree.viewport.height));
  const aligned=(l,r)=>Math.abs(l.y+l.height/2-r.y-r.height/2)<Math.min(l.height,r.height)/2;
  if(a===b||b.parentIndex!==parent||!uniqueIndex(parent)||!shownNodes.some(n=>n.index===parent)||
     ![a,b].every(n=>bound(n)&&!n.textClipped&&valid(n.rect)&&inside(n.rect)&&
        !n.coveredBy&&n.interactionBlocked!=='covered')||
     a.rect.x+a.rect.width>=b.rect.x||!aligned(a.rect,b.rect))return result();
  const first=a.rect.x+a.rect.width,last=b.rect.x;
  const matches=[];
  for(const node of shownNodes){
    if(!accepts(node)||node.parentIndex!==parent)continue;
    const r=node.rect;
    if(!valid(r))return result();
    if(r.x>=last||r.x+r.width<=first)continue;
    if(!aligned(a.rect,r)||!aligned(b.rect,r)){
      if(r.y<Math.max(a.rect.y+a.rect.height,b.rect.y+b.rect.height)&&
         r.y+r.height>Math.min(a.rect.y,b.rect.y))return result();
      continue;
    }
    if(r.x<first||r.x+r.width>last||!inside(r))return result();
    matches.push(node);
  }
  if(matches.length>1)return result('ambiguous',matches.length);
  const [node]=matches;
  if(!node||!bound(node))return unknown('target-unbound');
  if(partial&&![a,b,node].every(n=>n.hittable===true&&!blocked(tree,n)))return unknown('partial-visibility');
  const reason=blocked(tree,node);
  if(reason){observation.reason=reason;return result('covered',1,node);}
  if(uncertainButton(tree,node))return result('unknown',1,node,'uncertain-button-bounds');
  return result(node.enabled===false?'disabled':'ready',1,node);
}

// Resolve all exact alternatives before considering a variant. In particular,
// neither a disabled nor a covered exact match can be bypassed by an alias.
function match(tree,locator) {
  const items=Array.isArray(locator)?locator:[locator];
  if(!items.length||items.length>8)throw Error('INVALID_LOCATOR · 需要 1 到 8 个定位条件');
  if(items.some(item=>item&&Object.hasOwn(item,'rowSegment'))){
    if(Array.isArray(locator))throw Error('INVALID_LOCATOR · 行内区间不能放入候选列表');
    return segmentMatch(tree,locator);
  }
  const exact=new Set(),variants=new Set();
  const opted=items.some(item=>item?.wordSeparators===true);
  // A visible control without a driver ref can still disprove uniqueness.
  // Do not skip a stronger exact match to act on its spelling variant.
  const candidate=opted ? n=>!n.systemBar&&shown(n) : visible;
  let ambiguous=false,unprovenRow=false,unboundAnchor=false;
  const hiddenAnchors=new Set();
  for(const item of items){
    const accepts=selector(item);
    const expand=item.wordSeparators===true;
    if(expand&&(!item.role||item.strategy==='text'))throw Error('INVALID_LOCATOR · 词间分隔符候选需要角色和 id 或 label');
    const words=expand&&identifierWords(item.value,item.strategy);
    let scope;
    if(item.within!==undefined){
      const inside=selector(item.within);
      const regions=tree.nodes.filter(n=>shown(n)&&inside(n));
      if(regions.length>1)ambiguous=true;
      if(regions.length!==1)continue;
      scope=regions[0];
    }
    let anchor,row,hiddenAnchor;
    if(item.sameRowAs!==undefined){
      const isAnchor=selector(item.sameRowAs);
      const rows=tree.nodes.filter(n=>candidate(n)&&isAnchor(n)&&(!scope||ancestors(tree,n).includes(scope)));
      if(rows.length>1)ambiguous=true;
      if(rows.length!==1)continue;
      anchor=rows[0];
      if(!anchor.ref){unboundAnchor=true;continue;}
      // A title need not itself be interactive. Do reject an offscreen or
      // covered title as proof that this is the intended record.
      const why=blocked(tree,anchor);
      hiddenAnchor=anchor.textClipped||why&&!['hit','interaction'].includes(why);
      row=rowOwner(tree,anchor);
      if(!row&&!anchor.rect)continue;
    }
    for(const n of tree.nodes){
      if(!candidate(n))continue;
      const precise=accepts(n);
      if(!precise&&(!words||n.password||n.editable||![n.type,n.role,n.kind].includes(item.role)||
        identifierWords(fields(n)[item.strategy],item.strategy)!==words))continue;
      if(scope&&!ancestors(tree,n).includes(scope))continue;
      if(anchor){
        if(!precise&&anchor===n)continue;
        const owner=rowOwner(tree,n);
        if(row||owner){
          if(row!==owner)continue;
        }else{
          const r=anchor.rect;
          if(!(n.rect && Math.abs(n.rect.y+n.rect.height/2-r.y-r.height/2)<Math.min(n.rect.height,r.height)/2))continue;
          // Coincident rectangles alone cannot bind a name variant to an object.
          if(!precise&&!scope)unprovenRow=true;
        }
      }
      if(hiddenAnchor)hiddenAnchors.add(n);
      (precise?exact:variants).add(n);
    }
  }
  const matches=exact.size?exact:variants;
  const node=matches.size===1&&!ambiguous?[...matches][0]:undefined;
  const observation=nativeObservation(tree);
  if(opted&&observation.state==='stable'&&(tree.visibility?.partial||tree.foreground===false||tree.locked||
    unboundAnchor||(node&&!node.ref)||(!exact.size&&unprovenRow)))observation.state='incomplete';
  const covered=node&&(hiddenAnchors.has(node)?'anchor':blocked(tree,node));
  if(covered&&observation.state==='stable')observation.reason=covered;
  if(node&&!covered&&observation.state==='stable'&&uncertainButton(tree,node)){
    observation.state='incomplete';
    observation.reason='uncertain-button-bounds';
  }
  const status=observation.state!=='stable'?'unknown'
    :ambiguous||matches.size>1?'ambiguous':!node?'missing':covered?'covered':node.enabled===false?'disabled':'ready';
  const matchedBy=opted&&node?(exact.size?'exact':'word-separators'):undefined;
  return {node,tree,status,matches:matches.size,matchedBy,observation,opted};
}

function summary({status,matches,node,matchedBy,observation}) {
  const state={status,matches};
  if(matchedBy)state.matchedBy=matchedBy;
  if(observation.webViews||observation.reason||observation.state!=='stable')state.observation=observation;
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

// Per public call, so two concurrent reads and nested project callbacks
// cannot attribute each other's activity to the wrong wait. All durations
// except helperMs are measured locally. Never retain SDK response objects.
const deviceReads=new AsyncLocalStorage();
function readMeter(){
  return {requests:0,frames:0,requestMs:0,longestMs:0,treeMs:0,conditionMs:0,intervalMs:0};
}
function measureTree(read){
  const meter=deviceReads.getStore();
  if(!meter)return read();
  const start=performance.now();
  try{return read();}finally{meter.treeMs+=performance.now()-start;}
}
function readTiming(meter){
  if(!meter?.requests)return;
  const {tapPhase,...facts}=meter;
  if(tapPhase&&facts.failure)facts.failurePhase=tapPhase;
  for(const key of Object.keys(facts))if(key.endsWith('Ms'))facts[key]=Math.round(facts[key]);
  return facts;
}
function timingText(t){
  const parts=['agent-device '+t.requests+' 次 '+t.requestMs+' ms，最长 '+t.longestMs+' ms，收到 '+t.frames+' 帧'];
  if(t.pendingRequestMs!==undefined)parts.push('请求未结束 '+t.pendingRequestMs+' ms');
  if(t.helperSamples)parts.push('手机采集 '+t.helperSamples+' 帧 '+t.helperMs+' ms（含在请求内）');
  if(t.presentationFailure)parts.push('驱动处理控件树受阻 '+t.presentationFailure);
  if(t.retry)parts.push('只读补采 1 次 '+t.retry);
  if(t.navigationRefusal)parts.push('首次导航'+actionReasons.get(t.navigationRefusal)+'，驱动确认未派发');
  const stage={before:'点击前',recheck:'导航复核时',after:'点击后'}[t.failurePhase];
  if(t.failure)parts.push((stage??'')+'读屏失败 '+t.failure);
  parts.push('本地控件树 '+t.treeMs+' ms，条件 '+t.conditionMs+' ms，轮询间隔 '+t.intervalMs+' ms');
  return parts.join(' · ');
}
// agent-device 0.22.4 reports cancellation both on explicit disconnect and
// on AbortSignal timeout. Only an identical cause ties it to our soft timer.
function requestCancelled(error){
  if(error?.code==='COMMAND_FAILED'&&error.details?.reason==='request_canceled')return true;
  return (!error?.code||error.code==='COMMAND_FAILED')&&!error?.details?.reason&&error?.message==='request canceled';
}
const readCancellations=new WeakSet();
function cancelledRead(){
  const error=Object.assign(Error('READ_CANCELLED · 读屏请求已取消，先只读核对前台与页面'),
    {code:'READ_CANCELLED',phase:'snapshot'});
  readCancellations.add(error);
  return error;
}
function cancelledGesture(error,label='操作'){
  const blocked=error?.details?.dispatched==='no';
  const code=blocked?'ACTION_BLOCKED':'ACTION_UNCERTAIN';
  const reason=label+(blocked?'请求已取消，驱动确认未发送':'请求已取消，结果未知，请先回读，勿重复操作');
  return Object.assign(Error(code+' · '+reason),{code,phase:'gesture',
    ...(blocked?{targetDispatch:'not-started'}:{effect:'unverified'})});
}
function androidTimeout(error){
  if(error?.details?.androidCaptureFailureReason==='accessibility-timeout')return 'accessibility';
  if(/^Android snapshot helper failed: adb timed out\b/i.test(error?.message)||
      /^adb timed out\b/i.test(error?.details?.androidSnapshotHelperFailureReason))return 'adb';
}

const internalTimeouts=new WeakSet();
function waitTimeout(message,options) {
  const error=Object.assign(Error('WAIT_TIMEOUT · '+message,options),{code:'WAIT_TIMEOUT'});
  internalTimeouts.add(error);
  return error;
}

function observationError(error,observation) {
  if(!observation)return error;
  if(observation.webViews)error.message+=' · 原生快照含 WebView，网页内容需另行核实';
  return Object.assign(error,{observation});
}

function blockedError(status,observation) {
  const reason={unknown:'页面未稳定或快照不完整',ambiguous:'存在多个候选，请限定范围',covered:'元素被遮挡或不在可操作区域',disabled:'元素不可用',missing:'没有匹配元素'};
  if(status==='covered'&&Object.hasOwn(blockReasons,observation?.reason))reason.covered=blockReasons[observation.reason];
  if(observation?.reason==='uncertain-button-bounds')
    reason.unknown='控件范围与标题位置不一致，不能确认可见或可点击，请核对同一步截图';
  const code='LOCATOR_'+status.toUpperCase();
  return observationError(Object.assign(Error(code+' · '+(reason[status]||'未满足条件')),{code}),observation);
}

// Tree order does not establish z-order. Two independent actions at the
// dispatch point are ambiguous even when both report themselves visible.
function overlappingAction(tree,target) {
  const r=target.rect;
  if(!r)return false;
  const x=r.x+r.width/2,y=r.y+r.height/2;
  const parents=ancestors(tree,target);
  return tree.nodes.some(n=>{
    const box=n.rect;
    const interactive=n.clickable===true||n.hittable===true&&
      /^(?:XCUIElementType)?(?:Button|Link|Switch|TabBarItem)$/.test(n.type||n.role);
    return n!==target&&interactive&&n.enabled!==false&&
      n.hittable!==false&&shown(n)&&box&&x>=box.x&&x<box.x+box.width&&
      y>=box.y&&y<box.y+box.height&&!parents.includes(n)&&
      !ancestors(tree,n).includes(target)&&!blocked(tree,n);
  });
}
function uniqueRef(tree,node){
  const ref=n=>typeof n.ref==='string'?n.ref.replace(/^@/,''):'';
  return !!ref(node)&&tree.nodes.filter(n=>ref(n)===ref(node)).length===1;
}

// XCTest can mark both directions hidden even when the vertical indicator
// reports one page. This is evidence for a gesture only, never for absence.
function singleTablePage(tree,table){
  if(!Number.isInteger(table.index)||table.hiddenContentAbove!==true||table.hiddenContentBelow!==true||
    tree.nodes.filter(n=>n.index===table.index).length!==1)return false;
  const children=tree.nodes.filter(n=>n.parentIndex===table.index);
  const label=n=>String(n.text||n.label||n.value||'').trim();
  const bars=children.filter(n=>/^(?:XCUIElementType)?Other$/.test(n.type)&&
    /^(?:垂直滚动条|垂直捲動條|Vertical scroll bar)/i.test(label(n)));
  if(bars.length!==1||!shown(bars[0])||bars[0].textClipped||bars[0].coveredBy||
    !/^(?:(?:垂直滚动条|垂直捲動條)[,，]\s*1\s*[页頁]|Vertical scroll bar,\s*1 page)$/i.test(label(bars[0])))return false;
  const r=table.rect,band=bars[0].rect;
  if(!band||![band.y,band.height].every(Number.isFinite)||Math.abs(band.y-r.y)>1||
    band.height<=0||band.y+band.height>Math.min(tree.viewport.height,r.y+r.height))return false;
  const rows=children.filter(n=>/^(?:XCUIElementType)?Cell$/.test(n.type));
  const content=rows.length?rows:children.filter(n=>/^(?:XCUIElementType)?StaticText$/.test(n.type)&&label(n));
  if(!rows.length&&content.length!==1)return false;
  if(!content.every(n=>shown(n)&&!n.coveredBy&&n.interactionBlocked!=='covered'&&n.rect&&
    n.rect.y>=r.y&&n.rect.y+n.rect.height<=band.y+band.height))return false;
  return !rows.length||rows.some(n=>Math.abs(n.rect.y-r.y)<=1);
}

// Short native tables may have no scroll range. Use only an explicitly
// identified refresh surface, never a fallback after an uncertain gesture.
export function tablePull(tree){
  if(!canInspectViewport(tree)||tree.keyboard?.frame||tree.truncated||tree.loading||tree.busy||
    (tree.visibility?.reasons?.length&&!scrollOnlyVisibility(tree.visibility.reasons)))return;
  const {width,height}=tree.viewport??{};
  if(![width,height].every(n=>Number.isFinite(n)&&n>0))return;
  const tables=tree.nodes.filter(n=>shown(n)&&/^(?:XCUIElementType)?Table$/.test(n.type));
  if(tables.length!==1)return;
  const table=tables[0],r=table.rect;
  if(!r||table.hittable!==true||table.enabled===false||blocked(tree,table)||
    r.x<0||r.x+r.width>width||r.y<0||r.width<=width/2)return;
  if((tree.visibility?.reasons?.includes('scroll-hidden-above')||table.hiddenContentAbove)&&
    !singleTablePage(tree,table))return;
  const h=Math.min(height-r.y,r.height);
  if(h<=height/2)return;
  const x=Math.round(r.x+r.width/2),y=Math.round(r.y+h*0.34),dy=Math.round(h*0.38);
  if(dy<=0||x<=r.x||x>=r.x+r.width||y<=r.y||y+dy>=r.y+h)return;
  for(const n of tree.nodes){
    if(n===table||!shown(n))continue;
    const type=n.type||n.role,a=n.rect;
    if(!n.systemBar&&!n.inputMethodWindow&&!n.editable&&
      !/^(?:XCUIElementType)?(Button|Link|Switch|Slider|TextField|Toolbar|NavigationBar|TabBar)$/.test(type))continue;
    if(!a||![a.x,a.y,a.width,a.height].every(Number.isFinite))return;
    if(!n.systemBar&&!n.inputMethodWindow&&/^(?:XCUIElementType)?Toolbar$/.test(type)&&
      a.x===0&&a.y===0&&a.width===width&&a.height===height)continue;
    if(x>=a.x&&x<=a.x+a.width&&y+dy>=a.y&&y<=a.y+a.height)return;
  }
  return {x,y,dx:0,dy,durationMs:520};
}

// Only for an explicitly declared, reversible custom iOS header. An
// unlabeled control is never a global locator or an automatic fallback
// after a swipe. Bind it to the visible title and re-resolve on dispatch.
function headerBack(tree,app,title){
  if(!idleRoute(tree,app)||tree.keyboard?.frame||
    ![tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId].includes(app))return;
  const {width:w,height:h}=tree.viewport??{};
  if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return;
  const inside=r=>r&&[r.x,r.y,r.width,r.height].every(Number.isFinite)&&
    r.x>=0&&r.y>=0&&r.width>0&&r.height>0&&r.x+r.width<=w&&r.y+r.height<=h;
  const sameApp=n=>[n.bundleId,n.packageName].every(id=>!id||id===app);
  const headings=tree.nodes.filter(n=>shown(n)&&/^(?:XCUIElementType)?StaticText$/.test(n.type)&&
    (n.label||n.text)?.trim()===title);
  if(headings.length!==1)return;
  const anchor=headings[0],a=anchor.rect;
  if(!sameApp(anchor)||anchor.textClipped||anchor.systemBar||!inside(a)||
    Math.abs(a.x+a.width/2-w/2)>w*0.15||a.y+a.height/2>Math.min(144,h*0.3)||
    ![undefined,'hit','interaction'].includes(blocked(tree,anchor)))return;
  const row=tree.nodes.filter(n=>{
    const r=n.rect;
    return shown(n)&&/^(?:XCUIElementType)?Button$/.test(n.type)&&r&&
      r.x+r.width/2<w/2&&Math.abs(r.y+r.height/2-a.y-a.height/2)<Math.max(a.height,r.height)/2;
  });
  if(row.length!==1)return;
  const node=row[0],r=node.rect;
  if(!inside(r)||r.width>Math.min(80,w/4)||r.height>80||r.x+r.width/2>w/5||
    !visible(node)||!sameApp(node)||node.enabled!==true||node.hittable!==true||
    node.editable||node.password||node.selected||node.value||Object.values(fields(node)).some(Boolean)||
    !uniqueRef(tree,node)||blocked(tree,node)||overlappingAction(tree,node)||
    tree.nodes.some(n=>shown(n)&&n.parentIndex===node.index&&
      (n.clickable||/Button|Link|Switch|TextField/.test(n.type)||n.text||n.label)))return;
  return node;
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

function dialogBlocked(reason) {
  return Object.assign(Error('DIALOG_BLOCKED · '+reason),{code:'DIALOG_BLOCKED'});
}
function dialogTarget(tree,rules,app,ios,settlePaste=ios) {
  const alerts=tree.nodes.filter(isAlert);
  const prompt=permissionPrompt(tree);
  if (prompt && (prompt.kind!=='paste' || tree.nodes.some(n=>shown(n)&&controller(n))))
    throw dialogBlocked(prompt.label+'需要确认，请核对请求方和用途');
  if (!alerts.length) return;
  const alert=alerts[0], title=alert.label || alert.contentDescription || alert.text;
  const matches=rules.filter(r=>r.app===app && r.title===title);
  const rule=matches[0];
  // Positive consent must be explicit in the exact rule, never inferred from
  // seeing a paste request. Android permission controllers stay read-only.
  const allowPaste=ios&&rule?.kind==='paste'&&['允许粘贴','Allow Paste'].includes(rule.button);
  // A shared startup hook and a case can register the same decision.
  // Only collapse identical decisions, never pick between different actions.
  if (matches.some(r=>r.kind!==rule.kind || r.button!==rule.button))
    throw dialogBlocked('同一弹窗的处理规则冲突');
  if (alerts.length!==1 || !rule || !Number.isInteger(alert.index) ||
      !title?.trim() || (alert.bundleId && alert.bundleId!==app && alert.bundleId!=='com.apple.springboard') ||
      (prompt && rule.kind!=='paste') || !Object.hasOwn(actions,rule.kind) || (!allowPaste&&!actions[rule.kind].includes(rule.button)) ||
      (rule.kind==='paste' && !/粘贴|paste/i.test(title)) ||
      (rule.kind==='update' && !/更新|升级|update/i.test(title)))
    throw dialogBlocked('发现未确认的弹窗，请检查后继续');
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
  // Report only the guard that failed. Keep title, labels and refs out of diagnostics.
  const candidates=tree.nodes.filter(n=>/^(?:XCUIElementType|android\.widget\.)?Button$/i.test(n.type || n.role) &&
    (fields(n).label || fields(n).text)===rule.button && inside(n));
  const shownButtons=candidates.filter(visible);
  const enabled=shownButtons.filter(n=>n.enabled!==false);
  const buttons=enabled.filter(n=>n.hittable!==false);
  const obstruction=buttons.length===1 && blocked(tree,buttons[0]);
  const reason=!candidates.length?'弹窗内未匹配到指定按钮':
    !shownButtons.length?'按钮不可见或缺少引用':
    !enabled.length?'按钮已禁用':
    !buttons.length?blockReasons.hit:
    buttons.length>1?'存在多个可用候选':
    obstruction?(blockReasons[obstruction]??'按钮受阻'):
    uncertainButton(tree,buttons[0])?'按钮边界不确定':undefined;
  // A system paste sheet may be animating. A single recognized action
  // can be re-read, never pressed until the normal guards pass on a new ref.
  if(settlePaste&&rule.kind==='paste'&&candidates.length===1&&enabled.length===1&&
      ['hit','viewport'].includes(blocked(tree,enabled[0])))return {rule,settling:true};
  if(reason)throw dialogBlocked('缺少唯一可用的弹窗按钮 · '+reason);
  const button=buttons[0], box=alert.rect, r=button.rect;
  const rect=b=>b&&[b.x,b.y,b.width,b.height].every(Number.isFinite)&&b.width>0&&b.height>0;
  const foreign=[tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId,
    tree.androidSnapshot?.foregroundWindowPackage,alert.packageName,button.bundleId,button.packageName]
    .some(id=>id&&id!==app&&!(ios&&rule.kind==='paste'&&id==='com.apple.springboard'));
  if(foreign||tree.truncated||tree.visibility?.partial&&!scrollOnlyVisibility(tree.visibility.reasons)||
      !uniqueRef(tree,button)||overlappingAction(tree,button)||
      box&&r&&(!rect(box)||!rect(r)||r.x<box.x||r.y<box.y||
        r.x+r.width>box.x+box.width||r.y+r.height>box.y+box.height))
    throw dialogBlocked('无法核实弹窗与按钮归属');
  if(allowPaste&&(prompt?.kind!=='paste'||tree.visibility?.partial||
      candidates.length!==1||button.hittable!==true||!rect(box)||!rect(r)))
    throw dialogBlocked('无法核实粘贴请求与按钮归属');
  return {rule,ref:'@'+button.ref.replace(/^@/,'')};
}

function deviceHost(stateDir) {
  const env = {...process.env};
  delete env.TESTLAB_WRITE_SOCKET;
  for (const k in env) if (/^(AGENT_DEVICE_|NODE_OPTIONS$|NODE_PATH$)/i.test(k)) delete env[k];
  const android = androidSdkRoot();
  // A spread of Windows process.env may retain "Path" with different case.
  if(process.platform==='win32')for(const key of Object.keys(env))if(/^path$/i.test(key))delete env[key];
  env.PATH = [dirname(process.execPath),join(android,'platform-tools'),join(android,'emulator'),process.env.PATH].filter(Boolean).join(delimiter);
  return {env,cwd:stateDir};
}

// Test Lab owns this daemon for the lifetime of a mobile run. Keeping ownership
// outside Playwright lets us release the device even after a worker is killed.
function confirmedStop(report) {
  const empty=list=>Array.isArray(list)&&!list.length;
  return report?.stopped===true&&report.mode==='graceful'&&report.cleanupConfidence==='known'&&
    report.providerReleases?.status==='completed'&&empty(report.providerReleases.pending)&&
    empty(report.claimsOrphaned)&&empty(report.claimsSuperseded)&&empty(report.claimsUnattributable)&&
    (report.warnings===undefined||empty(report.warnings));
}
export async function startRuntime(sdk,leases=[]) {
  const stateDir = await mkdtemp(join(tmpdir(),'tl-'));
  const host = deviceHost(stateDir);
  const cleanup = () => rm(stateDir,{recursive:true,force:true,maxRetries:3});
  let connection;
  const held=[];
  async function stop() {
    // The runner has closed. Keep the evidence directory on unconfirmed
    // shutdown, including a resolved stop with a pending provider release.
    try {
      try {
        for(const lease of held)lease.drained();
      } finally {
        if(connection.started){
          const result=await sdk.stopDaemon(connection,{host,clean:true});
          if((held.length||result!==undefined)&&!confirmedStop(result))throw Error();
        }
      }
      for(const lease of held)lease.confirm();
    } catch {
      throw Error('DEVICE_RELEASE_UNVERIFIED · 设备驱动未确认释放，已隔离，勿重复操作');
    }
    await cleanup();
  }
  try {
    connection=await sdk.ensureDaemon({stateDir,host});
    if(leases.length&&!connection.started)throw Error('DEVICE_SCOPE · 无法确认本次驱动归属');
    for(const lease of leases){
      lease.attach({pid:connection.daemon?.pid,dir:stateDir});
      held.push(lease);
    }
    return {stateDir,host,stop};
  } catch (error) {
    if(connection?.started)await stop();
    else if(!connection)await cleanup();
    throw error;
  }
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
  try {
    // ensureDaemon could create a replacement. Address only the lifetime
    // observed above and let the SDK check the registration again.
    const connection={stateDir:dir,daemon:{pid:daemon.pid,processStartTime:daemon.processStartTime},started:false};
    if(!confirmedStop(await sdk.stopDaemon(connection,{host,clean:true})))return false;
  } catch {return false;}
  await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  return true;
}

export async function openDevice(config,lease) {
  const key=process.env.TESTLAB_NAVIGATION===config.platform&&process.env.TESTLAB_DEVICE_STATE_DIR;
  if(key&&assignedDrivers.has(key))throw Error('DEVICE_BUSY · 当前执行器已持有设备');
  if(key)assignedDrivers.add(key);
  const release=()=>{if(key)assignedDrivers.delete(key);};
  try {return await connectDevice(config,lease,release);}
  catch(error){release();throw error;}
}

export async function navigateOnce({device,inspect},choose,permit,signal) {
  const navigate=navigators.get(device);
  if(!navigate||typeof inspect!=='function')return {reason:'navigation-unavailable'};
  return navigate(inspect,choose,permit,signal);
}

async function connectDevice({platform, app, projectDir, activity, serial, relaunch=false, dialogs, screenshots=true, fallback, sdk, androidState, androidAttachOnly=false},lease,release) {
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
  // Probe the real device only for the real driver: the default package or the
  // service-managed module, which the service marks. Injected drivers and
  // mocks receive no adb calls unless the caller also injects the probes.
  const managedDriver=!process.env.TESTLAB_DEVICE_SDK||process.env.TESTLAB_ANDROID_PROBES==='adb';
  const androidProbes=ios?undefined:androidState??(!sdk&&managedDriver?'adb':undefined);
  const probes=async()=>androidProbes==='adb'?await import('./webview-android.mjs'):androidProbes;
  sdk ||= await import(process.env.TESTLAB_DEVICE_SDK || 'agent-device');
  const runtime = shared ? undefined : await startRuntime(sdk,lease?[lease]:[]);
  const stateDir = shared || runtime.stateDir;
  const host = deviceHost(stateDir);
  const requestOptions = ms => ({noRecord:true,signal:AbortSignal.timeout(ms),...(iosXctestrunFile&&{iosXctestrunFile})});
  const draining=new Set();
  // The SDK may ignore cancellation. Return to the caller at the deadline
  // but quarantine the connection until the SDK call has actually settled.
  async function bounded(work,signal) {
    let abort;
    const timeout=new Promise((_,reject)=>{
      abort=()=>{
        pending.add(work);
        draining.add(work);
        const settled=()=>{pending.delete(work);draining.delete(work);};
        work.then(settled,settled);
        reject(signal.reason);
      };
      if(signal.aborted)abort();
      else signal.addEventListener('abort',abort,{once:true});
    });
    try{return await Promise.race([work,timeout]);}
    finally{signal.removeEventListener('abort',abort);}
  }
  const options = (ms=30000) => {
    active();
    if(draining.size)throw Error('DEVICE_BUSY · 上次驱动调用尚未结束，请等待后核实现场');
    if(closing)throw Error('DEVICE_CLOSED · 设备会话已关闭');
    return requestOptions(Math.ceil(ms));
  };
  const target = {platform,app,...(ios ? {udid:serial} : {serial,activity})};
  const sessionId=crypto.randomUUID();
  const session = 'testlab-'+sessionId;
  // Only the paired device transport may survive between calls. The adapter
  // must rebind the foreground app and page for each new operation.
  const iosPageLease=ios?{}:undefined;
  const sink=globalThis[Symbol.for('testlab.mobile.evidence')];
  let client, device, closing, unregister, navigating=false;
  // The audit stream is independent of screenshots, user text, step names,
  // privacy scopes and the bounded diagnostic log. No refs or data values.
  let auditSequence=0,auditFailed=false,sending=false;
  const permit=process.env.TESTLAB_ACTION_PERMIT;
  function audit(kind,phase='done'){
    if(!sink?.auditDevice)return;
    try{
      sink.auditDevice({session:sessionId,seq:++auditSequence,kind,phase});
    }catch{
      auditFailed=true;
      throw Object.assign(Error('DEVICE_AUDIT · 未能记录设备操作'),{code:'DEVICE_AUDIT'});
    }
  }
  function active(){
    if(auditFailed)throw Object.assign(Error('DEVICE_AUDIT · 设备操作记录不完整'),{code:'DEVICE_AUDIT'});
    const recorder=sink??globalThis[Symbol.for('testlab.mobile.evidence')];
    try{
      // A device can be created by a setup hook outside the lab fixture.
      recorder?.assertActive?.();
      if(permit&&!existsSync(permit)||writeConnections.get(device)?.destroyed)throw Error();
    }catch{
      throw Object.assign(Error('DEVICE_STOPPED · 本次运行已停止'),{code:'DEVICE_STOPPED',targetDispatch:'not-started'});
    }
  }
  // In strict runs a stale accessibility ref cannot prove which element
  // would receive a press. A normal scroll window may contain offscreen
  // rows, but unknown omissions, a foreign window or duplicate refs cannot.
  function requireActionFrame(tree,target,strict=false){
    if(!strict&&!sink?.auditDevice)return;
    const ids=[tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId,
      tree.androidSnapshot?.foregroundWindowPackage,target.packageName,target.bundleId];
    const reasons=tree.visibility?.reasons;
    const unsafePartial=tree.visibility?.partial&&!scrollOnlyVisibility(reasons);
    if((!permissionPrompt(tree)&&ids.some(id=>id&&id!==app))||unsafePartial||
        !uniqueRef(tree,target)||
        (!target.rect&&target.hittable!==true)){
      throw Object.assign(Error('LOCATOR_UNKNOWN · 无法确认当前应用与唯一可交互目标'),
        {code:'LOCATOR_UNKNOWN',targetDispatch:'not-started'});
    }
  }
  let gestureSequence=0,watchingTap,reconciling=false;
  async function issue(kind,send,web=false){
    active();
    if(sending||reconciling||draining.size||closing)throw Error('DEVICE_BUSY · 设备操作仍在进行或会话已关闭');
    sending=true;
    gestureSequence++;
    try{
      audit(kind,'start');
      let reply,started=false;
      try{
        // Stop can be committed while the intent is written. Gate the actual
        // SDK call again with no asynchronous hop after this check.
        active();
        started=true;
        reply=await send();
      }catch(error){
        audit(kind,!started||error?.details?.dispatched==='no'?'blocked':'unknown');
        throw error;
      }
      audit(kind,web&&reply?.status!=='sent'?'unknown':'done');
      return reply;
    }finally{sending=false;}
  }
  // Even a crash followed by automatic relaunch can hide a stale view.
  // Probe only the service-bound app, never an injected SDK or local mock.
  async function processIdentity(){
    if(ios||!sink?.auditDevice||!shared||!runId||expected!==app||serial!==assigned)return;
    try{
      const {androidProcess}=await import('./webview-android.mjs');
      active();
      return await androidProcess(serial,app);
    }catch{return;}
  }
  let initialProcess,foregroundBinding,boundProcess;
  const strictTrip=!!process.env.TESTLAB_TRIP_AUDIT;
  const bindingKey=JSON.stringify([runId,shared,serial,app]);
  const captures={sessionFrames:0,reusedFrames:0,instrumentFrames:0};
  // Opening with an app gives the SDK ownership until sessions.close. There
  // is no detach in 0.22.4. Never infer consent from an ordinary attachment.
  function requireAssignment(){
    if(process.env.TESTLAB_RUN_ID!==runId||process.env.TESTLAB_DEVICE_STATE_DIR!==shared||
       process.env.TESTLAB_ANDROID_SERIAL!==serial||process.env.TESTLAB_ANDROID_APP_ID!==app||
       strictTrip||process.env.TESTLAB_TRIP_AUDIT)
      throw Error('DEVICE_SCOPE · 当前设备任务与绑定范围不一致');
  }
  async function verifyForeground(baseline){
    requireAssignment();
    const shell=await probes();
    if(await shell?.androidForeground(serial,app)!==true)
      throw Error('DEVICE_SCOPE · 未核实目标应用在前台');
    const current=await shell.androidProcess(serial,app);
    if(!current||baseline&&current!==baseline)
      throw Error('DEVICE_PROCESS_UNKNOWN · 无法确认绑定时的应用进程是否一致');
    requireAssignment();
    return current;
  }
  async function bindAndroidForeground(){
    if(ios||!managedDriver||!shared||!runId||assigned!==serial||expected!==app||
       !attached||owned||terminated||androidAttachOnly||activity||foregroundBinding||
       writeConnections.has(device))
      throw Error('DEVICE_SCOPE · 当前会话不支持绑定前台应用');
    active();
    boundProcess=await verifyForeground(initialProcess);
    await issue('launch',async()=>{
      const request=options(60000);
      requireAssignment();
      if(writeConnections.has(device))throw Error('DEVICE_SCOPE · 写入期间不可绑定应用');
      // The driver may have acquired the app even if no reply arrives.
      if(pendingBindings.has(bindingKey))throw Error('DEVICE_BUSY · 本轮已有未释放或未确认的应用绑定');
      pendingBindings.add(bindingKey);
      foregroundBinding='uncertain';
      const reply=await bounded(Promise.resolve(client.apps.open({...target,...request,snapshot:false,relaunch:false})),request.signal);
      if(reply?.appBundleId!==app)throw Error('DEVICE_SCOPE · 未确认绑定的目标应用');
      await verifyForeground(boundProcess);
      active();
    });
    foregroundBinding='bound';
  }
  const pending=new Set();
  let exclusiveOperation=false,previousTap,sequence=0,tapAttempt,viewportReadback=false;
  const track=(call,exclusive=false,key)=>async(...args)=>{
    if(closing)throw Error('DEVICE_CLOSED · 设备会话已关闭');
    if(navigating||reconciling)throw Error('DEVICE_BUSY · 正在核实导航前提');
    // Hold the device while awaiting a hint. This call's route must not
    // permanently turn subsequent passive waits into exclusive operations.
    const entryWait=key==='waitPage'&&args[1]?.intent==='entry';
    const viewportWait=key==='waitPage'&&args[1]?.viewport!==undefined;
    const reserve=exclusive||entryWait||viewportWait||(key==='ensurePage'&&args[1]?.entry!==undefined);
    if(exclusiveOperation||(reserve&&pending.size))throw Error('DEVICE_BUSY · 设备正在读取或操作');
    if(foregroundBinding&&key!=='androidCaptureCounts'){
      requireAssignment();
      if(foregroundBinding!=='bound')throw Error('DEVICE_SCOPE · 应用绑定结果未确认，请关闭当前会话');
    }
    if(reserve)exclusiveOperation=true;
    // Associate only adjacent, sequential actions. Intervening calls invalidate
    // the comparison. Don't retain text, selectors, device refs or screenshots.
    const origin=pending.size?undefined:previousTap;
    const readback=(entryWait&&tapAttempt===sequence)||(viewportWait&&viewportReadback);
    viewportReadback=['tap','tapVerified','act','fill','clear','scroll','back','scrollTo','ensurePage','returnTo'].includes(key);
    previousTap=undefined;
    sequence++;
    const run=()=>key==='waitPage'||key==='waitUntil'?call(args[0],args[1],origin,entryWait,readback):call(...args);
    const meter=readMeter();
    const work=Promise.resolve().then(()=>deviceReads.run(meter,run));
    pending.add(work);
    try {return await work;}
    catch(error){
      const timing=readTiming(meter);
      if(timing&&error instanceof Error&&Object.isExtensible(error)&&!error.readTiming&&
          (internalTimeouts.has(error)||readCancellations.has(error)||error.code==='READ_FAILED'||error.code==='ACTION_UNCERTAIN'||
            error.code==='ACTION_BLOCKED'||error.code==='NAVIGATION_UNCHANGED'||error.code==='PAGE_ROUTE_UNKNOWN'||
            error.code==='PAGE_ROUTE_UNCHANGED'||typeof error.code==='string'&&error.code.startsWith('LOCATOR_'))){
        error.readTiming=timing;
        error.message+=' · '+timingText(timing);
      }
      // Waits that end in LOCATOR_MISSING or a tap precondition never reach
      // poll's timeout hook. Any failed read or uncertain action may be the
      // first sign of a mid-run outage, so probe here as a backstop.
      if(!ios&&error&&!error.networkProbed&&(internalTimeouts.has(error)||readCancellations.has(error)||
          typeof error.code==='string'&&error.code.startsWith('LOCATOR_')))await checkNetworkOnTimeout();
      throw error;
    }finally{pending.delete(work);if(reserve)exclusiveOperation=false;}
  };
  function close() {
    return closing ||= (async () => {
      unregister?.();
      if(device)navigators.delete(device);
      if(device)targets.delete(device);
      while(pending.size)await Promise.allSettled(pending);
      const lastProcess=initialProcess&&await processIdentity();
      await checkNetwork('close');
      const errors=[];
      try {
        if(foregroundBinding){
          try {
            await verifyForeground(boundProcess);
            if(initialProcess&&lastProcess!==initialProcess)throw Error('DEVICE_PROCESS_UNKNOWN · 结束时未核实原应用进程');
          }catch(error){errors.push(error);}
        }
        try {await iosPageLease?.close?.();} catch(error){errors.push(error);}
        if(!androidAttachOnly||attachSent){
          try {await client?.sessions.close(requestOptions(foregroundBinding?15000:10000));}
          catch(error){errors.push(error);}
        }
        try {await runtime?.stop();} catch(error){errors.push(error);}
      } finally {release();}
      if(errors.length>1)throw new AggregateError(errors,'设备状态核验或关闭会话失败');
      if(errors.length)throw errors[0];
      if(foregroundBinding==='bound')pendingBindings.delete(bindingKey);
      audit(!lastProcess?'processUnknown':lastProcess===initialProcess?'processStable':'processChanged');
      audit('closed');
    })();
  }
  let firstSnapshot=false,terminated=false,attached=false,attachSent=false,owned=false,networkState;
  // agent-device ends the app it opened when its session closes. On Android,
  // bring the app forward like the launcher and attach without ownership,
  // so a finished run or preflight leaves the app where the next one starts.
  // Explicit restarts and custom activities keep the driver-owned launch.
  async function attachAndroid(){
    const shell=await probes();
    if(!shell||activity)return;
    active();
    const front=await shell.androidForeground(serial,app);
    if(typeof front!=='boolean')return;
    active();
    if(!front&&!await shell.androidBringToFront(serial,app,{timeoutMs:20000}))return;
    if(!attached){
      attachSent=true;
      await client.apps.open({platform,serial,...options(60000),snapshot:false});
      attached=true;
    }
    // A foreground change during driver startup must not turn the first
    // exploration frame into a screenshot of an unrelated application.
    if(androidAttachOnly&&await shell.androidForeground(serial,app)!==true)return;
    return {attached:true,resumed:!front};
  }
  async function checkNetwork(phase){
    try{
      const shell=await probes();
      if(!shell)return;
      active();
      networkState=await shell.androidNetwork(serial);
      if(networkState==='offline')await sink?.deviceNetwork?.('offline',phase);
    }catch{networkState=undefined;}
    return networkState;
  }
  // A device can lose its network mid-run. A wait that then times out must
  // not be reported as a logout, an empty list or a product defect. Probe at
  // most once per few seconds, only after a wait already failed, and never
  // let the probe replace the original error.
  let lastNetworkProbe;
  async function checkNetworkOnTimeout(){
    if(lastNetworkProbe!==undefined&&performance.now()-lastNetworkProbe<3000)return;
    lastNetworkProbe=performance.now();
    try{await checkNetwork('check');}catch{}
  }
  async function open(restart) {
    if(foregroundBinding)throw Error('DEVICE_SCOPE · 绑定后禁止重新打开应用');
    const restarted=restart||terminated;
    const result=await issue(restarted?'restart':'launch',async()=>{
      if(!restarted&&!owned){
        try{
          const done=await attachAndroid();
          if(done)return done;
        }catch(error){
          if(androidAttachOnly||error?.code==='DEVICE_STOPPED'||error?.code==='DEVICE_AUDIT')throw error;
        }
      }
      if(androidAttachOnly)throw Error('ANDROID_FOREGROUND_UNVERIFIED · 无法确认目标应用在前台，未使用会在探索结束时关闭应用的启动方式');
      owned=true;
      return client.apps.open({...target,...options(170000),snapshot:false,relaunch:restart});
    });
    firstSnapshot=ios;
    terminated=false;
    if(restarted)await sink?.restart?.();
    return result;
  }
  const launch = () => open(relaunch);
  async function snapshot(ms=90000,waiting=false) {
    const request=options(ms);
    const meter=deviceReads.getStore();
    const end=performance.now()+ms;
    // One settled cancellation or explicit helper timeout may warrant a
    // fresh read. Never replay a gesture or race an SDK ignoring cancellation.
    let viewportRetries=0;
    for(;;){
      // XCTest has its own transient viewport recovery. Do not compound
      // it with a soft cancellation. Both share the original hard deadline.
      if(viewportRetries){
        const pause=performance.now();
        try {await delay(250*2**(viewportRetries-1),undefined,{signal:request.signal});}
        catch {throw Object.assign(waitTimeout('读取设备页面超时'),{phase:'snapshot'});}
        finally{if(meter)meter.intervalMs+=performance.now()-pause;}
        active();
        audit('retry');
      }
      const canRetry=waiting&&meter&&!meter.retry&&!viewportRetries&&ms>=(ios?20000:12000);
      const soft=canRetry?AbortSignal.timeout(ios?15000:Math.min(10000,Math.floor(ms*0.6))):undefined;
      const signal=soft?AbortSignal.any([request.signal,soft]):request.signal;
      const start=performance.now();
      if(meter)meter.requests++;
      let work;
      try{
        active();
        work=Promise.resolve(client.capture.snapshot({...request,signal}));
        const result=await bounded(work,request.signal);
        if(ios)firstSnapshot=false;
        const meta=ios?undefined:result?.androidSnapshot;
        if(foregroundBinding==='bound'&&meta?.backend==='android-helper'){
          if(meta.helperTransport==='persistent-session'){
            captures.sessionFrames++;
            if(meta.helperSessionReused===true)captures.reusedFrames++;
          }else if(meta.helperTransport==='instrumentation')captures.instrumentFrames++;
        }
        if(meter){
          meter.frames++;
          // agent-device 0.22.4 reports helper elapsed time on some frames.
          // The remainder includes transport and driver work, not just ADB.
          if(meta?.backend==='android-helper'){
            if(Number.isFinite(meta.elapsedMs)&&meta.elapsedMs>=0&&meta.elapsedMs<=120000){
              meter.helperSamples=(meter.helperSamples??0)+1;
              meter.helperMs=(meter.helperMs??0)+meta.elapsedMs;
            }
            const phase=meta.presentationFailure?.phase;
            if(['deadline','complexity','regular-invariant'].includes(phase))meter.presentationFailure=phase;
          }
        }
        return result;
      }catch(error){
        if(request.signal.aborted){
          if(meter&&draining.has(work))meter.pendingRequestMs=performance.now()-start;
          throw Object.assign(waitTimeout('读取设备页面超时',{cause:error}),{phase:'snapshot'});
        }
        const failure=ios?undefined:androidTimeout(error);
        const cancelled=requestCancelled(error)||error?.name==='AbortError'||error?.code==='ABORT_ERR';
        const local=soft?.aborted&&signal.reason===soft.reason&&
          (error===soft.reason||cancelled&&error?.cause===soft.reason);
        if(canRetry&&(failure||local)&&end-performance.now()>=2000&&!closing&&!draining.size){
          meter.retry=failure??'cancelled';
          audit('retry');
          continue;
        }
        if(!failure&&(cancelled||local)){
          if(meter)meter.failure='cancelled';
          throw cancelledRead();
        }
        if(ios&&viewportRetries<4&&!meter?.retry&&
           error?.message?.includes('regular iOS snapshot presentation requires a valid viewport')){
          viewportRetries++;
          continue;
        }
        // A driver error may contain a selector, transport address or page text.
        // Classify only a failed snapshot, never a thrown project predicate.
        if(!failure&&meter?.tapPhase&&!['DEVICE_STOPPED','DEVICE_AUDIT'].includes(error?.code)){
          meter.failure=['ECONNRESET','ECONNREFUSED','EPIPE'].includes(error?.code)?'disconnected':
            ios&&error?.message?.includes('regular iOS snapshot presentation requires a valid viewport')?'viewport':
            lostReceipt(error)==='helper-parse'?'helper-parse':'driver';
          throw Object.assign(Error('READ_FAILED · 未取得设备快照'),{code:'READ_FAILED',phase:'snapshot'});
        }
        if(!failure)throw error;
        if(meter)meter.failure=failure;
        // Do not forward device names, command lines or diagnostic paths.
        const timeout=waitTimeout('读取设备页面超时');
        timeout.message='Android snapshot helper failed: '+failure+' timed out';
        throw Object.assign(timeout,{phase:failure});
      }finally{
        if(meter){
          const elapsed=performance.now()-start;
          meter.requestMs+=elapsed;
          meter.longestMs=Math.max(meter.longestMs,elapsed);
        }
      }
    }
  }
  // Never classify a failed dialog, scroll or back command as a snapshot
  // cancellation just because it was invoked while locating a target.
  async function gesture(label,send){
    try{return await send();}
    catch(error){
      if(!ios&&requestCancelled(error))throw cancelledGesture(error,label);
      throw error;
    }
  }
  // Opt in to automatic dismissal. [] means "stop on any dialog". Raw
  // snapshots and exploration never act, including during permission tests.
  async function page(policy=dialogs,deadline=Infinity) {
    const seen=new Set();
    for (;;) {
      if(performance.now()>=deadline)throw waitTimeout('等待页面超时');
      const tree=await snapshot(Math.max(1,Math.min(90000,deadline-performance.now())),Number.isFinite(deadline));
      if(performance.now()>=deadline)throw observationError(Object.assign(waitTimeout('读取设备页面超时'),{phase:'snapshot'}),nativeObservation(tree));
      if (policy===undefined||policy===null) return tree;
      let target=dialogTarget(tree,policy,app,ios);
      if (!target) return tree;
      if (seen.has(target.rule) || seen.size>=3) throw dialogBlocked('弹窗未消失或连续弹窗过多');
      if(target.settling||allScreens&&sink?.dialog) {
        if(target.settling)await delay(Math.max(0,Math.min(300,deadline-performance.now())));
        if(allScreens&&sink?.dialog)await sink.dialog();
        // The image may take time. Discard the old ref and revalidate the exact rule.
        if(performance.now()>=deadline)throw waitTimeout('等待页面超时');
        const current=await snapshot(Math.max(1,Math.min(target.settling?5000:90000,deadline-performance.now())));
        const fresh=dialogTarget(current,policy,app,ios,false);
        if(!fresh)return current;
        if(fresh.rule!==target.rule||performance.now()>=deadline)throw dialogBlocked('弹窗状态已变化');
        target=fresh;
      }
      seen.add(target.rule);
      const request=options(Math.max(1,Math.min(30000,deadline-performance.now())));
      await gesture('弹窗操作',()=>issue('dialog',()=>client.interactions.press({ref:target.ref,...request})));
      await delay(Math.max(0,Math.min(300,deadline-performance.now())));
    }
  }
  async function confirmBackTarget(locator){
    const end=performance.now()+5000;
    let previous;
    for(let i=0;i<2;i++){
      await delay(300);
      let tree;
      try{tree=await page([],end);}catch{return false;}
      if(tree.locked||tree.foreground===false||tree.visibility?.partial||
         [tree.appId,tree.bundleId,tree.attachedAppBundleId,tree.appBundleId].some(id=>id&&id!==app))return false;
      const {status,node,matchedBy}=measureTree(()=>match(tree,locator));
      if(status!=='ready'||matchedBy==='word-separators'||node.packageName&&node.packageName!==app)return false;
      const key=JSON.stringify([fields(node),node.type,geometry(node.rect),node.selected,node.checked]);
      if(i&&previous!==key)return false;
      previous=key;
    }
    return performance.now()<end;
  }
  async function returnTo(locator,{back=0,navigate,restart=false}={}) {
    if (!Number.isInteger(back) || back<0 || back>5) throw Error('返回次数必须是 0 到 5');
    const reached=async()=>{
      const tree=await page(dialogs??[]);
      const result=measureTree(()=>match(tree,locator));
      if(['ambiguous','covered'].includes(result.status)||
        result.status==='unknown'&&(result.opted||result.observation.state!=='empty'||sink?.auditDevice))
        throw blockedError(result.status,result.observation);
      return result.status==='ready'||result.status==='disabled';
    };
    if (await reached()) return 'current';
    for (let i=0;i<back;i++) {
      const request=options(),started=performance.now();
      try {await issue('back',()=>client.command.back(request));}
      catch(error){
        if(ios||!requestCancelled(error))throw error;
        const failure=cancelledGesture(error,'返回');
        // Only our own expired request can be reconciled. Never follow an
        // uncertain back with another action, even a configured dialog press.
        if(failure.effect==='unverified'&&request.signal.aborted&&error.cause===request.signal.reason){
          if(await confirmBackTarget(locator)){
            await sink?.note?.('返回回执超时 · 两次回读已确认到达目标',Math.round(performance.now()-started),false,'back');
            return 'back';
          }
          failure.message+=' · 未能稳定核实返回目标，已停止导航';
        }
        throw failure;
      }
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
  const deadline=({timeoutMs=firstSnapshot?45000:15000}={})=>performance.now()+limit(timeoutMs,1,120000);
  async function poll(observe,timing={},end=deadline(timing)) {
    const {timeoutMs=firstSnapshot?45000:15000,intervalMs=250,stableMs=0}=timing;
    limit(intervalMs,10,10000);
    limit(stableMs,0,timeoutMs);
    let previous,since,last,completed=0,matched=0,started,scrollOnly=0;
    // A late read can consume the tail of a wait after many successful
    // captures. Only count finished observations, never serialize page data.
    const timedOut=async error=>{
      if((error?.code!=='WAIT_TIMEOUT'&&!readCancellations.has(error))||error.waitProgress)return error;
      if(!ios){await checkNetworkOnTimeout();error.networkProbed=true;}
      if(!error.observation&&last?.observation)observationError(error,last.observation);
      const state=!completed?'none':last.ok?'stabilizing':
        last.observation?.state!=='stable'&&last.observation?.state||last.status||'unmet';
      const reason={none:'尚无完整观察',stabilizing:'命中后尚未满足稳定时长',loading:'页面加载中',
        unsettled:'页面未稳定',incomplete:'快照不完整',empty:'快照为空',missing:'未找到目标',
        covered:'目标被遮挡',disabled:'目标不可用',unknown:'无法判断目标',unmet:'条件未满足'};
      const blocker=state==='covered'&&last.observation?.reason;
      if(blocker&&Object.hasOwn(blockReasons,blocker))reason.covered=blockReasons[blocker];
      error.waitProgress={completed,matched,last:state,...(blocker&&{blocker}),...(scrollOnly&&{scrollOnly})};
      if(error.phase==='snapshot'&&started!==undefined&&!readCancellations.has(error)){
        // The final read may have had only the tail of the original budget.
        // Preserve its phase and timing without blaming the whole wait on it.
        if(completed&&internalTimeouts.has(error))
          error.message=error.message.replace(/^WAIT_TIMEOUT · 读取设备页面超时/,
            matched?'WAIT_TIMEOUT · 目标状态未稳定':'WAIT_TIMEOUT · 等待条件未满足');
        error.waitProgress.pendingMs=Math.max(0,Math.round(performance.now()-started));
        error.message+=' · 第 '+(completed+1)+' 次观察耗时 '+error.waitProgress.pendingMs+' ms 未完成';
      }
      error.message+=' · 已完成 '+completed+' 次观察，命中 '+matched+' 次，'+
        (completed?'上次':'')+(reason[state]??reason.unmet);
      if(!completed&&error.phase==='snapshot'&&!readCancellations.has(error))error.message+=' · 首次读屏未完成，先确认驱动已空闲，再只读核对前台与页面';
      else if(completed&&!matched&&state==='unmet')error.message+=' · 已读到页面，先查实际分支和等待条件，勿原样重等';
      if(scrollOnly&&state==='unmet'&&!matched)
        error.message+=' · '+scrollOnly+' 帧仅有屏外内容标记，检查是否误把可滚动页面整页排除';
      return error;
    };
    do {
      const meter=deviceReads.getStore();
      const before=meter?.requestMs,frames=meter?.frames;
      started=performance.now();
      try{last=await observe(end);}
      catch(error){throw await timedOut(error);}
      completed++;
      if(last.scrollOnly)scrollOnly++;
      if(last.ok)matched++;
      const now=performance.now();
      if(last.alternate&&now<end)return last.alternate;
      if(last.ok && now<=end){
        if(previous!==last.key || since===undefined)since=now;
        if(now-since>=stableMs)return last.value;
        previous=last.key;
      } else since=undefined;
      if(now>=end)break;
      const remaining=last.ok && since!==undefined ? stableMs-(now-since) : intervalMs;
      // Timers round down fractional milliseconds. Never start another
      // capture when the next scheduled sample is already out of budget.
      // Only slow default polling on repeated, stable page misses. Preserve
      // explicit sampling contracts and poll normally near the deadline.
      // A slow Android capture already spaces successive samples. Start
      // the next read promptly, but still measure stability between completed
      // matches. Never count predicate time, or accelerate ordinary misses.
      const slow=!ios&&meter&&meter.frames===frames+1&&meter.requestMs-before>=Math.max(intervalMs,remaining*1.2);
      const prompt=timing.intervalMs===undefined&&slow&&(last.ok||last.checkViewport);
      const backoff=last.sameFrames>=4&&!last.checkViewport&&timing.intervalMs===undefined&&timeoutMs>=5000&&end-now>2000;
      const pause=prompt?0:backoff?Math.min(1500,250*(last.sameFrames-1),end-now-1000):Math.min(intervalMs,remaining);
      const start=performance.now();
      await delay(Math.ceil(Math.min(end-now,pause)));
      if(meter)meter.intervalMs+=performance.now()-start;
      if(pause>=end-now)break;
    }while(performance.now()<end);
    if(!ios){await checkNetworkOnTimeout();if(last)last.networkProbed=true;}
    if(last?.status && last.status!=='ready'){const failure=blockedError(last.status,last.observation);failure.networkProbed=true;throw failure;}
    throw await timedOut(waitTimeout('目标状态未稳定'));
  }
  function locate(locator, wait=true, enabled=false, timing,end) {
    return poll(async end=>{
      const tree=await page(dialogs,end);
      const found=measureTree(()=>match(tree,locator));
      const {node,status}=found;
      if(found.observation.reason==='uncertain-button-bounds'&&(wait||!enabled))
        throw blockedError(status,found.observation);
      if(status==='ambiguous' || (enabled && status==='covered')){
        if(wait)throw blockedError(status,found.observation);
      }
      const ok=status==='ready'||(!enabled&&status==='disabled');
      // Compare stable properties, never device refs from another capture.
      const key=node&&JSON.stringify([fields(node),geometry(node.rect),node.selected,node.checked,status]);
      return {ok:ok||!wait,key,status,observation:found.observation,value:ok?found:undefined};
    },timing,end);
  }
  async function waitDecision(intent,reason,route,frames,end,candidates=0,capture){
    try{
      await sink?.waitDecision?.({intent,reason,route,frames,candidates,
        remainingMs:Math.max(0,Math.floor(end-performance.now()))},capture);
    }catch{/* Diagnostic failures never change the wait or grant an action. */}
  }
  async function waitPage(check,{stopWhen,diagnose,publishSensitiveSignal,...timing}={},until,observeOnly=false,origin,watch,entry,viewport){
    let compared,previousScene,route,sameFrames=0,reported=false,lastMiss;
    let outside=0,outsideSince,scrolled,scrollFrames,scrollReceipt,helper;
    const recordScroll=async (outcome)=>{
      if(!scrollReceipt)return;
      try{
        await sink?.viewportResult?.({frames:scrollFrames,direction:viewport.direction,receipt:scrollReceipt,outcome,...(helper&&{helper})});
      }catch{/* A diagnostic must never change the wait result. */}
    };
    const initialGesture=gestureSequence;
    let choice,eligible=0,eligibleSince,readMs=0;
    const sample=async (phase,end)=>{
      try {await sink?.waitSample?.({phase,route,frames:sameFrames});}catch{/* advisory only */}
      // Re-evaluate the last completed miss at timeout. A fourth-frame hint
      // may describe an earlier scene, and can never replace the predicate.
      try {
        if(!lastMiss||!sink?.pageSignal||(publishSensitiveSignal!==true&&sink.blocked?.()))return;
        const value=diagnose(structuredClone(lastMiss));
        if(value?.then){Promise.resolve(value).catch(()=>{});return;}
        if(!['placeholder','loading','empty','error','auth-required','ready'].includes(value))return;
        await sink.pageSignal({phase,route,frames:sameFrames,value,
          ...(phase==='sampling'&&{remainingMs:Math.max(0,Math.min(120000,Math.floor(end-performance.now())))})},
          publishSensitiveSignal===true);
      }catch{/* A broken classifier must not fail the wait or disclose its error. */}
    };
    const observe=async end=>{
      const started=entry&&performance.now();
      const tree=await page(observeOnly?null:dialogs,end);
      const capturedAt=watch&&performance.now();
      if(origin)compared=tree;
      const observation=measureTree(()=>nativeObservation(tree));
      if(tree.locked||tree.foreground===false)throw blockedError('covered',{...observation,reason:'frame'});
      if(observation.state!=='stable'){
        outside=0;
        watch=undefined;
        eligible=0;
        sameFrames=0;
        return {ok:false,observation};
      }
      const meter=deviceReads.getStore();
      const start=performance.now();
      let timer;
      try {
        const timeout=new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Object.assign(waitTimeout('等待状态超时'),{phase:'condition'})),Math.max(1,end-performance.now()));
        });
        const inspect=async()=>{
          if(stopWhen?.(tree)===true)throw Error('WAIT_BLOCKED · 页面已进入指定的终止状态');
          return await check(tree)===true;
        };
        const ok=await Promise.race([inspect(),timeout]);
        if(ok){
          outside=0;
          watch=undefined;
          eligible=0;
          sameFrames=0;
          return {ok,value:tree,observation};
        }
        // Compare only completed negative observations. A static native tree
        // does not prove that pixels, network data, or a WebView are static.
        const scrollOnly=tree.visibility?.partial===true&&canInspectViewport(tree);
        const kind=tree.nodes.some(isAlert)||permissionPrompt(tree)?'dialog':
          tree.visibility?.partial&&!scrollOnly?'partial':observation.webViews?'webview':
          scrollOnly?'viewport':'native';
        const current=scene(tree);
        sameFrames=!current?0:current===previousScene&&route===kind?sameFrames+1:1;
        previousScene=current;
        route=kind;
        lastMiss=sameFrames>=4&&typeof diagnose==='function'?tree:undefined;
        // A repeated tree alone never authorizes a gesture. The caller must
        // positively identify an idle page, the object and its scroll region.
        if(viewport){
          const applicable=kind==='viewport'&&!!current&&boundRoute(tree,true)&&!tree.keyboard?.frame&&
            tree.postGestureOutcome!=='no-effect'&&
            gestureSequence===initialGesture+(scrolled?1:0);
          const outsideNow=applicable?viewport.when(tree):false;
          if(typeof outsideNow!=='boolean')throw Error('PAGE_ROUTE · 可见范围判断必须同步返回布尔值');
          if(!outsideNow||sameFrames===1)outside=0;
          if(outsideNow){
            if(!outside)outsideSince=performance.now();
            outside++;
          }
        }
        // Entry navigation needs positive evidence on every frame. A static
        // native container, a partial tree or a busy indicator is insufficient.
        if(entry){
          const decision=kind==='native'&&current&&idleRoute(tree,app)?entry(tree):'pending';
          if(decision==='pending')eligible=0;
          else{
            const next=JSON.stringify(decision);
            if(!eligible||sameFrames===1||next!==choice){
              eligible=0;
              eligibleSince=performance.now();
              choice=next;
              readMs=0;
            }
            readMs=Math.max(readMs,performance.now()-started);
            eligible++;
          }
        }
        if(sameFrames===4&&!reported){
          reported=true;
          await sample('sampling',end);
          if(viewport&&outside===4)await waitDecision('wait','local',route,sameFrames,end,1);
          else if(!entry){
            // A diagnostic image must still describe this wait, even if the
            // app, page or capture scope changes while the camera is busy.
            const call=sequence;
            let offered=true;
            const permitted=()=>offered&&sequence===call&&pending.size===1&&gestureSequence===initialGesture&&
              !closing&&!sink?.hidden?.()&&!sink?.blocked?.();
            const samePage=frame=>frame.visibility?.partial===true&&boundRoute(frame,true)&&
              !frame.keyboard?.frame&&scene(frame)===current;
            let attempted=false;
            const capture=!origin&&allScreens&&kind==='viewport'&&current&&samePage(tree)&&permitted()?
              async()=>{
                // Preserve the live review budget. These reads never dismiss
                // dialogs, run user predicates, or extend the original wait.
                const until=Math.min(end-5000,performance.now()+3000);
                const unavailable=()=>Error('WAIT_IMAGE_UNAVAILABLE');
                if(attempted||!permitted()||until<=performance.now())throw unavailable();
                attempted=true;
                const verify=async()=>{
                  active();
                  if(!permitted()||until<=performance.now())throw unavailable();
                  const fresh=await page(null,until);
                  active();
                  if(!permitted()||!samePage(fresh))throw unavailable();
                };
                await verify();
                const ms=Math.floor(Math.min(1500,until-performance.now()));
                if(ms<1)throw unavailable();
                const image=await bounded(screenshot(ms),AbortSignal.timeout(ms));
                try{await verify();return image;}
                catch(error){image.fill(0);throw error;}
              }:undefined;
            try{
              await waitDecision(timing.intent==='entry'?'entry':'wait',
                origin?'dispatched':'undeclared',route,sameFrames,end,0,capture);
            }finally{offered=false;}
          }
          else if(!observeOnly&&eligible<4)await waitDecision('entry','observing',route,sameFrames,end);
        }
        // Re-read after the fourth-frame diagnostic. Keep the original
        // deadline and predicate, even if the gesture receipt is lost.
        if(outside>=5&&performance.now()-outsideSince>=(timing.stableMs??0)){
          if(scrolled)throw Error(scrolled===current?'SCROLL_STOPPED · 滚动后仍在原位置，请核对可见范围':
            'SCROLL_STOPPED · 已滚动一次，目标仍在可见区域外，请重新核对画面');
          let pan;
          try{pan=regionPan(tree,viewport.direction,viewport.region);}
          catch(error){
            scrollFrames=outside;
            scrollReceipt='not-sent';
            throw error;
          }
          const remaining=end-performance.now();
          if(remaining>0){
            scrolled=current;
            scrollFrames=outside;
            outside=0;
            previousScene=undefined;
            sameFrames=0;
            try{
              await scrollOnce(viewport.direction,options(remaining),pan);
              scrollReceipt='received';
            }catch(error){
              helper=error?.helper;
              scrollReceipt=error?.targetDispatch==='not-started'?'not-sent':'unknown';
              if(error?.code!=='ACTION_UNCERTAIN'||!error.reason)throw error;
              // The driver can lose the receipt even when the list moved.
              // Reuse navigation's two fresh reads, never issue a second gesture.
              const alternate=await reconcile('scroll',error,current,fresh=>{
                if(fresh.keyboard?.frame||fresh.postGestureOutcome==='no-effect'||stopWhen?.(fresh)===true)throw error;
                const hit=check(fresh);
                if(hit?.then){Promise.resolve(hit).catch(()=>{});throw error;}
                return hit===true&&fresh;
              },timing,Math.min(end,performance.now()+5000+(timing.stableMs??0)),initialGesture+1);
              return {alternate};
            }
            return {ok:false,observation};
          }
        }
        if(eligible>=4&&performance.now()-eligibleSince>=(timing.stableMs??0))
          return {alternate:{revision:current,choice,frames:eligible,readMs,bound:boundRoute(tree,false)}};
        // Once anything changed, even transiently, keep the full original
        // budget. A later return to the source cannot restart this diagnosis.
        if(watch&&(kind!=='native'||current!==watch.revision||watch.sequence!==sequence||
            watch.gesture!==gestureSequence||!idleRoute(tree,app,origin.site)||watch.from(tree)!==true))
          watch=undefined;
        if(watch){
          watch.since??=capturedAt;
          if(sameFrames>=4&&capturedAt-watch.since>=watch.unchangedMs&&performance.now()<end){
            active();
            const elapsedMs=Math.floor(capturedAt-watch.since);
            throw Object.assign(Error('NAVIGATION_UNCHANGED · 点击后连续 '+sameFrames+' 帧仍在原页，观察 '+elapsedMs+
              ' ms 未见跳转，先核对当前页面与目标，未重发操作'),{
              code:'NAVIGATION_UNCHANGED',effect:'unverified',
              waitProgress:{completed:sameFrames,matched:0,last:'unmet',sameFrames,route,elapsedMs}
            });
          }
        }
        return {ok,value:tree,observation,scrollOnly,sameFrames,
          checkViewport:!ios&&!scrolled&&outside>0&&outside<=4&&performance.now()-outsideSince>=(timing.stableMs??0)};
      } finally {
        clearTimeout(timer);
        if(meter)meter.conditionMs+=performance.now()-start;
      }
    };
    try{
      const result=await poll(observe,timing,until);
      if(scrollReceipt)await recordScroll('reached');
      return result;
    }
    catch(error){
      if(scrollReceipt)await recordScroll('unconfirmed');
      if(internalTimeouts.has(error)&&sameFrames>=4&&error.waitProgress&&error.phase!=='condition'){
        Object.assign(error.waitProgress,{sameFrames,route});
        error.message+=' · 末段连续 '+sameFrames+' 帧原生画面一致，核对 '+route;
        await sample('timeout');
      }
      if(error?.code==='WAIT_TIMEOUT'&&origin?.revision&&compared){
        const current=scene(compared);
        if(current){
          error.message+=' · 点击前后原生画面'+(current===origin.revision?'一致':'有变化');
          if(origin.site&&compared.nodes.some(n=>tapSite(n)===origin.site&&!blocked(compared,n)))
            error.message+=' · 原位置仍可见同名同类控件';
          if(origin.parent)error.message+=' · 点击目标标为不可点击，上层有可点击控件';
        }
      }
      throw error;
    }
  }
  async function waitUntil(check,timing,origin) {
    await waitPage(check,timing,undefined,false,origin);
    return true;
  }
  function publicWait(check,timing,origin,entryWait,readback){
    if(timing?.viewport!==undefined){
      const {viewport,...rest}=timing;
      const {direction,when,region}=viewport??{};
      if(!exclusiveOperation||entryWait||rest.observeOnly||rest.entry||rest.navigate||rest.from||rest.assist||
        !['up','down'].includes(direction)||typeof when!=='function')
        throw Error('PAGE_ROUTE · 可见范围滚动需要独立的方向和页面判断，不与只读观察或入口导航混用');
      if(readback||origin)return waitPage(check,rest,undefined,true,origin??{});
      return waitPage(check,rest,undefined,true,undefined,undefined,undefined,{direction,when,region});
    }
    if(!entryWait)return waitPage(check,timing,undefined,timing?.observeOnly===true,origin);
    if(typeof timing.entry!=='function'||timing.observeOnly||timing.navigate!==undefined||
      timing.from!==undefined||timing.unchangedMs!==undefined)
      throw Error('PAGE_ROUTE · 需要明确的入口判断，不能与其他导航或只读观察混用');
    // A separate tap just ran. A missing acknowledgement or scene does
    // not let its readback authorize another tap.
    if(readback)return waitPage(check,timing,undefined,true,origin??{});
    return ensurePage(check,timing);
  }
  // The opt-in entry classifier is separate from arbitrary wait predicates.
  // A route never grants a second action, even on a different source page.
  async function ensureEntry(check,entry,{assist,...timing}){
    const end=deadline(timing);
    const goal=tree=>{
      if(otherApp(tree,app))throw blockedError('covered',{reason:'frame'});
      const result=check(tree);
      if(typeof result!=='boolean')throw Error('PAGE_ROUTE · 入口目标必须同步返回布尔值');
      return result;
    };
    let suggestion,source,sourceChanged=false,unboundHeader=false;
    const classify=tree=>{
      if(source&&scene(tree)!==source)sourceChanged=true;
      if(sourceChanged)return 'unknown';
      unboundHeader=false;
      const action=entry(tree,suggestion);
      if(['pending','unknown','back'].includes(action))return action;
      if(action?.tap&&Object.keys(action).length===1)return {tap:action.tap};
      if(ios&&action?.backButton&&Object.keys(action).length===1&&
          Object.keys(action.backButton).length===1&&typeof action.backButton.title==='string'){
        const title=action.backButton.title.trim();
        unboundHeader=!title||!headerBack(tree,app,title);
        return unboundHeader?'unknown':{backButton:{title}};
      }
      throw Error('PAGE_ROUTE · 入口须同步返回 pending、unknown、back 或唯一导航控件');
    };
    const stopped=(code,frames,detail)=>Object.assign(Error(code+' · '+detail+' · 连续 '+frames+' 帧原生画面一致'),{
      code,waitProgress:{sameFrames:frames,route:'native'},
      ...(code==='PAGE_ROUTE_UNKNOWN'?{targetDispatch:'not-started'}:{effect:'unverified'})
    });
    let result=await waitPage(goal,timing,end,false,undefined,undefined,classify);
    if(result.nodes)return result;
    // The original conversation can suggest one interpretation, never a
    // gesture or ref. Only before dispatch, with a fresh check on the same
    // scene and the same deadline. Do not resolve dialogs while waiting.
    const candidates=Array.isArray(assist?.options)?assist.options.length:0;
    // Rechecking a proposed route takes four fresh observations and a
    // dispatch frame. Include the actual cost of reading this device.
    const reserve=Math.ceil(5*result.readMs+Math.max(3*(timing.intervalMs??250),timing.stableMs??0));
    const reason=result.choice!==JSON.stringify('unknown')?'local':
      unboundHeader?'unbound':!candidates?'no-candidates':!sink?.resolveEntry?'unavailable':
      end-performance.now()<=reserve?'budget':'assist';
    await waitDecision('entry',reason,'native',result.frames,end,candidates);
    if(reason==='assist'){
      source=result.revision;
      active();
      // The tracker has reserved this connection. Take at most one image
      // without re-entering it. Don't publish an unbound or stale frame.
      const captureUntil=end-reserve;
      let captured=false,imageChanged=false,conditionFailure;
      const capture=allScreens&&result.bound&&captureUntil-performance.now()>2*result.readMs?
        async()=>{
          if(captured||sink.hidden?.()||sink.blocked?.())throw Error('ENTRY_IMAGE_UNAVAILABLE');
          captured=true;
          const verify=async()=>{
            const tree=await page(null,captureUntil);
            active();
            try{
              if(timing.stopWhen?.(tree)===true)throw Error('WAIT_BLOCKED · 页面已进入指定的终止状态');
              if(boundRoute(tree,false)&&scene(tree)===source&&!goal(tree))return;
            }catch(error){conditionFailure=error;}
            sourceChanged=imageChanged=true;
            throw Error('ENTRY_IMAGE_CHANGED');
          };
          await verify();
          const ms=Math.floor(Math.min(5000,captureUntil-performance.now()-result.readMs));
          if(ms<1)throw Error('ENTRY_IMAGE_UNAVAILABLE');
          const image=await bounded(screenshot(ms),AbortSignal.timeout(ms));
          try{await verify();return image;}
          catch(error){image.fill(0);throw error;}
        }:undefined;
      const verify=async hint=>{
        active();
        if(imageChanged||performance.now()>=end)return false;
        suggestion=hint;
        const next=await waitPage(goal,timing,end,true,undefined,undefined,classify);
        active();
        if(!next.nodes&&next.choice===JSON.stringify('unknown'))return false;
        result=next;
        return true;
      };
      let accepted;
      try{accepted=await sink.resolveEntry(assist,Math.floor(end-performance.now()),verify,capture,reserve);}
      catch(error){if(!imageChanged)throw error;}
      active();
      if(conditionFailure)throw conditionFailure;
      if(imageChanged){
        const current=await waitPage(goal,timing,end,true,undefined,undefined,()=> 'unknown');
        if(current.nodes)return current;
        throw stopped('PAGE_ROUTE_UNKNOWN',current.frames,'截图期间页面已变化，未使用旧建议');
      }
      if(!accepted)throw stopped('PAGE_ROUTE_UNKNOWN',result.frames,'未确认入口，未执行导航');
      if(result.nodes)return result;
    }
    const {revision,choice,frames}=result;
    const action=JSON.parse(choice);
    const record=async (outcome,receipt)=>{
      try{
        await sink?.entryResult?.({frames,action:action==='unknown'?'none':action==='back'?'back':'tap',receipt,outcome});
      }catch{/* An observation must not authorize or replay navigation. */}
    };
    active();
    if(action==='unknown'){
      await record('unknown','not-sent');
      throw stopped('PAGE_ROUTE_UNKNOWN',frames,unboundHeader?'未能核实标题同行唯一可用的无名返回控件，未点击或侧滑':'未识别当前入口，保留现场，未执行导航');
    }
    // Refresh on dispatch. Neither a refs-only change nor an earlier matching
    // title proves that the source and target still belong to this operation.
    const tree=await page(null,end);
    if(timing.stopWhen?.(tree)===true)throw Error('WAIT_BLOCKED · 页面已进入指定的终止状态');
    if(!idleRoute(tree,app)||scene(tree)!==revision||goal(tree)||JSON.stringify(classify(tree))!==choice){
      // A late arrival is valid, but never act on a changed dispatch frame.
      const current=await waitPage(goal,timing,end,true,undefined,undefined,classify);
      await record(current.nodes?'reached':'changed','not-sent');
      if(current.nodes)return current;
      throw stopped('PAGE_ROUTE_UNKNOWN',current.frames,'入口核验时页面已变化，未执行导航');
    }
    let uncertain=false,detail='';
    if(action==='back'){
      const remaining=end-performance.now();
      if(remaining<=0)throw waitTimeout('返回前核验超时');
      const request=options(Math.min(30000,remaining));
      try{
        await gesture('返回',()=>issue('back',()=>bounded(Promise.resolve(client.command.back(request)),request.signal)));
      }catch(error){
        if(error?.details?.dispatched==='no'||error?.code==='ACTION_BLOCKED'||String(error?.code).startsWith('DEVICE_'))throw error;
        const reason=error?.details?.reason;
        if(ios&&reason==='back_swipe_no_change')detail=' · 侧滑后驱动未发现画面变化';
        if(ios&&reason==='back_swipe_unverified')detail=' · 驱动未能核实返回效果';
        uncertain=true;
      }
    }else{
      const node=action.backButton&&headerBack(tree,app,action.backButton.title);
      if(action.backButton&&!node)throw stopped('PAGE_ROUTE_UNKNOWN',frames,'返回控件已变化，未发送操作');
      const found=node?{status:'ready',node,tree}:measureTree(()=>match(tree,action.tap));
      if(found.status!=='ready')throw blockedError(found.status,found.observation);
      const receipt=await act('tap',action.tap,undefined,true,undefined,{before:fresh=>fresh===tree,end,found});
      uncertain=receipt.outcome!=='done';
    }
    // Read back even if a reversible navigation lost its reply. The
    // observation is not permission to issue another gesture.
    let after;
    try{
      after=await waitPage(goal,timing,end,true,undefined,undefined,classify);
    }catch(error){
      if(!uncertain||!internalTimeouts.has(error))throw error;
    }
    await record(after?.nodes?'reached':'unconfirmed',uncertain?'unknown':'received');
    active();
    if(uncertain&&!after?.nodes)throw Object.assign(Error('ACTION_UNCERTAIN · 入口导航回执不明，未确认目标，勿重复操作'+detail),{
      code:'ACTION_UNCERTAIN',effect:'unverified'
    });
    if(after.nodes)return after;
    throw stopped('PAGE_ROUTE_UNCHANGED',after.frames,'一次导航后未确认目标，先回读，未重发操作');
  }
  // The caller explicitly identifies both the destination and safe origins.
  // A loading or unrelated page never triggers navigation or a blind retry.
  async function ensurePage(check,{from,navigate,unchangedMs,entry,...timing}={}) {
    if(timing.assist!==undefined&&!entry)throw Error('PAGE_ROUTE · 仅入口识别可使用导航建议');
    if(entry!==undefined){
      if(typeof entry!=='function'||from!==undefined||navigate!==undefined||unchangedMs!==undefined||timing.observeOnly)
        throw Error('PAGE_ROUTE · 入口判断不能与其他导航或只读观察混用');
      return ensureEntry(check,entry,timing);
    }
    if(unchangedMs!==undefined)limit(unchangedMs,1,120000);
    if(!navigate&&unchangedMs===undefined)return waitPage(check,timing);
    if(typeof from!=='function'||typeof navigate!=='function')throw Error('PAGE_ROUTE · 需要出发页面条件和导航方法');
    const until=deadline(timing);
    let destination=false;
    const tree=await waitPage(t=>{
      destination=check(t);
      const origin=destination===false?from(t):false;
      if(typeof destination!=='boolean'||typeof origin!=='boolean')throw Error('PAGE_ROUTE · 页面条件应同步返回布尔值');
      return destination||origin;
    },timing,until);
    if(destination)return tree;
    // Only an acknowledged, single device.tap inside this route can arm
    // the fast path. Never infer dispatch from an arbitrary callback result.
    const watch=unchangedMs!==undefined&&pending.size===1&&idleRoute(tree,app)?
      {from,unchangedMs,revision:scene(tree),sequence:sequence+1,gesture:gestureSequence+1}:undefined;
    if(watch)watchingTap=watch;
    try{await navigate(tree);}
    finally{if(watch)watchingTap=undefined;}
    const confirmed=watch?.tap?.site&&watch.tap.revision===watch.revision;
    return waitPage(check,timing,until,false,watch?.tap,confirmed?watch:undefined);
  }
  // A lost transport reply never grants another gesture. Reconcile only
  // reversible navigation against the original goal, on two fresh frames.
  // Never infer a business write or a WebView change from a native scene.
  function boundRoute(tree,scroll){
    return idleRoute(tree,app,undefined,scroll)&&
      [tree.appId,tree.bundleId,tree.appBundleId,tree.attachedAppBundleId,
        tree.androidSnapshot?.foregroundWindowPackage].includes(app);
  }
  async function reconcile(kind,failure,source,goal,timing,end,sequence){
    active();
    const {reason}=failure;
    if(!source||reason==='cancelled'||reconciling||sending||draining.size||closing||
        sequence!==gestureSequence||performance.now()>=end)throw failure;
    reconciling=true;
    const started=performance.now();
    let previous,unchanged=0;
    let checkStationary=kind==='scroll'&&reason==='scroll_no_progress';
    try{
      const result=await poll(async until=>{
        const tree=await page(null,until);
        if(otherApp(tree,app)||tree.locked||tree.foreground===false||tree.nodes.some(isAlert)||
            permissionPrompt(tree)||tree.nodes.some(isWebView))throw failure;
        const key=boundRoute(tree,kind==='scroll')&&scene(tree);
        // An explicit no-progress signal plus an unchanged, idle source can
        // end reconciliation early. Any transition forfeits this shortcut,
        // even if the old screen later comes back. Keep the uncertain result.
        if(checkStationary){
          if(key!==source||tree.keyboard?.frame)checkStationary=false;
          else if(++unchanged>=4&&performance.now()-started>=Math.max(1000,timing.stableMs??0))
            throw failure;
        }
        const value=key&&key!==source&&goal(tree);
        // A positive stability interval already requires a later sample
        // with the same scene. Start it at the first verified scroll hit,
        // not the second. With no interval still require two fresh frames.
        const ok=!!value&&(previous===key||(kind==='scroll'&&timing.stableMs>0));
        previous=value?key:undefined;
        return {ok,key,value};
      },timing,end);
      active();
      const label=(kind==='tap'?'导航':'滚动')+'回执丢失 · 两次回读已确认目标';
      await sink?.note?.(label+(reason==='helper-parse'?' [helper-parse]':''),Math.round(performance.now()-started),false,kind);
      active();
      return result;
    }catch(error){
      if(error?.code==='DEVICE_STOPPED'||error?.code==='DEVICE_AUDIT')throw error;
      throw failure;
    }finally{reconciling=false;}
  }
  // Resolve from the dispatch frame only. An explicit region must never
  // fall back to a driver-selected surface (e.g. a nested carousel).
  function regionPan(tree,direction,region){
    if(region===undefined)return;
    const blocked=()=>Object.assign(Error('ACTION_BLOCKED · 未核实滚动区域，未发送手势'),
      {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started'});
    const viewport=tree.viewport;
    if(platform!=='android'||!['up','down'].includes(direction)||typeof region!=='function'||
      typeof client.interactions.pan!=='function'||!boundRoute(tree,true)||tree.keyboard?.frame||
      !Number.isFinite(viewport?.width)||!Number.isFinite(viewport?.height))throw blocked();
    const rect=region(tree);
    if(rect?.then){Promise.resolve(rect).catch(()=>{});throw blocked();}
    const {x,y,width,height}=rect??{};
    if(![x,y,width,height].every(Number.isFinite)||x<0||y<0||width<96||height<180||
      x+width>viewport.width||y+height>viewport.height)throw blocked();
    const down=direction==='down';
    return {x:Math.round(x+width/2),y:Math.floor(y+height*(down ? .88 : .12)),dx:0,
      dy:(down?-1:1)*Math.floor(height*.65),durationMs:460};
  }
  async function scrollOnce(direction,request,pull){
    let refusal;
    try{
      await issue('scroll',async()=>{
        try{
          const operation=pull?client.interactions.pan({...pull,...request}):
            client.interactions.scroll({direction,...request});
          return await bounded(Promise.resolve(operation),request.signal);
        }catch(error){
          // SDK 0.22.4 checks the top edge before pulling. Normalize only
          // explicit refusals here so the audit and the caller agree.
          const reason=error?.details?.reason;
          if(!pull&&direction==='refresh'&&['scroll_refresh_not_at_top','scroll_edge_capture_unreadable'].includes(reason)&&
            [undefined,'no'].includes(error.details.dispatched)&&!requestCancelled(error))
            refusal=Object.assign(Error('ACTION_BLOCKED · '+(reason==='scroll_refresh_not_at_top'?
              '列表未在顶部':'无法读出列表顶部')+'，未发送下拉刷新'),
              {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started',reason,details:{dispatched:'no'}});
          throw refusal??error;
        }
      });
    }catch(error){
      if(error?.code==='DEVICE_STOPPED'||error?.code==='DEVICE_AUDIT'||/^DEVICE_BUSY/.test(error?.message))throw error;
      const reason=error?.details?.reason;
      if(refusal&&error===refusal)throw error;
      const marker=reason==='scroll_no_progress'?reason:lostReceipt(error);
      const helper=!ios&&marker==='helper-parse';
      if(error?.details?.dispatched==='no'){
        const failure=Object.assign(Error('ACTION_BLOCKED · 驱动未发送滚动操作'+(helper?' [helper-parse]':'')),
          {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started'});
        throw helper?helperFailure(failure,error.details):failure;
      }
      if(requestCancelled(error))throw cancelledGesture(error,'滚动');
      const failure=unknownGesture(direction==='refresh'?'refresh':'scroll',marker);
      throw helper?helperFailure(failure,error.details):failure;
    }
  }
  async function scrollTo(locator,{direction='down',maxScrolls=5,region,...timing}={}) {
    if(!['up','down','left','right'].includes(direction))throw Error('INVALID_SCROLL · 滚动方向无效');
    limit(maxScrolls,0,30);
    let passes=0;
    const seen=new Set();
    return poll(async end=>{
      const tree=await page(dialogs??[],end);
      if(otherApp(tree,app)||tree.locked||tree.foreground===false)throw blockedError('covered',{reason:'frame'});
      const {status,node,observation}=measureTree(()=>match(tree,locator));
      if(status==='ambiguous'||status==='covered'||observation.reason==='uncertain-button-bounds')throw blockedError(status,observation);
      if(status==='ready'||status==='disabled')return {ok:true,key:JSON.stringify([fields(node),geometry(node.rect)]),value:node};
      if(status==='unknown')return {ok:false,status,observation};
      if(!canInspectViewport(tree))throw blockedError('unknown',observation);
      if(passes>=maxScrolls)throw blockedError(status,observation);
      const key=JSON.stringify(tree.nodes.filter(visible).map(n=>[fields(n),geometry(n.rect)]));
      if(seen.has(key)||tree.postGestureOutcome==='no-effect')throw Error('SCROLL_STOPPED · 页面没有变化或已回到原位置');
      seen.add(key);
      passes++;
      const pan=regionPan(tree,direction,region);
      const remaining=end-performance.now();
      if(remaining<=0)throw observationError(waitTimeout('滚动前核验超时'),observation);
      const request=options(remaining);
      const source=boundRoute(tree,true)&&scene(tree),sequence=gestureSequence+1;
      try{await scrollOnce(direction,request,pan);}
      catch(error){
        if(error?.code!=='ACTION_UNCERTAIN'||!error.reason)throw error;
        const alternate=await reconcile('scroll',error,source,current=>{
          const found=measureTree(()=>match(current,locator));
          if(found.status==='missing')return;
          const target=found.node;
          if(!['ready','disabled'].includes(found.status)||found.matchedBy==='word-separators'||
              !uniqueRef(current,target)||(!target.rect&&target.hittable!==true)||overlappingAction(current,target)||
              [target.packageName,target.bundleId].some(id=>id&&id!==app))throw error;
          return target;
        },timing,end,sequence);
        return {alternate};
      }
      return {ok:false,status,observation};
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
  const allowNetwork=()=>process.env.TESTLAB_SKIP_CAPTURE!=='1'&&!sink?.hidden?.()&&!sink?.blocked?.();
  async function hybrid(request){
    const started=Date.now();
    try{
      const result=await runHybrid(request,{
        app,platform,serial,projectDir,iosPageLease,allowNetwork,active,
        webDispatch:(action,send)=>issue(action,send,true),
        match(tree,locator){
          const found=measureTree(()=>match(tree,locator));
          // An inaccessible exact candidate is not proof of absence. Do not
          // route around a hidden native control by invoking a web handler.
          if(found.status==='missing'){
            const candidates=(Array.isArray(locator)?locator:[locator]).map(selector);
            if(tree.nodes.some(n=>!n.systemBar&&!visible(n)&&candidates.some(accepts=>accepts(n))))
              return {...found,status:'hidden'};
          }
          return found;
        },
        snapshot:(end,signal)=>bounded(page(null,end),signal),
        valid:tree=>webViewAppMatches(tree,app)&&nativeObservation(tree).state==='stable'&&
          tree.foreground!==false&&!tree.locked&&!tree.visibility?.partial&&!permissionPrompt(tree)&&!tree.nodes.some(isAlert),
        region:tree=>visualTarget(tree,app,()=>true),
        async send({node,tree,segment},action,text,end,signal){
          const target=ios&&!segment&&action==='tap'?buttonTitle(tree,node)??node:node;
          requireActionFrame(tree,target);
          const opts=options(Math.max(1,end-performance.now()));
          const request={...opts,ref:'@'+target.ref.replace(/^@/,''),signal:AbortSignal.any([opts.signal,signal])};
          request.signal.throwIfAborted();
          await issue(action,()=>bounded(Promise.resolve(action==='tap'?client.interactions.press(request):
            client.interactions.fill({...request,text,textStdin:true})),request.signal));
          return {status:'sent'};
        },
      });
      if(result.channel==='web')await sink?.webTarget?.(result,Date.now()-started);
      else await sink?.note?.('混合页面 '+result.channel+' '+result.status,Date.now()-started,false);
      return result;
    }catch(error){
      if(error?.diagnostic)await sink?.webTarget?.(error.diagnostic,Date.now()-started);
      else await sink?.note?.('混合页面核验',Date.now()-started,true);
      throw error;
    }
  }
  async function sampleWebView({samePage,timeoutMs=15000}={}) {
    if(typeof samePage!=='function')throw Error('INVALID_OBSERVATION · 需要核实当前页面');
    const end=deadline({timeoutMs});
    const frames=[];
    const allowed=()=>allScreens&&!sink?.blocked?.();
    const finish=async state=>{
      if(state)frames.push({at:performance.now(),state});
      const summary=summarizeFrames(frames);
      await sink?.webView?.(summary);
      return summary;
    };
    if(!allowed())return finish('unavailable');
    let revision,signal;
    const read=async()=>visualTarget(await page(null,end),app,samePage);
    try{
      for(let i=0;i<2;i++){
        if(i){
          if(end-performance.now()<=500)return finish('timeout');
          await delay(500);
        }
        const target=await read();
        if(target.gap)return finish(target.gap);
        if(!target.revision||(i&&target.revision!==revision))return finish('unbound');
        revision=target.revision;
        if(!allowed())return finish('unavailable');
        const ms=end-performance.now();
        if(ms<=0)return finish('timeout');
        signal=options(ms).signal;
        const sample=async()=>{
          const bytes=await screenshot(ms);
          try{
            const at=performance.now();
            if(signal.aborted||bytes.length<24||
              Math.abs(bytes.readUInt32BE(16)-target.aspect*bytes.readUInt32BE(20))>0.01)return {at,state:'unknown'};
            return {at,state:await sampleRegion(bytes,target.region)};
          }finally{bytes.fill(0);}
        };
        const frame=await bounded(sample(),signal);
        const after=await read();
        if(performance.now()>=end)return finish('timeout');
        if(!allowed())return finish('unavailable');
        if(after.gap)return finish(after.gap);
        if(after.revision!==revision)return finish('unbound');
        frames.push(frame);
        if(frame.state!=='white')break;
      }
      return finish();
    }catch(error){
      return finish(signal?.aborted||performance.now()>=end||error?.code==='WAIT_TIMEOUT'?'timeout':'unavailable');
    }
  }
  async function observeWebView(request) {
    const expected={...request,app,includeNetwork:request?.includeNetwork===true&&allowNetwork()};
    const {samePage,startedAt,timeoutMs,blankLimitMs,region}=expected;
    const end=deadline({timeoutMs});
    if(!webIdentity.every(key=>webKey(expected[key]))||typeof samePage!=='function'||
      !Number.isFinite(startedAt)||startedAt<0||startedAt>performance.now()||
      (region!==undefined&&!webKey(region))||
      (blankLimitMs!==undefined&&(!region||!Number.isSafeInteger(blankLimitMs)||blankLimitMs<=0)))
      throw Error('INVALID_OBSERVATION · 请核实页面、上下文、步骤和时间范围');
    let native,signal;
    const check=async()=>{
      // Do not use the project's auto-dismiss policy during an observation.
      const tree=await page(null,end);
      native=nativeObservation(tree);
      const view=tree.nodes.find(isWebView);
      if(native.state!=='stable'||tree.visibility?.partial||native.webViews!==1||
        [tree.appId,tree.bundleId,view.bundleId,view.packageName].some(id=>id&&id!==app)||
        tree.nodes.some(isAlert)||permissionPrompt(tree)||blocked(tree,view)||
        samePage(tree)!==true)return;
      return scene(tree);
    };
    try{
      const revision=await check();
      if(!revision)return {native,status:'unbound'};
      if(typeof fallback?.observeWebView!=='function')return {native,status:'unavailable'};
      const allowRender=!!region&&!!screenshots&&!sink?.blocked?.();
      const from=performance.now();
      if(from>=end)return {native,status:'timeout'};
      signal=options(end-from).signal;
      const sample=await bounded(Promise.resolve(fallback.observeWebView({
        platform,app,signal,allowRender,includeNetwork:expected.includeNetwork===true,
        step:expected.step,startedAt,
      })),signal);
      // Reduce immediately, before a subsequent async read can mutate the sample.
      const facts=webFacts(sample,expected,from,performance.now(),allowRender&&!sink?.blocked?.());
      if(await check()!==revision)return {native,status:'changed'};
      if(performance.now()>=end)return {native,status:'timeout'};
      return {native,...facts};
    } catch(error){
      return {native,status:signal?.aborted||performance.now()>=end||error?.code==='WAIT_TIMEOUT'?'timeout':'unavailable'};
    }
  }
  // Compare the original native scene AND the resolved control, including
  // an iOS button's equivalent title. Refs are capture-local, never identity.
  function navigationKey(found,target,revision){
    const {tree,node}=found;
    if(!revision||tree.keyboard?.frame||found.matchedBy==='word-separators'||
      ![node,target].every(n=>n.rect&&visible(n)&&uniqueRef(tree,n)&&!n.textClipped&&
        !n.editable&&!n.password&&!blocked(tree,n)&&Object.values(fields(n)).some(v=>typeof v==='string'&&v.trim())))return;
    const key=n=>[tree.nodes.indexOf(n),n.index,n.parentIndex,n.pid,n.packageName,n.bundleId,n.role,n.clickable];
    return JSON.stringify([revision,tree.pid,key(node),key(target)]);
  }
  async function refreshNavigation(locator,before,timing,end,trace,reason,elapsed){
    const blocked=Object.assign(Error('ACTION_BLOCKED · '+actionReasons.get(reason)+'，驱动确认未派发，未能安全复核原目标'),
      {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started',reason});
    const meter=deviceReads.getStore();
    meter.navigationRefusal=reason;
    meter.tapPhase='recheck';
    const {key}=trace;
    const current=()=>key&&trace.sequence===gestureSequence&&pending.size===1&&
      !sending&&!closing&&!draining.size&&performance.now()<end;
    if(!current()||reconciling)throw blocked;
    reconciling=true;
    try{
      await sink?.note?.('导航'+actionReasons.get(reason)+' · 驱动确认未派发',elapsed,false,'navigation-refused');
      // Even a ready accessibility frame can precede the driver's hit test.
      // Require two or more matching frames spanning a real stability interval.
      const stableMs=Math.max(250,timing.stableMs??0);
      const until=Math.min(end,performance.now()+2000+stableMs);
      if(until-performance.now()<=stableMs)throw blocked;
      return await poll(async until=>{
        if(!current())throw blocked;
        const tree=await page(null,until);
        if(!boundRoute(tree,false)||tree.keyboard?.frame)throw blocked;
        const found=match(tree,locator);
        // Only the original control's own transient hit state may change.
        // Never dismiss an overlay, wait through another page or use a
        // normalized tree to dispatch an action.
        const transient=found.status==='covered'&&['hit','interaction','occluded'].includes(found.observation.reason);
        if(found.status!=='ready'&&!transient)throw blocked;
        const target=ios&&!found.segment?buttonTitle(tree,found.node)??found.node:found.node;
        requireActionFrame(tree,target,true);
        if(overlappingAction(tree,target)||!before(tree)||!current())throw blocked;
        if(transient){
          if(target!==found.node)throw blocked;
          const node={...target,interactionBlocked:undefined,coveredBy:undefined,hittable:undefined,userInteractionEnabled:undefined};
          const frame={...tree,nodes:tree.nodes.map(n=>n===target?node:n)};
          if(navigationKey({...found,node,tree:frame},node,scene(frame))!==key)throw blocked;
          return {ok:false};
        }
        if(navigationKey(found,target,scene(tree))!==key)throw blocked;
        return {ok:true,key,value:found};
      },{...timing,stableMs},until);
    }catch(error){
      if(error?.code==='DEVICE_STOPPED'||error?.code==='DEVICE_AUDIT')throw error;
      throw blocked;
    }finally{reconciling=false;}
  }
  // Variant names are observational hints only unless the project supplies
  // an object check on the dispatch frame and a separate effect check.
  async function tapVerified(locator,{before,after,navigation=false,...timing}={}) {
    if(typeof before!=='function'||typeof after!=='function')
      throw Error('VERIFICATION_REQUIRED · 需要对象与操作结果核验');
    if(typeof navigation!=='boolean')throw Error('VERIFICATION_REQUIRED · 导航声明无效');
    const end=deadline(timing);
    const trace={navigation};
    const meter=deviceReads.getStore();
    meter.tapPhase='before';
    const source=navigation?tree=>boundRoute(tree,false)&&before(tree)===true&&after(tree)===false:before;
    const destination=navigation?tree=>boundRoute(tree,false)&&after(tree)===true:after;
    const receipt=await act('tap',locator,undefined,true,undefined,{before:source,timing,end,trace});
    meter.tapPhase='after';
    if(navigation&&receipt.outcome==='unknown')
      return reconcile('tap',unknownGesture('tap',trace.reason),trace.origin?.revision,tree=>destination(tree)&&tree,timing,end,trace.sequence);
    let observed;
    try{
      // Never auto-dismiss a dialog while checking effects, including a lost reply.
      observed=await waitPage(destination,timing,end,true,trace.origin);
    }catch(error){
      if(error?.code==='DEVICE_STOPPED'||error?.code==='DEVICE_AUDIT')throw error;
      const detail=(trace.reason==='helper-parse'?' [helper-parse]':'')+
        (internalTimeouts.has(error)||readCancellations.has(error)?' · '+error.message:'');
      throw Object.assign(Error('ACTION_UNCERTAIN · 未核实操作结果，请先回读，勿重复点击'+detail,{cause:error}),
        {code:'ACTION_UNCERTAIN',effect:'unverified'});
    }
    if(receipt.outcome==='unknown')throw Object.assign(
      Error('ACTION_UNCERTAIN · '+(trace.cancelled?'操作请求已取消':'操作回执丢失')+'，已观察到目标状态，勿重复点击'+
        (trace.reason==='helper-parse'?' [helper-parse]':'')),
      {code:'ACTION_UNCERTAIN',effect:'observed',...(trace.cancelled&&{phase:'gesture'})});
    return observed;
  }
  async function act(action, locator, text, wait=true,accept,{before,timing,end,trace,found}={}) {
    if(!['tap','type','clear'].includes(action))throw Error('INVALID_ACTION · 无效设备动作');
    const budget=timing?.timeoutMs??(firstSnapshot?45000:15000);
    const beforeTap=error=>{
      if(action==='tap'&&error?.observation?.reason==='uncertain-button-bounds')error.targetDispatch='not-started';
      if(action==='tap'&&error?.code==='READ_FAILED')error.targetDispatch='not-started';
      if(action==='tap'&&(internalTimeouts.has(error)||readCancellations.has(error))){
        error.targetDispatch='not-started';
        error.message+=' · 目标点击尚未发送，等待预算 '+budget+' ms';
      }
      return error;
    };
    let match;
    try{match=found??await locate(locator,wait,true,timing,end);}
    catch(error){throw beforeTap(error);}
    if (!match) return {outcome:'stale'};
    const {node,tree} = match;
    const prompt=permissionPrompt(tree);
    const target=ios&&!match.segment&&action==='tap'&&!prompt ? buttonTitle(tree,node)??node : node;
    requireActionFrame(tree,target,trace?.navigation);
    if(before&&action==='tap'&&!prompt&&overlappingAction(tree,target))
      throw Object.assign(Error('LOCATOR_UNKNOWN · 两个独立控件的点击区域重叠，尚未点击。调整可见区域后重新核实目标'),
        {code:'LOCATOR_UNKNOWN',targetDispatch:'not-started'});
    const ref = '@'+target.ref.replace(/^@/,'');
    const position = action==='tap' ? point(tree,target) : undefined;
    if(accept&&!accept(tree))return {outcome:'stale'};
    if(match.matchedBy==='word-separators'&&(!before||prompt||
      (Array.isArray(locator)?locator:[locator]).some(item=>item.wordSeparators&&!item.sameRowAs&&!item.within)))
      throw Error('VERIFICATION_REQUIRED · 名称变体需要唯一对象范围及 tapVerified 前后核验');
    if(before&&before(tree)!==true)throw Error('TARGET_CHANGED · 当前页面或操作对象未核实');
    if(trace){
      trace.sequence=gestureSequence+1;
      const revision=scene(tree);
      if(trace.navigation&&!trace.refused)trace.key=navigationKey(match,target,revision);
      if(watchingTap&&revision===watchingTap.revision&&idleRoute(tree,app))trace.route=watchingTap;
      if(revision)trace.origin={revision,site:tapSite(target),parent:target.clickable===false&&ancestors(tree,target).some(n=>n.clickable===true)};
    }
    const remaining=before?end-performance.now():30000;
    if(remaining<=0)throw beforeTap(waitTimeout('操作前核验超时'));
    const request=options(Math.min(30000,remaining));
    const started=performance.now();
    // An uncertain or acknowledged action may already have reached the app.
    try {
      if (action==='tap') await issue('tap',()=>bounded(Promise.resolve(client.interactions.press({ref,...request})),request.signal));
      else await issue('fill',()=>client.interactions.fill({ref,text,textStdin:true,...request}));
      return {outcome:'done',...(prompt&&{permission:prompt.kind}),point:position};
    } catch (error) {
      if(error?.code==='DEVICE_AUDIT'||error?.code==='DEVICE_STOPPED'||/^DEVICE_BUSY/.test(error?.message))throw error;
      if(trace)trace.reason=lostReceipt(error);
      if(!ios&&requestCancelled(error)){
        const failure=cancelledGesture(error);
        if(wait&&(!before||failure.code==='ACTION_BLOCKED'))throw failure;
        if(trace)trace.cancelled=true;
        return {outcome:'unknown',reason:failure.message,point:position};
      }
      const reason=actionFailure(error);
      if(trace?.navigation&&!trace.refused&&error?.details?.dispatched==='no'&&
         ['target_covered','target_not_hittable'].includes(error.details.reason)&&trace.reason==='unknown'){
        trace.refused=true;
        const fresh=await refreshNavigation(locator,before,timing,end,trace,error.details.reason,Math.round(performance.now()-started));
        if(trace.sequence!==gestureSequence||pending.size!==1)throw Object.assign(Error(reason),
          {code:'ACTION_BLOCKED',targetDispatch:'not-started'});
        trace.reason=undefined;
        return act('tap',locator,undefined,true,undefined,{before,timing,end,trace,found:fresh});
      }
      if(trace?.navigation&&error?.details?.dispatched==='no')throw Object.assign(Error(reason),
        {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started'});
      if (wait&&(!before||error?.details?.dispatched==='no')) throw Error(reason??'ACTION_UNCERTAIN · 设备操作结果不确定，请核对现场');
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
    initialProcess=await processIdentity();
    // A managed unattended run cannot establish continuity retroactively.
    // Give a just-launched process one more read before any business writes.
    if(!ios&&shared&&runId&&sink?.auditDevice&&process.env.TESTLAB_TRIP_AUDIT&&!initialProcess){
      active();
      initialProcess=await processIdentity();
      active();
      if(!initialProcess)throw Object.assign(
        Error('DEVICE_PROCESS_UNKNOWN · 未能核实 Android 主进程归属和内核启动计数，无法证明进程连续运行。请检查设备连接、应用进程及系统读取权限。'),
        {code:'DEVICE_PROCESS_UNKNOWN',targetDispatch:'not-started'});
    }
    await checkNetwork('open');
    device={
      snapshot:()=>snapshot(),permissionPrompt:async()=>permissionPrompt(await snapshot()),page:()=>page(),returnTo,close,launch,
      bindAndroidForeground,androidCaptureCounts:async()=>({...captures}),
      network:()=>checkNetwork('check'),
      act:(action,locator,text,wait,accept)=>act(action,locator,text,wait,accept),
      async terminate(){
        if(foregroundBinding)throw Error('DEVICE_SCOPE · 绑定后禁止中途结束应用');
        const result=await issue('terminate',()=>client.apps.close({app,...options()}));
        terminated=true;
        return result;
      },
      async tap(locator,timing){
        const current=sequence,trace={};
        let result;
        try{result=await act('tap',locator,undefined,true,undefined,{timing,trace});}
        finally{if(trace.sequence===gestureSequence)tapAttempt=current;}
        if(result.outcome==='done'&&current===sequence){
          if(pending.size===1)previousTap=trace.origin;
          else if(trace.route?.sequence===sequence)trace.route.tap=trace.origin;
        }
        return result;
      },tapVerified,
      fill:(locator,text)=>act('type',locator,text),
      clear:locator=>act('clear',locator,''),
      dismissKeyboard:()=>gesture('收起键盘',()=>issue('keyboard',()=>client.command.keyboard({action:'dismiss',...options()}))),
      async scroll(direction='down',onPage) {
        if(!['up','down','left','right','refresh'].includes(direction))throw Error('INVALID_SCROLL · 滚动方向无效');
        let pull;
        if(onPage!==undefined){
          if(direction!=='refresh'||typeof onPage!=='function')throw Error('INVALID_SCROLL · 刷新需同步页面判断');
          const tree=await page(null);
          if(ios)pull=tablePull(tree);
          if(!boundRoute(tree,true)||tree.keyboard?.frame||tree.truncated||
            (ios&&(!pull||typeof client.interactions.pan!=='function'))||onPage(tree)!==true)
            throw Object.assign(Error('ACTION_BLOCKED · 未核实当前列表，未发送下拉刷新'),
              {code:'ACTION_BLOCKED',phase:'gesture',targetDispatch:'not-started'});
        }
        await scrollOnce(direction,options(),pull);
        return {outcome:'done'};
      },
      async back() {await gesture('返回',()=>issue('back',()=>client.command.back(options())));return {outcome:'done'};},
      async waitFor(locator,timing) {const {node}=await locate(locator,true,false,timing);return node;},
      async isVisible(locator) {return !!await locate(locator,false);},
      waitUntil,waitPage:publicWait,ensurePage,scrollTo,readFallback,observeWebView,sampleWebView,hybrid,
      async state(locator) {const tree=await snapshot();return summary(measureTree(()=>match(tree,locator)));},
      screenshot:()=>screenshot(),
    };
    if(runId&&serial===assigned)targets.set(device,{runId,platform,serial,app});
    if(sink){
      unregister=sink.register(track(()=>screenshot(5000)),allScreens?'all':screenshots);
      for(const [key,label] of Object.entries({tap:'点击',tapVerified:'点击并核验',fill:'输入',clear:'清空',waitFor:'等待元素',waitUntil:'等待状态',waitPage:'等待页面',ensurePage:'核对页面',scrollTo:'滚动定位',readFallback:'辅助读取',observeWebView:'核实网页',returnTo:'返回页面',page:'读取页面',launch:'打开应用',terminate:'关闭应用',dismissKeyboard:'收起键盘',scroll:'滚动',back:'返回',act:'设备操作'})){
        const call=device[key];
        device[key]=async(...args)=>{
          const started=Date.now();
          const actionLabel=key==='scroll'&&args[0]==='refresh'?'下拉刷新':label;
          try{
            const value=await call(...args);
            const meter=deviceReads.getStore();
            const detail=meter&&(meter.retry||meter.longestMs>=2000)?' · '+timingText(readTiming(meter)):'';
            await sink.note(actionLabel+detail,Date.now()-started,value?.outcome==='unknown',meter?.retry?'snapshot':undefined);
            return value;
          }catch(error){await sink.note(actionLabel,Date.now()-started,true);throw error;}
        };
      }
    }
    for(const key of Object.keys(device))if(key!=='close')device[key]=track(device[key],key==='sampleWebView'||key==='hybrid'||key==='bindAndroidForeground',key);
    if(shared&&runId&&expected===app&&assigned===serial&&process.env.TESTLAB_NAVIGATION===platform){
      // Keep one SDK session. Reject competing calls for the whole pause,
      // including callbacks captured before the request was published.
      navigators.set(device,async(inspect,choose,permit,signal)=>{
        if(navigating||closing||pending.size||foregroundBinding==='uncertain')return {reason:'device-busy'};
        navigating=true;
        const work=(async()=>{
          const current=()=>!closing&&!signal.aborted&&process.env.TESTLAB_RUN_ID===runId&&
            process.env.TESTLAB_DEVICE_STATE_DIR===shared&&process.env.TESTLAB_NAVIGATION===platform&&
            process.env[ios?'TESTLAB_IOS_UDID':'TESTLAB_ANDROID_SERIAL']===serial&&
            process.env[ios?'TESTLAB_IOS_APP_ID':'TESTLAB_ANDROID_APP_ID']===app;
          const observe=async()=>{
            const tree=await snapshot();
            const revision=scene(tree);
            if(!current()||!revision||tree.nodes.some(isAlert)||permissionPrompt(tree))return;
            const facts=inspect(tree);
            if(facts?.sameAccount!==true||facts.sameObject!==true||facts.samePage!==true||
              facts.unchanged!==true||typeof facts.reached!=='boolean')return;
            return {revision,reached:facts.reached};
          };
          const before=await observe();
          if(!before||before.reached)return {reason:'unsafe-context'};
          const choice=await choose();
          if(!choice.suggestion)return choice;
          const direction=choice.suggestion;
          if(!current()||!['up','down','left','right'].includes(direction))return {reason:'navigation-unavailable'};
          const authorized=await permit(direction);
          if(!authorized||!current())return {reason:'navigation-expired'};
          const fresh=await observe();
          if(!fresh||fresh.reached||fresh.revision!==before.revision)return {reason:'scene-changed'};
          if(!current()||!authorized())return {reason:'navigation-expired'};
          let uncertain=false;
          try {await issue('scroll',()=>client.interactions.scroll({direction,...options()}));}
          catch {uncertain=true;}
          // A lost acknowledgement may still have moved the view. Never retry
          // the gesture. Check the actual postcondition and the original rule.
          for(let poll=0;poll<4&&current();poll++){
            if(poll)await delay(200,undefined,{signal});
            const after=await observe();
            if(!after)break;
            if(after.reached)return {...choice,uncertain};
          }
          return {reason:'navigation-unconfirmed',uncertain};
        })();
        pending.add(work);
        try {return await work;}
        finally {pending.delete(work);navigating=false;}
      });
    }
    return device;
  } catch (error) {
    try {await close();}catch(cleanup){if(lease)throw cleanup;}
    throw error;
  }
}

// Only a stable test identity, never a password, phone number or session token.
export function testAccountTag(id) {
  if(typeof id!=='string'||!id.trim()||id.length>256)throw Object.assign(Error('WRITE_ACCOUNT · 未取得测试账号身份'),{code:'IDENTITY_MISSING'});
  return createHash('sha256').update('testlab-account\0').update(id.trim()).digest('hex').slice(0,16);
}

// A live, one-use connection is held until the agreed final state has been checked.
// Test code receives no token to reuse or serialize on the next attempt.
export function preflightTestData(device,retry,mode='write',disposition) {
  return connectGrant(device,undefined,retry,mode,true,disposition);
}
export function claimTestData(device,accountTag,retry,mode='write',disposition) {
  return connectGrant(device,accountTag,retry,mode,false,disposition);
}
export function accountTransition(device,retry,op,accountTag) {
  return connectGrant(device,accountTag,retry,'write',op);
}
async function connectGrant(device,accountTag,retry,mode,probe,disposition) {
  const target=targets.get(device);
  const path=process.env.TESTLAB_WRITE_SOCKET;
  const reasons=new Map([
    ['expired\n','WRITE_SCOPE_EXPIRED · 已超过本次写入时限，先核对运行状态'],
    ['target\n','WRITE_TARGET · 请核对设备、应用、环境、运行和操作模式'],
    ['identity\n','WRITE_ACCOUNT · 当前设备登录账号与本次绑定不一致'],
    ['busy\n','WRITE_BUSY · 账号或数据被占用或尚未恢复'],
    ['disposition\n','WRITE_DISPOSITION · 请核对本次授权与工程中保留现状的声明'],
  ]);
  const denied=line=>Error('WRITE_NOT_AUTHORIZED · '+(reasons.get(line)??'当前运行、设备、账号或尝试没有有效授权'));
  if(!target||!path||retry!==0||target.runId!==process.env.TESTLAB_RUN_ID)throw denied();
  const keep=disposition==='keep-current';
  if(disposition!==undefined&&(!keep||!['write','verify'].includes(mode)))throw denied('disposition\n');
  const socket=createConnection(path);
  socket.setEncoding('utf8');
  socket.on('error',()=>socket.destroy());
  let exchangeFailure;
  const exchange=(message,expected)=>new Promise((resolve,reject)=>{
    let line='';
    const timeout=setTimeout(()=>socket.destroy(),5000);
    const finish=ok=>{
      clearTimeout(timeout);
      socket.off('data',receive);
      socket.off('close',broken);
      if(ok)resolve(expected===null?line:undefined);
      else if(line==='ROUNDTRIP_BUDGET\n' && message.op==='trip' &&
          message.event?.kind==='intent' && message.event.action==='add' && message.event.phase==='business'){
        reject(Object.assign(Error('ROUNDTRIP_BUDGET'),{code:'ROUNDTRIP_BUDGET'}));
      }
      else {
        socket.destroy();
        exchangeFailure??=/^ROUNDTRIP_[A-Z]+\n$/.test(line)?Error(line.trim()):denied(line);
        reject(exchangeFailure);
      }
    };
    const broken=()=>finish(false);
    const receive=chunk=>{
      line+=chunk;
      if(line.length>4194304)return finish(false);
      if(line.includes('\n'))finish(expected===null?!line.startsWith('ROUNDTRIP_'):line===expected+'\n');
    };
    if(socket.destroyed)return broken();
    socket.once('close',broken);
    socket.on('data',receive);
    socket.write(JSON.stringify(message)+'\n');
  });
  const context={...target,environment:process.env.TESTLAB_ENV,retry,mode,...(keep&&{supportsKeepCurrent:true})};
  if(['login','returnLogin','loginVerified'].includes(probe)){
    try{
      const value=await exchange({...context,op:probe,accountTag},probe==='loginVerified'?'verified':null);
      if(value)return JSON.parse(value);
    }catch{throw Error('ROUNDTRIP_LOGIN · 未获得本轮切换许可，核实原身份和待恢复数据');}
    finally{socket.destroy();}
    return;
  }
  if(probe) {
    try {await exchange({...context,op:'preflight'},keep?'available-keep-current':'available');}
    finally {socket.destroy();}
    return disposition;
  }
  await exchange({...context,accountTag},keep?'authorized-keep-current':'authorized');
  writeConnections.set(device,socket);
  async function finish(outcome) {
    try {
      if(outcome==='kept')await exchange({outcome,confirmed:true},'closed-kept');
      else await exchange({outcome},'closed');
      if(writeConnections.get(device)===socket)writeConnections.delete(device);
    } finally {socket.destroy();}
  }
  return {
    active:()=>targets.has(device)&&!socket.destroyed,
    async trip(event){
      const json=event==='open'||event==='pending'||event==='canAdd';
      const answer=await exchange({op:'trip',event},json?null:'recorded');
      if(json)return JSON.parse(answer);
    },
    async baseline(){
      const answer=await exchange({op:'baseline'},null);
      return JSON.parse(answer);
    },
    begin:(readOnly=false,baseline)=>exchange({op:'begin',...(readOnly&&{readOnly:true}),...(baseline!==undefined&&{baseline})},'begin'),
    cleanup:()=>exchange({op:'cleanup'},'recorded'),
    // Never allow an older truthy "verified" flag to certify intentional changes.
    finish:verified=>finish(verified===true&&!keep?'verified':'unverified'),
    ...(keep&&{finishKept:()=>finish('kept')}),
  };
}

// The report has a 2 MiB attachment budget. Transform the exact, already
// screened frame; capturing again could show an unrelated or sensitive page.
export async function reportImage(body,timeoutMs=4000) {
  const max=2*1024*1024;
  if(!Buffer.isBuffer(body)||!Number.isSafeInteger(timeoutMs)||timeoutMs<1)return;
  if(body.length<=max)return body;
  const png=body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const jpeg=data=>data[0]===0xff&&data[1]===0xd8&&data[2]===0xff;
  if(!png&&!jpeg(body))return;
  let dir;
  try {
    const signal=AbortSignal.timeout(Math.min(4000,timeoutMs));
    const {writeFile}=await import('node:fs/promises');
    const {execFile}=await import('node:child_process');
    const {promisify}=await import('node:util');
    dir=await mkdtemp(join(tmpdir(),'tl-image-'));
    const input=join(dir,png?'original.png':'original.jpg'),output=join(dir,'report.jpg');
    await writeFile(input,body,{mode:0o600,flag:'wx',signal});
    for(const [edge,quality] of [[0,90],[1920,86],[1440,82]]){
      const resize=edge?['-Z',String(edge)]:[];
      if(process.platform==='darwin')await promisify(execFile)('/usr/bin/sips',[...resize,'-s','format','jpeg','-s','formatOptions',String(quality),
        input,'--out',output],{signal,env:{TMPDIR:dir},maxBuffer:65536});
      else await promisify(execFile)('magick',[input,...(edge?['-resize',edge+'x'+edge+'>']:[]),'-quality',String(quality),output],
        {cwd:dir,signal,maxBuffer:65536});
      const result=await readFile(output,{signal});
      if(result.length<=max&&jpeg(result))return result;
    }
  } catch {return undefined;}
  finally {if(dir)await rm(dir,{recursive:true,force:true,maxRetries:2});}
}
