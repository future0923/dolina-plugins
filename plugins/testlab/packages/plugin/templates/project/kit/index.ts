import {reportImage, preflightTestData, claimTestData, testAccountTag, type Device, type DeviceState, type Locator} from './device.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test as base, expect } from '@playwright/test';
import type { APIResponse, TestInfo, TestStepInfo } from '@playwright/test';

interface Check {
  label: string;
  rule?: string;
  expected: unknown;
  actual: unknown;
  unit?: string;
}

// Callers select the business fields recorded in the report. Never collect transport headers or bodies wholesale.
interface HttpEvidence {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  response: APIResponse;
  startedAt: number; // performance.now() before sending the request
  requestFields?: Record<string, string | number | boolean | null>;
  responseFields?: Record<string, string | number | boolean | null>;
}

function fields(input: HttpEvidence['requestFields']) {
  return Object.fromEntries(Object.entries(input ?? {}).slice(0, 12).map(([key, value]) => [
    key.slice(0, 64), /authorization|cookie|password|secret|token|api.?key/i.test(key) ? '[已隐藏]' :
      typeof value === 'string' ? value.slice(0, 128) : value,
  ]));
}

function evidence(info: TestInfo, kind: string, data: unknown) {
  return info.attach(kind, { body: Buffer.from(JSON.stringify(data)), contentType: 'application/vnd.dolina.testlab+json' });
}

/** Compare only non-sensitive counts or flags after a successful read. */
export interface Precondition {
  label: string;
  actual: number | boolean;
  expected: number | boolean;
}

// Setup evidence must never count as a product assertion. Keep it in the
// existing observation stream and fail before any dependent operation.
async function precondition(info: TestInfo, {label,actual,expected}: Precondition) {
  const valid=(value:unknown)=>typeof value==='boolean' || Number.isFinite(value);
  if (!label.trim() || label.length>180 || !valid(actual) || !valid(expected) || typeof actual!==typeof expected)
    throw Error('前置条件需要名称和同类型的有限数值或布尔值');
  await base.step('前置条件 · '+label, async ()=>{
    const met=actual===expected;
    await evidence(info,'observe',{label,kind:'precondition',value:actual,expected,met});
    if (!met) throw Error(`前置条件未满足 · ${label}，需要 ${expected}，实际 ${actual}`);
  });
}

// The caller owns the test data and the definition of equivalence. Never
// serialize the captured baseline or infer restoration from a successful write.
export interface RestorePlan<T> {
  label:string;
  capture:()=>Promise<T>;
  restore:(before:T)=>Promise<void>;
  verify:(before:T)=>Promise<boolean>;
}
async function withRestore<T,R>(info:TestInfo, plan:RestorePlan<T>, work:()=>Promise<R>,begin?:()=>Promise<void>):Promise<R> {
  const {label,capture,restore,verify}=plan;
  if (!label.trim() || label.length>180 || ![capture,restore,verify].every(f=>typeof f==='function'))
    throw Error('需要完整的数据保护方案');
  const before=await base.step('记录初始状态 · '+label,()=>capture());
  if (before===undefined) throw Error('未取得初始状态，停止变更');
  const record=(value:string)=>evidence(info,'observe',{label,kind:'restore',value});
  await record('pending');
  // Refusal before work must never trigger even a compensating mutation.
  await begin?.();
  let result:R;
  const failures:unknown[]=[];
  try { result=await work(); } catch(error) { failures.push(error); }
  try {
    await base.step('恢复并回读 · '+label,async ()=>{
      const matches=await verify(before);
      if (matches!==true && matches!==false) throw Error('未取得明确的回读结果');
      if (matches===false) {
        let failure:unknown;
        try {await restore(before);} catch(error) {failure=error;}
        if (await verify(before)!==true) throw failure??Error('恢复后回读不一致');
      }
    });
    await record('verified');
  } catch(error) {
    failures.push(error);
    await record('unverified');
    throw new AggregateError(failures,'数据恢复未确认 · '+label+'，请先核对原状态并清理本次测试残留');
  }
  if (failures.length) throw failures[0];
  return result!;
}

interface TestAccount {
  device:Device;
  /** Read the active test account's stable identifier afresh on every call. */
  account:()=>Promise<string>;
  /** Fresh session-bound identifier. Return undefined to use the normal reader. */
  currentAccount?:()=>Promise<string|undefined>;
}
export interface TestDataPlan<T> extends RestorePlan<T>, TestAccount {}
export interface RecoveryCheck extends TestAccount {
  label:string;
  /** Compare a fresh read with a known, independently established baseline. */
  verify:()=>Promise<boolean>;
}
export interface RecoveryPlan extends RecoveryCheck {
  /** Freshly identify only data attributable to the original run. */
  owns:()=>Promise<boolean>;
  /** Recheck the exact target before changing it. Never replay the original operation. */
  restore:()=>Promise<void>;
}
async function reserveAccount(info:TestInfo,{device,account,currentAccount}:TestAccount,mode:'write'|'verify'|'recover') {
  const identity=async()=>{
    try{return testAccountTag((await currentAccount?.())??await account());}
    catch{throw Error('WRITE_ACCOUNT · 无法核对测试账号');}
  };
  await preflightTestData(device,info.retry,mode);
  const tag=await identity();
  const grant=await claimTestData(device,tag,info.retry,mode);
  const verifyIdentity=async()=>{
    if(!grant.active() || await identity()!==tag || !grant.active())throw Error('WRITE_ACCOUNT · 设备或账号已变化，请核实数据');
  };
  return {grant,verifyIdentity};
}

// A separate recovery attempt has no work callback. It must compare against
// the original baseline, not capture the dirty state as a new baseline.
async function checkRecovery(info:TestInfo,plan:RecoveryCheck,cleanup?:RecoveryPlan) {
  if(!plan.label?.trim()||plan.label.length>180||typeof plan.verify!=='function')throw Error('需要明确的数据恢复核验条件');
  if(cleanup && (typeof cleanup.owns!=='function'||typeof cleanup.restore!=='function'))
    throw Error('需提供测试数据归属核对和恢复操作');
  const {grant,verifyIdentity}=await reserveAccount(info,plan,cleanup?'recover':'verify');
  const record=(value:string)=>evidence(info,'observe',{label:plan.label,kind:'restore',value});
  let restored=false;
  try {
    await record('pending');
    let verified=await base.step('核验初始状态 · '+plan.label,()=>plan.verify());
    await verifyIdentity();
    if(verified===false && cleanup) {
      const owned=await base.step('核对原运行的测试数据 · '+plan.label,()=>cleanup.owns());
      if(owned!==true)throw Error('数据恢复未确认 · 无法确认残留归属，未执行清理');
      await verifyIdentity();
      await grant.begin();
      // A timeout after dispatch does not imply failure. Read back once,
      // never issue a second deletion just because the reply was lost.
      let failure:unknown;
      try {await base.step('清理原运行的测试数据 · '+plan.label,()=>cleanup.restore());}
      catch(error){failure=error;}
      await verifyIdentity();
      verified=await base.step('恢复后回读 · '+plan.label,()=>plan.verify());
      await verifyIdentity();
      if(verified!==true && failure)throw failure;
    } else if(verified===true) {
      await grant.begin();
    }
    if(verified!==true)throw Error('数据恢复未确认 · 请核对原始基线和残留归属，已授权清理可使用 lab.recoverTestData');
    await record('verified');
    restored=true;
  } catch(error) {
    await record('unverified');
    throw error;
  } finally {await grant.finish(restored);}
}

async function withTestData<T,R>(info:TestInfo, plan:TestDataPlan<T>, work:()=>Promise<R>) {
  if(!plan.label?.trim()||plan.label.length>180||![plan.capture,plan.restore,plan.verify,work].every(fn=>typeof fn==='function'))
    throw Error('需要完整的数据保护方案');
  const {grant,verifyIdentity}=await reserveAccount(info,plan,'write');
  let restored=false;
  try {
    return await withRestore(info,{
      label:plan.label,
      // reserveAccount just read the identity. verify() below rechecks it
      // immediately before restore. Never cache across project callbacks.
      capture:()=>plan.capture(),
      restore:before=>plan.restore(before),
      verify:async before=>{
        await verifyIdentity();
        const ok=await plan.verify(before);
        await verifyIdentity();
        restored=ok===true;
        return restored;
      },
    },work,async()=>{await verifyIdentity();await grant.begin();});
  } finally {await grant.finish(restored);}
}

export interface UserWaitOptions {
  /** Includes time spent paused. The enclosing test timeout still applies. */
  timeoutMs?: number;
  intervalMs?: number;
}

const waitMime = 'application/vnd.dolina.user-wait+json';

// A signal only schedules an observation. A successful observation is the
// sole way out of the step. Do not forward credentials or free text.
async function waitForUser(info: TestInfo, question: string, check: () => Promise<boolean>,
  {timeoutMs=180000, intervalMs=1000}: UserWaitOptions = {},
  capture?:(step:TestStepInfo,phase:string)=>Promise<void>) {
  question=question.trim();
  if (!question || question.length>180 || !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>300000
    || !Number.isInteger(intervalMs) || intervalMs<100) throw Error('Invalid user wait');
  const now=Date.now();
  const deadlineAt=Math.min(now+timeoutMs, info.timeout ? now+info.timeout : Infinity);
  if (deadlineAt<=now) throw Error('人工操作超时');
  const token=randomUUID();
  const dir=process.env.TESTLAB_INPUT_DIR;
  const report=(data:object)=>info.attach('user-wait',{contentType:waitMime,body:Buffer.from(JSON.stringify({token,...data}))});
  await base.step('人工操作 · '+question, async step=>{
    // Fast path for an already satisfied precondition.
    if (await check()===true) return;
    await capture?.(step,'人工操作前');
    if (!dir) throw Error('需要人工操作，请从交互会话运行');
    await report({question,deadlineAt,testTimeout:info.timeout});
    let revision=0, paused=false, due=Date.now()+intervalMs;
    while (Date.now()<deadlineAt) {
      try {
        const msg=JSON.parse(readFileSync(join(dir,token),'utf8'));
        if (Number.isSafeInteger(msg.revision) && msg.revision>revision) {
          revision=msg.revision;
          paused=msg.action==='pause';
          due=0;
          if (paused) await report({revision,state:'paused'});
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
      }
      if (!paused && Date.now()>=due) {
        const requested=due===0;
        if (await check()===true) {
          await capture?.(step,'人工操作后');
          return;
        }
        if (requested) await report({revision,state:'pending'});
        due=Date.now()+intervalMs;
      }
      const next=Math.min(deadlineAt,paused?Infinity:due,Date.now()+100);
      await new Promise(resolve=>setTimeout(resolve,Math.max(1,next-Date.now())));
    }
    throw Error('人工操作超时，尚未验证完成');
  },{timeout:deadlineAt-now});
}

// Per Playwright worker, only while the lab fixture is alive. Nested
// assertions normally share the enclosing action's image. Full capture is
// an explicit option on the test device and never changes text logging.
const sinkKey=Symbol.for('testlab.mobile.evidence');
type Camera = {take:()=>Promise<Buffer>, mode:boolean|'all'|'failures'};
type ShotReason = 'sensitive'|'unavailable'|'disabled'|'limit'|'oversize';
function recorder(info:TestInfo) {
  const context=new AsyncLocalStorage<{private:boolean, blocked:boolean, privateTail?:boolean, hiddenTail?:boolean, failureCaptured:boolean, step?:TestStepInfo}>();
  const cameras=new Set<Camera>();
  let count=0,bytes=0,logs=0,live=true,hadCamera=false;
  const note=async(label:string,durationMs:number,failed:boolean)=>{
    if(!live||context.getStore()?.private||context.getStore()?.hiddenTail||logs++>=150)return;
    await evidence(info,'observe',{kind:'device',label,durationMs,failed}).catch(()=>{});
  };
  const skipped=(reason:ShotReason)=>evidence(info,'observe',{kind:'screenshot',label:'截图未保存',reason}).catch(()=>{});
  const shoot=async(step:TestStepInfo|TestInfo,failed:boolean,phase?:string)=>{
    const scope=context.getStore();
    if(!live||!hadCamera||scope?.failureCaptured)return;
    if(cameras.size!==1)return skipped('unavailable');
    const [camera]=cameras;
    if(camera.mode==='failures'&&!failed)return;
    if(phase&&camera.mode!=='all')return;
    if(!camera.mode)return skipped('disabled');
    if(scope?.blocked||scope?.privateTail||((scope?.private||scope?.hiddenTail)&&camera.mode!=='all'&&camera.mode!=='failures'))return skipped('sensitive');
    // A late failure must still be recorded after the normal step budget.
    if(!failed&&(camera.mode==='all'?bytes>=96*1024*1024:count>=20))return skipped('limit');
    try {
      const raw=await camera.take();
      if(!raw?.length)return skipped('unavailable');
      const body=await reportImage(raw);
      if(!body)return skipped('oversize');
      const jpeg=body[0]===255&&body[1]===216;
      await step.attach((failed?'失败现场':phase??'步骤结束')+(jpeg?'.jpg':'.png'),{
        contentType:jpeg?'image/jpeg':'image/png',body
      });
      if(failed&&scope)scope.failureCaptured=true;
      count++;bytes+=body.length;
    } catch(error) {
      await skipped(error instanceof Error&&error.message.startsWith('SENSITIVE_SCREEN')?'sensitive':'unavailable');
    }
  };
  // Explicitly private work stays private even on a full-capture device.
  // A sensitive child can leave its screen visible to its enclosing action.
  // Protect that tail, but never inherit it as an explicit ban in a new step.
  const hideParent=(blocked:boolean)=>{
    const parent=context.getStore();
    if(parent){parent.hiddenTail=true;parent.privateTail||=blocked;}
  };
  const sensitive=<T>(work:()=>Promise<T>,blocked=true)=>{
    blocked||=!!context.getStore()?.blocked;
    hideParent(blocked);
    return context.run({private:true,blocked,failureCaptured:false,step:context.getStore()?.step},work);
  };
  const sink={note,
    hidden:()=>context.getStore()?.private||context.getStore()?.hiddenTail,blocked:()=>context.getStore()?.blocked||context.getStore()?.privateTail,
    dialog:()=>shoot(context.getStore()?.step??info,false,'弹窗处理前'),
    register(take:Camera['take'],mode:Camera['mode']=true){
      const camera={take,mode};
      hadCamera=true;
      cameras.add(camera);
      return ()=>cameras.delete(camera);
    }
  };
  const host=globalThis as typeof globalThis & {[sinkKey]?:typeof sink};
  host[sinkKey]=sink;
  return {
    sensitive,hidden:sink.hidden,
    stop(){live=false;cameras.clear();if(host[sinkKey]===sink)delete host[sinkKey];},
    async step<T>(title:string,body:()=>Promise<T>){
      const hidden=context.getStore()?.private;
      const parent=context.getStore();
      if(hidden)hideParent(false);
      return base.step(title,step=>context.run({private:!!hidden,blocked:!!parent?.blocked,failureCaptured:false,step},async()=>{
        try{const result=await body();await shoot(step,false);return result;}
        catch(error){await shoot(step,true);throw error;}
        finally{
          const child=context.getStore();
          if(parent&&child) {
            parent.hiddenTail||=child.hiddenTail;
            parent.privateTail||=child.privateTail;
            parent.failureCaptured||=child.failureCaptured;
          }
        }
      }));
    },
    shoot
  };
}

// Playwright serializes cases within each worker. Only the active fixture
// collects opaque method IDs, with a fresh set on every attempt.
const globals=globalThis as typeof globalThis & {__dolinaTestLabHelperHit?:(key:string)=>void};

export const test = base.extend<{ lab: {
  withTestData<T,R>(plan:TestDataPlan<T>, work:()=>Promise<R>):Promise<R>;
  verifyTestData(plan:RecoveryCheck):Promise<void>;
  recoverTestData(plan:RecoveryPlan):Promise<void>;
  state(label:string,device:Device,locator:Locator):Promise<DeviceState>;
  withRestore<T,R>(plan:RestorePlan<T>, work:()=>Promise<R>):Promise<R>;
  precondition(condition:Precondition):Promise<void>;
  waitForUser(question:string, check:()=>Promise<boolean>, options?:UserWaitOptions):Promise<void>;
  sensitive<T>(work:()=>Promise<T>):Promise<T>;
  step<T>(title: string, body: () => Promise<T>): Promise<T>;
  http(entry: HttpEvidence): Promise<void>;
  check(check: Check, attach?: (step: TestStepInfo) => Promise<void>): Promise<void>;
  observe(label: string, value: unknown, source: 'ui' | 'api' | 'db' | 'log'): Promise<void>;
} }>({
  lab: async ({}, use, info) => {
    const record=recorder(info);
    const hits=new Set<string>();
    const collect=(key:string)=>{
      if(hits.size<256 && /^[a-f0-9]{64}$/.test(key))hits.add(key);
    };
    if(process.env.TESTLAB_RUN_ID && !globals.__dolinaTestLabHelperHit)globals.__dolinaTestLabHelperHit=collect;
    try {await use({
      sensitive:record.sensitive,
      withTestData: (plan,work) => record.sensitive(()=>withTestData(info,plan,work),false),
      verifyTestData: plan => record.sensitive(()=>checkRecovery(info,plan),false),
      recoverTestData: plan => record.sensitive(()=>checkRecovery(info,plan,plan),false),
      async state(label,device,locator) {
        if(!label.trim()||label.length>80)throw Error('需要简短的状态名称');
        const value=await device.state(locator);
        if(!record.hidden()&&!value.sensitive)await evidence(info,'observe',{label,kind:'state',source:'ui',value});
        return value;
      },
      withRestore: (plan,work) => withRestore(info,plan,work),
      precondition: condition => precondition(info,condition),
      waitForUser: (question,check,options) => record.sensitive(()=>waitForUser(info,question,check,options,
        (step,phase)=>record.shoot(step,false,phase)),false),
      step: record.step,
      async http(entry) {
        const url = new URL(entry.response.url());
        const path = url.pathname.slice(0, 512);
        const scheme = ['https:', 'http:'].includes(url.protocol) ? url.protocol.slice(0,-1) : undefined;
        const traceId = entry.response.headers()['x-trace-id']?.slice(0, 128);
        await evidence(info, 'http', { label:entry.method + ' ' + path, method:entry.method, scheme, path,
          status:entry.response.status(), durationMs:Math.max(0,Math.round(performance.now() - entry.startedAt)),
          traceId, request:fields(entry.requestFields), response:fields(entry.responseFields) });
      },
      async check(check, attach) {
        await base.step(check.label, async step => {
          // Attach to this step before expect can throw.
          await attach?.(step);
          await evidence(info, 'check', check);
          try {expect(check.actual, check.label).toEqual(check.expected);}
          catch(error){if(!attach)await record.shoot(step,true);throw error;}
          if(!attach)await record.shoot(step,false,'断言现场');
        });
      },
      observe: (label, value, source) => evidence(info, 'observe', { label, value, source }),
    });}finally{
      if(globals.__dolinaTestLabHelperHit===collect)delete globals.__dolinaTestLabHelperHit;
      record.stop();
      if(hits.size)info.annotations.push({type:'_testlab.helpers',description:[...hits].join(',')});
    }
  },
});
export { expect };

// Opt-in entry points don't register a test in discovery or normal suites.
// Use the same helper and assertions as the full case, with a fresh fixture.
const debugIds=new Set<string>();
export function debugStep(id:string, title:string, body:Parameters<typeof test>[2]) {
  if(process.env.TESTLAB_DEBUG_STEP!==id || !process.env.TESTLAB_RUN_ID)return;
  if(!/^[A-Za-z][\w-]{0,63}$/.test(id)||debugIds.has(id))throw Error('DEBUG_STEP_ID · 调试步骤标识无效或重复');
  debugIds.add(id);
  test(title+' @tl-step-'+id, body);
}

// Local emulator only. Re-check the mapping on every attempt, including retries
// after a cold boot. Do not replace or remove another process's forwarding rule.
export async function withAndroidBackend<T>(
  devicePort: number, hostPort: number, run: () => Promise<T>,
): Promise<T> {
  const serial = process.env.TESTLAB_ANDROID_SERIAL;
  if (!serial || !/^emulator-[0-9]+$/.test(serial)) throw Error('请指定本次测试的 Android 模拟器');
  for (const port of [devicePort, hostPort]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('本地后端端口无效');
  }
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const adb = sdk ? join(sdk, 'platform-tools', 'adb') : 'adb';
  const reverse = async (...args: string[]) => {
    const {stdout} = await promisify(execFile)(adb, ['-s', serial, 'reverse', ...args],
      {encoding: 'utf8', timeout: 5000, maxBuffer: 65536});
    return stdout;
  };
  const device = 'tcp:' + devicePort, host = 'tcp:' + hostPort;
  const lookup = async () => (await reverse('--list')).split('\n')
    .map(row => row.trim().split(/\s+/)).find(row => row[1] === device)?.[2];
  const existing = await lookup();
  if (existing === host) return run();
  if (existing) throw Error('模拟器端口 ' + devicePort + ' 已映射到其他服务，已保留原映射');
  await reverse('--no-rebind', device, host);
  let completed = false;
  try {
    const result = await run();
    completed = true;
    return result;
  } finally {
    try {
      if (await lookup() === host) await reverse('--remove', device);
    } catch (error) {
      // Preserve the original test failure if the device went away.
      if (completed) throw error;
    }
  }
}
export { openDevice, stateIn, type PageWait, permissionPrompt, testAccountTag, type DeviceWait, type DeviceNode, type DeviceState, type PermissionPrompt, type Device, type Locator, type DialogRule, type DeviceTree } from './device.mjs';
