type ExactSelector = {strategy:'id'|'label'|'text',value:string,role?:string};
type Selector = string | ((
  | (ExactSelector & {wordSeparators?:false})
  | {strategy:'id'|'label',value:string,role:string,wordSeparators:true}
) & {sameRowAs?:string|ExactSelector,within?:string|ExactSelector,rowSegment?:never});
type RowText = ExactSelector & {strategy:'label'|'text'};
type SegmentSelector = ExactSelector & {
  role:string; rowSegment:{start:RowText;end:RowText};
  sameRowAs?:never;within?:never;wordSeparators?:never;
};
export type Locator = Selector | readonly Selector[] | SegmentSelector;
/** Opaque session, per-session increasing sequence and fixed facts only.
 * start is persisted before dispatch. done means a reply, not a business check. */
export interface DeviceAuditEvent {
  session:string;
  seq:number;
  kind:'launch'|'restart'|'terminate'|'tap'|'fill'|'scroll'|'back'|'keyboard'|'dialog'|
    'closed'|'retry'|'processChanged'|'processUnknown'|'processStable';
  phase:'start'|'done'|'blocked'|'unknown';
}
export interface DialogRule {
  app:string;
  title:string;
  kind:'paste'|'update'|'notice';
  button:string;
}
interface Rect {x:number;y:number;width:number;height:number}
export interface DeviceNode {
  index:number; parentIndex?:number; ref?:string; type?:string; role?:string; kind?:string;
  label?:string; value?:string; text?:string; identifier?:string; resourceId?:string; contentDescription?:string;
  visible?:boolean; visibleToUser?:boolean; enabled?:boolean; checked?:boolean; selected?:boolean; focused?:boolean;
  /** Accessibility hints do not establish rendered visibility. */
  clipsToBounds?:boolean; clipChildren?:boolean; userInteractionEnabled?:boolean; coveredBy?:unknown;
  hittable?:boolean; interactionBlocked?:'covered'; rect?:Rect; editable?:boolean; password?:boolean;
}
export interface DeviceTree {
  nodes: DeviceNode[];
  foreground?:boolean;
  locked?:boolean;
  viewport?:{width:number,height:number};
  visibility?:{partial?:boolean;reasons?:string[];visibleNodeCount?:number;totalNodeCount?:number};
  truncated?:boolean;
  keyboard?:{frame?:Rect};
  postGestureOutcome?:'unsettled'|'no-effect'|'loading';
}
export interface Navigation {
  device:Device;
  /** Check the original identity, target, page, baseline and visible goal on one fresh tree. */
  inspect:(tree:DeviceTree)=>{sameAccount:boolean;sameObject:boolean;samePage:boolean;unchanged:boolean;reached:boolean};
}
type Choice={suggestion?:string;reason?:string;uncertain?:boolean};
export function navigateOnce(navigation:Navigation,choose:()=>Promise<Choice>,
  permit:(direction:string)=>Promise<undefined|(()=>boolean)>,signal:AbortSignal):Promise<Choice>;
export interface DeviceState {
  status:'unknown'|'ambiguous'|'missing'|'covered'|'disabled'|'ready';
  matches:number; sensitive:boolean;
  matchedBy?:'exact'|'word-separators';
  observation?:{state:'incomplete'|'empty'|'unsettled'|'loading'|'stable';webViews:number;reason?:string};
  enabled?:boolean; checked?:boolean; selected?:boolean; focused?:boolean;
}
/** Android readTiming on wait, locator and action errors. Totals cover a single
 * public call. Helper samples are a subset of requestMs, not ADB transfer time. */
export interface DeviceReadTiming {
  requests:number; frames:number; requestMs:number; longestMs:number;
  treeMs:number; conditionMs:number; intervalMs:number;
  pendingRequestMs?:number; helperSamples?:number; helperMs?:number;
  presentationFailure?:'deadline'|'complexity'|'regular-invariant';
  retry?:'adb'|'accessibility'|'cancelled';
  failure?:'adb'|'accessibility'|'cancelled';
}
export interface DeviceWait {timeoutMs?:number;intervalMs?:number;stableMs?:number}
type PageCondition=(tree:DeviceTree)=>boolean;
export interface PageWait extends DeviceWait {stopWhen?:PageCondition;observeOnly?:boolean}
/** May inspect visible matches only. Never proves absence, list completeness or actionability. */
export function canInspectViewport(tree:DeviceTree):boolean;
export function stateIn(tree:DeviceTree,locator:Locator):DeviceState;
export interface PermissionPrompt {
  kind:'paste'|'localNetwork'|'network'|'notifications'|'location'|'camera'|'microphone'|'photos'|'contacts'|'bluetooth'|'tracking'|'unknown';
  label:string;
}
export function permissionPrompt(tree:DeviceTree):PermissionPrompt|undefined;
export function sensitiveScreen(tree:DeviceTree):boolean;
export function testAccountTag(id:string):string;
export function accountTransition(device:Device,retry:number,op:'login'|'returnLogin'):Promise<{
  from:string;to:string;login:{user:string;code:string;consent:boolean;channel:string}
}>;
export function accountTransition(device:Device,retry:number,op:'loginVerified',accountTag:string):Promise<void>;
export function preflightTestData(device:Device,retry:number,mode?:'write'|'verify'|'recover'):Promise<void>;
export function claimTestData(device:Device,accountTag:string,retry:number,mode?:'write'|'verify'|'recover'):Promise<{active():boolean;trip(event:'open'):Promise<{salt:string,exclude:string[]}>;
  trip(event:'pending'):Promise<{salt:string,events:Record<string,unknown>[]} | null>;
  trip(event:object):Promise<void>;baseline():Promise<string|null>;
  begin(readOnly?:boolean,baseline?:string):Promise<void>;cleanup():Promise<void>;finish(verified:boolean):Promise<void>}>;
interface WebViewScope {
  app:string; page:string; context:string; frame:string; generation:string; step:string;
  /** Node performance.now(), never device wall time. */
  at:number;
}
interface WebViewBinding extends WebViewScope {
  unique:boolean; foreground:boolean; unobscured:boolean;
}
interface WebViewCheck {
  page:string; context:string; frame:string; step:string; samePage:PageCondition;
  startedAt:number; timeoutMs?:number; region?:string; blankLimitMs?:number; includeNetwork?:boolean;
}
type ReadyState='loading'|'interactive'|'complete';
type WebTarget='visible'|'covered'|'hidden'|'missing'|'ambiguous';
type WebFailure='transport'|'http'|'timeout';
interface WebViewSample {
  before:WebViewBinding; after:WebViewBinding;
  dom?:{readyState:ReadyState;target?:WebTarget};
  /** blankSince requires continuous observation of the same unobstructed rendered area. */
  render?:WebViewScope & {region:string} & ({state:'content'}|{state:'blank';blankSince?:number});
  networkFailure?:WebViewScope & {kind:WebFailure};
}
type WebViewObservation={native?:DeviceState['observation']} & (
  | {status:'unbound'|'unavailable'|'timeout'|'changed'}
  | {status:'observed';readyState:ReadyState|'unknown';target:WebTarget|'unknown';
     render:'unknown'|'content'|'blank';blankMs?:number;display:'unverified'|'blank-limit-exceeded';
     networkFailure:WebFailure|'unknown'}
);
export interface WebViewTarget {
  origin:string; path:string; locator:ExactSelector;
  frame?:{id:string;path:string};
}
type WebEffect={locator:ExactSelector}&({text:string;value?:never}|{value:string;text?:never});
export type HybridRequest={samePage:PageCondition;timeoutMs?:number;signal?:AbortSignal;includeNetwork?:boolean}&
  ({native:Locator;web?:WebViewTarget}|{native?:never;web:WebViewTarget})&(
  | {action?:'inspect';text?:never;after?:never;observeMs?:number}
  | (({action:'tap';text?:never}|{action:'fill';text:string})&
     ({after:PageCondition}|{native?:never;web:WebViewTarget;after:WebEffect}))
);
export interface HybridResult {
  channel:'native'|'web'|'none';
  status:DeviceState['status']|'hidden'|'loading'|'unbound'|'changed'|'unavailable'|'cancelled'|'timeout'|'verified';
  readyState?:ReadyState; resources?:number; scriptErrors?:number; reason?:string;
  networkState?:'observed'|'disabled'|'unsupported'|'unavailable';
  network?:{requests:number;documentFailures:number;resourceFailures:number;httpFailures:number;transportFailures:number};
}
export interface Device {
  /** Writes require a new effect. Never repeat an ACTION_UNCERTAIN operation. */
  hybrid(request:HybridRequest):Promise<HybridResult>;
  permissionPrompt():Promise<PermissionPrompt|undefined>;
  snapshot():Promise<DeviceTree>;
  page():Promise<DeviceTree>;
  /** Android can confirm an expired back receipt by two fresh destination reads. No action replay. */
  returnTo(locator:Locator, options?:{back?:number, navigate?:()=>Promise<unknown>, restart?:boolean}):Promise<'current'|'back'|'navigate'|'restart'>;
  /** Timing applies to finding the target before the single press. */
  tap(locator:Locator,timing?:DeviceWait):Promise<unknown>;
  /** Check identity before dispatch, then observe the effect without replaying a tap. */
  tapVerified(locator:Locator,checks:DeviceWait & {before:PageCondition,after:PageCondition}):Promise<DeviceTree>;
  fill(locator:Locator, text:string):Promise<unknown>;
  clear(locator:Locator):Promise<unknown>;
  waitFor(locator:Locator,timing?:DeviceWait):Promise<DeviceNode>;
  waitUntil(check:(tree:DeviceTree)=>boolean|Promise<boolean>,timing?:PageWait):Promise<true>;
  waitPage(check:(tree:DeviceTree)=>boolean|Promise<boolean>,timing?:PageWait):Promise<DeviceTree>;
  ensurePage(check:PageCondition,options?:PageWait & {from?:PageCondition,navigate?:(tree:DeviceTree)=>Promise<unknown>}):Promise<DeviceTree>;
  scrollTo(locator:Locator,options?:DeviceWait & {direction?:'up'|'down'|'left'|'right',maxScrolls?:number}):Promise<DeviceNode>;
  state(locator:Locator):Promise<DeviceState>;
  /** Read-only native-region samples. spanMs is spacing, never continuous blank time. */
  sampleWebView(check:{samePage:(tree:DeviceTree)=>boolean;timeoutMs?:number}):Promise<{
    status:'white-sample'|'repeated-white'|'content-sample'|'changed'|'loading'|'unknown'|'timeout'|'unbound'|'unavailable';
    samples:number;whiteSamples:number;spanMs:number;
  }>;
  observeWebView(check:WebViewCheck):Promise<WebViewObservation>;
  readFallback(source:'webview'|'ocr'):Promise<boolean|number>;
  /** Uncertain button geometry throws LOCATOR_UNKNOWN. Use state() for evidence. */
  isVisible(locator:Locator):Promise<boolean>;
  screenshot():Promise<Buffer>;
  dismissKeyboard():Promise<unknown>;
  scroll(direction?:'up'|'down'|'left'|'right'):Promise<{outcome:'done'}>;
  back():Promise<{outcome:'done'}>;
  terminate():Promise<unknown>;
  /** Android brings the app forward like the launcher and attaches, so close() leaves it running.
   * A launch after terminate(), relaunch:true or a custom activity uses a driver-owned start. */
  launch():Promise<unknown>;
  /** Android only. offline means the device has no default network; connected does not prove the backend is reachable.
   * undefined means unknown. The kit records offline at open and close in the report. */
  network():Promise<'offline'|'connected'|undefined>;
  close():Promise<void>;
}
type Reader<T>=(args:{platform:'ios'|'android',app:string}&T)=>Promise<boolean|number>;
export function openDevice(options:{
  platform:'ios'|'android', app:string, activity?:string, serial?:string, relaunch?:boolean, screenshots?:boolean|'all'|'failures', dialogs?:readonly DialogRule[],
  fallback?:{
    webview?:Reader<{}>; ocr?:Reader<{image:Buffer}>;
    observeWebView?:(args:{platform:'ios'|'android';app:string;signal:AbortSignal;
      allowRender:boolean;includeNetwork:boolean;step:string;startedAt:number})=>Promise<WebViewSample|undefined>;
  }
}):Promise<Device>;
export function reportImage(body:Buffer):Promise<Buffer|undefined>;
