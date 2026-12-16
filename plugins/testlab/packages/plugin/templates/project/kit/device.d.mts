export type Locator = string | {strategy:'id'|'label'|'text', value:string};
export interface Device {
  tap(locator:Locator):Promise<unknown>;
  fill(locator:Locator, text:string):Promise<unknown>;
  clear(locator:Locator):Promise<unknown>;
  waitFor(locator:Locator):Promise<{label?:string, value?:string, text?:string}>;
  isVisible(locator:Locator):Promise<boolean>;
  screenshot():Promise<Buffer>;
  dismissKeyboard():Promise<unknown>;
  terminate():Promise<unknown>;
  launch():Promise<unknown>;
  close():Promise<void>;
}
export function openDevice(options:{
  platform:'ios'|'android', app:string, activity?:string, serial?:string, relaunch?:boolean
}):Promise<Device>;
