type Selector = string | {strategy:'id'|'label'|'text', value:string, role?:string, sameRowAs?:string|{strategy:'id'|'label'|'text',value:string,role?:string}, within?:string|{strategy:'id'|'label'|'text',value:string,role?:string}};
export type Locator = Selector | readonly Selector[];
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
  hittable?:boolean; interactionBlocked?:'covered'; rect?:Rect; editable?:boolean; password?:boolean;
}
export interface DeviceTree {
  nodes: DeviceNode[];
  viewport?:{width:number,height:number};
  truncated?:boolean;
  keyboard?:{frame?:Rect};
  postGestureOutcome?:'unsettled'|'no-effect'|'loading';
}
export interface DeviceState {
  status:'unknown'|'ambiguous'|'missing'|'covered'|'disabled'|'ready';
  matches:number; sensitive:boolean;
  enabled?:boolean; checked?:boolean; selected?:boolean; focused?:boolean;
}
export interface DeviceWait {timeoutMs?:number;intervalMs?:number;stableMs?:number}
type PageCondition=(tree:DeviceTree)=>boolean;
export interface PageWait extends DeviceWait {stopWhen?:PageCondition}
export function stateIn(tree:DeviceTree,locator:Locator):DeviceState;
export interface PermissionPrompt {
  kind:'paste'|'localNetwork'|'network'|'notifications'|'location'|'camera'|'microphone'|'photos'|'contacts'|'bluetooth'|'tracking'|'unknown';
  label:string;
}
export function permissionPrompt(tree:DeviceTree):PermissionPrompt|undefined;
export function sensitiveScreen(tree:DeviceTree):boolean;
export function testAccountTag(id:string):string;
export function preflightTestData(device:Device,retry:number,mode?:'write'|'verify'|'recover'):Promise<void>;
export function claimTestData(device:Device,accountTag:string,retry:number,mode?:'write'|'verify'|'recover'):Promise<{active():boolean;begin():Promise<void>;finish(verified:boolean):Promise<void>}>;
export interface Device {
  permissionPrompt():Promise<PermissionPrompt|undefined>;
  snapshot():Promise<DeviceTree>;
  page():Promise<DeviceTree>;
  returnTo(locator:Locator, options?:{back?:number, navigate?:()=>Promise<unknown>, restart?:boolean}):Promise<'current'|'back'|'navigate'|'restart'>;
  tap(locator:Locator):Promise<unknown>;
  fill(locator:Locator, text:string):Promise<unknown>;
  clear(locator:Locator):Promise<unknown>;
  waitFor(locator:Locator,timing?:DeviceWait):Promise<DeviceNode>;
  waitUntil(check:(tree:DeviceTree)=>boolean|Promise<boolean>,timing?:PageWait):Promise<true>;
  waitPage(check:(tree:DeviceTree)=>boolean|Promise<boolean>,timing?:PageWait):Promise<DeviceTree>;
  ensurePage(check:PageCondition,options?:PageWait & {from?:PageCondition,navigate?:(tree:DeviceTree)=>Promise<unknown>}):Promise<DeviceTree>;
  scrollTo(locator:Locator,options?:DeviceWait & {direction?:'up'|'down'|'left'|'right',maxScrolls?:number}):Promise<DeviceNode>;
  state(locator:Locator):Promise<DeviceState>;
  readFallback(source:'webview'|'ocr'):Promise<boolean|number>;
  isVisible(locator:Locator):Promise<boolean>;
  screenshot():Promise<Buffer>;
  dismissKeyboard():Promise<unknown>;
  scroll(direction?:'up'|'down'|'left'|'right'):Promise<{outcome:'done'}>;
  back():Promise<{outcome:'done'}>;
  terminate():Promise<unknown>;
  launch():Promise<unknown>;
  close():Promise<void>;
}
type Reader<T>=(args:{platform:'ios'|'android',app:string}&T)=>Promise<boolean|number>;
export function openDevice(options:{
  platform:'ios'|'android', app:string, activity?:string, serial?:string, relaunch?:boolean, screenshots?:boolean|'all'|'failures', dialogs?:readonly DialogRule[],
  fallback?:{webview?:Reader<{}>,ocr?:Reader<{image:Buffer}>}
}):Promise<Device>;
export function reportImage(body:Buffer):Promise<Buffer|undefined>;
