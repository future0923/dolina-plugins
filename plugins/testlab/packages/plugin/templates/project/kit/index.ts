import {runRoundTrip, inspectTripRecovery as inspectTrip, type RoundTripSnapshot, type RoundTripPlan, type RoundTripEvent} from './roundtrip.mjs';
import {accountTransition} from './device.mjs';
export type {RoundTripPlan, RoundTripGroup, RoundTripSnapshot, TripRecoveryInspection} from './roundtrip.mjs';
export {collectPages, classifyCandidatePage, type CandidatePage, type CandidatePageDecision} from './pages.mjs';
import {reportImage, type DeviceAuditEvent, preflightTestData, claimTestData, testAccountTag, navigateOnce, type Navigation, type Device, type DeviceState, type Locator} from './device.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { test as base, expect } from '@playwright/test';
import type { APIResponse, TestInfo, TestStepInfo } from '@playwright/test';

/** Inspect all original groups together. Keep the candidate private. Independently
 * verify ownership, current identity and permission before any cleanup. */
export function inspectTripRecovery(original:TripRecovery|undefined,frames:readonly RoundTripSnapshot[]) {
  return inspectTrip(original,frames,compareMembership);
}

// Pure selection over an independently verified snapshot. Never infer
// identity from labels or silently treat an unreadable baseline as empty.
export function selectCandidate<T>({complete,rows,exclude,key,eligible}:{
  complete:boolean; rows:readonly T[]; exclude:readonly string[];
  key:(row:T)=>string|undefined; eligible:(row:T)=>boolean
}):{status:'selected';id:string;row:T}|{status:'incomplete'|'ambiguous'|'none'} {
  const valid=(v:unknown):v is string=>typeof v==='string'&&!!v.trim();
  if(complete!==true||!Array.isArray(rows)||!Array.isArray(exclude))return {status:'incomplete'};
  const blocked=new Set<string>();
  for(const id of exclude){
    if(!valid(id))return {status:'incomplete'};
    blocked.add(id);
  }
  const byId=new Map<string,{row:T;duplicate:boolean}>();
  for(const row of rows){
    const id=key(row);
    if(!valid(id))return {status:'incomplete'};
    const prior=byId.get(id);
    if(prior)prior.duplicate=true;
    else byId.set(id,{row,duplicate:false});
  }
  let ambiguous=false;
  for(const [id,{row,duplicate}] of byId){
    if(blocked.has(id))continue;
    if(duplicate){ambiguous=true;continue;}
    const ok=eligible(row);
    if(typeof ok!=='boolean')return {status:'incomplete'};
    if(ok)return {status:'selected',id,row};
  }
  return {status:ambiguous?'ambiguous':'none'};
}

// A complete, order-independent membership check with multiplicity. No IDs
// leave this helper, and a match never grants ownership or triggers cleanup.
export function compareMembership({before,after,complete,added=[],removed=[]}:{
  before:readonly string[]; after:readonly string[]; complete:boolean;
  added?:readonly string[]; removed?:readonly string[]
}):'match'|'mismatch'|'incomplete' {
  if(complete!==true)return 'incomplete';
  const balance=new Map<string,number>();
  function count(ids:readonly string[],step:number) {
    if(!Array.isArray(ids))return false;
    for(const id of ids){
      if(typeof id!=='string'||!id.trim())return false;
      const n=(balance.get(id)??0)+step;
      if(n===0)balance.delete(id);
      else balance.set(id,n);
    }
    return true;
  }
  if(!count(before,1)||!count(removed,-1))return 'incomplete';
  // A newly added row must not conceal a removal missing from the baseline.
  const missingRemoval=[...balance.values()].some(n=>n<0);
  if(!count(added,1)||!count(after,-1))return 'incomplete';
  return !missingRemoval&&!balance.size?'match':'mismatch';
}

export type RecoveryEvidence=Readonly<{
  /** Current grant and identity match this target and operation. */
  authorized:boolean;
  /** A target-bound receipt for this change or independent ownership proof.
   * A count, label or successful response alone proves neither. */
  ownership:'receipt'|'verified'|'unknown'|'other';
  /** Undo can reverse only this change without overwriting other edits. */
  exactUndo:boolean;
  /** Fresh read of the affected state. A pending operation is unknown. */
  state:'changed'|'restored'|'unknown'|'conflict';
  undoAttempted:boolean;
  businessFailed:boolean;
}>;

/** Advice only. Keep the business verdict separately, including after a
 * successful cleanup. Never grants permission, writes or retries an undo. */
export function planRecovery(input:RecoveryEvidence):'verify'|'preserve'|'undo-once'|'restored' {
  if(input?.authorized!==true||input.state==='conflict'||input.ownership==='other')return 'preserve';
  if(input.state==='restored')return 'restored';
  if(input.state!=='changed'||input.undoAttempted!==false)return 'verify';
  if(input.ownership!=='receipt'&&input.ownership!=='verified')return 'verify';
  return input.exactUndo===true?'undo-once':'preserve';
}

type ProbeRow=Readonly<{id:string;name:string;eligible:boolean}>;
type ProbeRecord=Readonly<{id:string;value:string;other:string}>;
type ProbeSelection={status:'selected';id:string}|{status:'none'|'ambiguous'|'incomplete'};
type ProbeComparison='match'|'mismatch'|'incomplete';
type ProbeFn<T,R>=(sample:Readonly<T>)=>R|Promise<R>;
export type HelperProbe={seed?:number}&(
  | {kind:'candidate';run:ProbeFn<{rows:readonly ProbeRow[];exclude:readonly string[];complete:boolean},ProbeSelection>}
  | {kind:'membership';run:ProbeFn<{before:readonly string[];after:readonly string[];
      added:readonly string[];removed:readonly string[];complete:boolean},ProbeComparison>}
  | {kind:'edit';run:ProbeFn<{before:ProbeRecord;after:ProbeRecord;requested:string;complete:boolean},ProbeComparison>}
  | {kind:'recovery';run:ProbeFn<RecoveryEvidence,ReturnType<typeof planRecovery>>}
);

/** Public synthetic examples for an imported pure helper in a trusted test
 * project. No script loading, device access, authorization or formal credit.
 * A candidate may be any eligible unique ID not present in the baseline.
 * Edit changes only value, preserving id and other. */
export async function probeHelper(plan:HelperProbe) {
  const seed=plan?.seed===undefined?parseInt(randomUUID().slice(0,8),16):plan.seed;
  if(!plan||typeof plan.run!=='function'||!Number.isInteger(seed)||seed<0||seed>0xffffffff)
    throw Error('PROBE_INVALID · 需要纯函数和可选的 32 位无符号整数种子');
  const {kind,run}=plan;
  let checked=0;
  async function check(scenario:string,trial:()=>Promise<boolean>){
    // Keep callback errors, objects and arbitrary output outside the receipt.
    let ok=false;
    try {ok=await trial();} catch {}
    if(!ok)throw Error('PROBE_FAILED · '+kind+' / '+scenario+' · seed='+seed);
    checked++;
  }
  // Distinct synthetic keys. A fixed seed reproduces each small witness.
  const [a,b,c,d]=[0,1,2,3].map(n=>(Math.imul(seed+n,2654435761)>>>0).toString(36));
  if(kind==='candidate'){
    const row=(id:string,eligible=true)=>Object.freeze({id,name:d,eligible});
    const select=(name:string,rows:ProbeRow[],exclude:string[],expected:string[]|'ambiguous'|'none'|'incomplete',
      complete=true)=>check(name,async()=>{
      const result=await run(Object.freeze({rows:Object.freeze(rows),exclude:Object.freeze(exclude),complete}));
      return Array.isArray(expected)?result?.status==='selected'&&expected.includes(result.id):result?.status===expected;
    });
    await select('eligible',[row(a)],[],[a]);
    await select('excluded-first',[row(a),row(b)],[a],[b]);
    await select('reordered',[row(b),row(a)],[a],[b]);
    await select('disabled-first',[row(b,false),row(c)],[],[c]);
    await select('duplicate-id',[row(a),row(a,false),row(c)],[],[c]);
    await select('multiple-eligible',[row(c),row(a)],[],[a,c]);
    await select('ambiguous',[row(b),row(b)],[],'ambiguous');
    await select('none',[row(a),row(c,false)],[a],'none');
    await select('empty',[],[],'none');
    await select('incomplete',[row(a)],[],'incomplete',false);
  }else if(kind==='membership'){
    const compare=(name:string,before:string[],after:string[],expected:ProbeComparison,
      added:string[]=[],removed:string[]=[],complete=true)=>check(name,async()=>
      await run(Object.freeze({before:Object.freeze(before),after:Object.freeze(after),complete,
        added:Object.freeze(added),removed:Object.freeze(removed)}))===expected);
    await compare('empty',[],[],'match');
    await compare('reordered',[a,b,b],[b,a,b],'match');
    await compare('added',[a,b,b],[b,c,b,a],'match',[c]);
    await compare('same-count-substitution',[a,b,b],[a,b,c,c],'mismatch',[c]);
    await compare('wrong-id',[a],[d],'mismatch');
    await compare('multiplicity',[a,b,b],[a,a,b],'mismatch');
    await compare('not-added',[a],[a],'mismatch',[c]);
    await compare('removed',[a,b,b],[b,a],'match',[],[b]);
    await compare('wrong-removal',[a,b],[b],'mismatch',[],[b]);
    await compare('incomplete',[],[],'incomplete',[],[],false);
  }else if(kind==='edit'){
    const before=Object.freeze({id:a,value:b,other:c});
    const edit=(name:string,after:ProbeRecord,expected:ProbeComparison,complete=true)=>check(name,async()=>
      await run(Object.freeze({before,after:Object.freeze(after),requested:d,complete}))===expected);
    const changed={...before,value:d};
    await edit('changed',changed,'match');
    await edit('unchanged',{...before},'mismatch');
    await edit('wrong-value',{...changed,value:c},'mismatch');
    await edit('wrong-id',{...changed,id:b},'mismatch');
    await edit('other-changed',{...changed,other:d},'mismatch');
    await edit('incomplete',{...changed},'incomplete',false);
  }else if(kind==='recovery'){
    const base:RecoveryEvidence={authorized:true,ownership:'receipt',exactUndo:true,
      state:'changed',undoAttempted:false,businessFailed:true};
    const recover=(name:string,change:Partial<RecoveryEvidence>,expected:ReturnType<typeof planRecovery>)=>
      check(name,async()=>await run(Object.freeze({...base,...change}))===expected);
    await recover('normal',{businessFailed:false},'undo-once');
    await recover('business-failed',{},'undo-once');
    await recover('independent-owner',{ownership:'verified'},'undo-once');
    await recover('unknown-owner',{ownership:'unknown'},'verify');
    await recover('other-owner',{ownership:'other'},'preserve');
    await recover('unknown-result',{state:'unknown'},'verify');
    await recover('conflict',{state:'conflict'},'preserve');
    await recover('not-exact',{exactUndo:false},'preserve');
    await recover('revoked',{authorized:false},'preserve');
    await recover('already-restored',{state:'restored'},'restored');
    await recover('undo-attempted',{undoAttempted:true},'verify');
    await recover('undo-confirmed',{undoAttempted:true,state:'restored'},'restored');
  }else throw Error('PROBE_INVALID · 未知的验证类别');
  return {kind,seed,checked};
}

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

// Error messages, device text and arbitrary project error codes can contain credentials.
// Only carry known categories across the account reader and the report boundary.
const causes=new Map([
  ['DIALOG_BLOCKED','dialog-blocked'],['READ_CANCELLED','read-cancelled'],['READ_FAILED','read-failed'],
  ['ACTION_BLOCKED','action-blocked'],['ACTION_UNCERTAIN','action-uncertain'],
  ['PAGE_ROUTE_UNKNOWN','page-route-unknown'],['PAGE_ROUTE_UNCHANGED','page-route-unchanged'],
  ['ETIMEDOUT','timeout'],['WAIT_TIMEOUT','timeout'],['IDENTITY_MISSING','identity-missing'],
  ['LOCATOR_UNKNOWN','locator-unknown'],['LOCATOR_MISSING','locator-missing'],
  ['LOCATOR_AMBIGUOUS','locator-ambiguous'],['LOCATOR_DISABLED','locator-disabled'],
  ['LOCATOR_COVERED','locator-covered'],['ECONNRESET','disconnected'],['ECONNREFUSED','disconnected'],
]);
function safeCause(error:unknown) {
  const code=(error as {code?:unknown}|null)?.code;
  if(typeof code==='string' && causes.has(code))return causes.get(code)!;
  if(error instanceof Error && error.name==='TimeoutError')return 'timeout';
  if(error instanceof Error && ('matcherResult' in error||error.name==='AssertionError'))return 'assertion';
  return 'unknown';
}
function incident(info:TestInfo,label:string,phase:string,value:string) {
  return evidence(info,'observe',{kind:'incident',label,phase,value});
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

/** Classify only a prerequisite for this goal. Business expectations belong in lab.check. */
export type Readiness='ready'|'pending'|'missing'|'unknown';
export interface Prerequisite {
  label:string;
  /** Fresh read only. Missing means a known, safe starting point for recovery. */
  read:(signal:AbortSignal,suggestion?:string)=>Promise<Readiness>;
  /** Public, non-sensitive descriptions only. Recheck the original rule on a fresh read. */
  assist?:{rule:string,observed:string,options:readonly string[],navigation?:Navigation};
  /** Return unconfirmed only for a lost receipt. Arbitrary exceptions remain failures. */
  recover?:(signal:AbortSignal)=>Promise<void|'unconfirmed'>;
  timeoutMs?:number;
  intervalMs?:number;
}

// Kept out of the public prerequisite shape. Only the device holding the
// current entry observation can offer an image for a navigation decision.
type EntryFrame = (id:string,signal:AbortSignal)=>Promise<boolean>;
async function askSource(info:TestInfo,id:string,label:string,assist:NonNullable<Prerequisite['assist']>,remaining:number,signal:AbortSignal,frame?:EntryFrame) {
  const dir=process.env.TESTLAB_INPUT_DIR;
  if(!dir||process.env.TESTLAB_ASSISTANCE!=='1')return {reason:'unavailable'};
  const {rule,observed,options,navigation}=assist;
  if(!Array.isArray(options)||!options.length||options.length>8||new Set(options).size!==options.length||
    ![label,rule,observed,...options].every(s=>typeof s==='string'&&s.trim()&&s.length<=180))
    return {reason:'invalid-options'};
  const candidates=[...options];
  if(navigation&&(process.env.TESTLAB_NAVIGATION!==info.project.name||info.retry!==0||
    candidates.some(direction=>!['up','down','left','right'].includes(direction))))return {reason:'navigation-unavailable'};
  const action=navigation?'scroll':undefined;
  const token=randomUUID(),deadlineAt=Date.now()+Math.min(Math.floor(remaining),300000);
  const choose=async()=>{
    const pictured=frame&&await frame(id,signal);
    signal.throwIfAborted();
    if(Date.now()>=deadlineAt)return {reason:'timeout'};
    await info.attach('assistance',{contentType:'application/vnd.dolina.assistance+json',
      body:Buffer.from(JSON.stringify({token,id,deadlineAt,testTimeout:info.timeout,label,rule,observed,options:candidates,action,...(pictured&&{entryFrame:true})}))});
    while(Date.now()<deadlineAt){
      signal.throwIfAborted();
      try {
        const {option,action:reply}=JSON.parse(readFileSync(join(dir,'assist-'+token),'utf8'));
        if(!Number.isInteger(option)||option<0||option>=candidates.length)return {reason:'declined'};
        if(reply!==action)return {reason:'invalid-reply'};
        return {suggestion:candidates[option]};
      } catch(error) {
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      }
      await delay(100,undefined,{signal});
    }
    return {reason:'timeout'};
  };
  const permit=async(direction:string)=>{
    const claim=candidates.indexOf(direction);
    const until=Math.min(deadlineAt,Date.now()+5000);
    await info.attach('assistance',{contentType:'application/vnd.dolina.assistance+json',
      body:Buffer.from(JSON.stringify({token,id,claim}))});
    const path=join(dir,'navigate-'+token);
    const valid=()=>{
      try {
        const ticket=JSON.parse(readFileSync(path,'utf8'));
        if(ticket.claim!==claim||!Number.isSafeInteger(ticket.pid)||ticket.pid<=1||
          !Number.isSafeInteger(ticket.expires)||Date.now()>=Math.min(until,ticket.expires))return false;
        process.kill(ticket.pid,0);
        if(ticket.host!==undefined){
          if(!Number.isSafeInteger(ticket.host)||ticket.host<=1)return false;
          process.kill(ticket.host,0);
        }
        return true;
      }catch{return false;}
    };
    while(Date.now()<until){
      signal.throwIfAborted();
      if(valid())return valid;
      await delay(20,undefined,{signal});
    }
    return undefined;
  };
  return base.step('核实前提 · '+label,()=>navigation?navigateOnce(navigation,choose,permit,signal):choose());
}

// Attribute an effect only to a single observed method invocation inside an
// awaited callback. Outer wrappers, concurrent reads and later steps are separate.
type MethodSample={key?:string,ambiguous?:boolean};
const methodSample=new AsyncLocalStorage<MethodSample>();
function markEffect(info:TestInfo,sample:MethodSample,id:string) {
  if(sample.key&&!sample.ambiguous&&info.annotations.length<256)
    info.annotations.push({type:'_testlab.effect',description:sample.key+':'+id});
}

async function ensure(info:TestInfo,plan:Prerequisite,lifetime:AbortSignal,frame?:EntryFrame,reserve=0) {
  const {label,read,recover,timeoutMs=15000,intervalMs=250}=plan;
  if(!label?.trim()||label.length>180||typeof read!=='function'||(recover!==undefined&&typeof recover!=='function')||
    ![timeoutMs,intervalMs].every(n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647))
    throw Error('需要明确的前提、读取方法和有效等待时间');
  const id=randomUUID();
  let recovered:MethodSample|undefined;
  const signal=AbortSignal.any([lifetime,AbortSignal.timeout(timeoutMs)]);
  const deadline=performance.now()+timeoutMs;
  let phase:'read'|'recover'|'verify'|'assist'='read', previous:Readiness|undefined, seq=0;
  const note=(value:string)=>evidence(info,'observe',{kind:'prerequisite',label,id,seq:seq++,phase,value});
  const stop=async(reason:string):Promise<never>=>{
    await evidence(info,'observe',{kind:'prerequisite',label,id,seq:seq++,phase,value:'blocked',reason});
    throw Error('前提未确认 · '+label+' ('+reason+')');
  };
  const expired=()=>signal.aborted||performance.now()>=deadline;
  const expiry=()=>lifetime.aborted?'cancelled':'timeout';
  // No background retry and no Promise.race against an in-flight write. Project
  // callbacks receive the deadline signal and must propagate it to their I/O.
  for(;;) {
    if(expired())return stop(expiry());
    let state:Readiness;
    try {state=await read(signal);}
    catch(error){return stop(expired()?expiry():safeCause(error));}
    if(expired())return stop(expiry());
    if(state==='ready') {
      await note('ready');
      if(phase==='verify'&&recovered)markEffect(info,recovered,id);
      return;
    }
    if(state==='unknown'&&plan.assist) {
      await note('unknown');
      phase='assist';
      let answer;
      try {answer=await askSource(info,id,label,plan.assist,deadline-performance.now()-reserve,signal,frame);}
      catch(error){
        if(frame&&error instanceof Error&&error.message==='ENTRY_IMAGE_CHANGED')throw error;
        return stop(expired()?expiry():safeCause(error));
      }
      if(expired())return stop(expiry());
      if('uncertain' in answer&&answer.uncertain)await note('unconfirmed');
      if(!('suggestion' in answer)||!answer.suggestion)return stop(answer.reason??'declined');
      await note('delivered');
      phase='verify';
      if(expired())return stop(expiry());
      try {state=await read(signal,plan.assist.navigation?undefined:answer.suggestion);}
      catch(error){return stop(expired()?expiry():safeCause(error));}
      if(expired())return stop(expiry());
      if(state!=='ready')return stop('unconfirmed');
      await note('ready');
      return;
    }
    if(state!=='pending'&&state!=='missing')return stop('unknown');
    if(state!==previous)await note(state);
    previous=state;
    if(state==='pending') {
      try {await delay(intervalMs,undefined,{signal});}
      catch {return stop(expiry());}
      continue;
    }
    if(phase==='verify')return stop('not-restored');
    if(!recover)return stop('missing');
    phase='recover';
    await note('dispatch');
    if(expired())return stop(expiry());
    let receipt;
    const sample:MethodSample={};
    try {receipt=await methodSample.run(sample,recover,signal);}
    catch(error){return stop(expired()?expiry():safeCause(error));}
    if(receipt==='unconfirmed')await note('unconfirmed');
    else if(receipt===undefined)recovered=sample;
    phase='verify';
    previous=undefined;
  }
}

/** Only a fresh, positively identified state can select a local branch.
 * Unknown is an observation gap. Unconfirmed is a possible outstanding write. */
export type RouteObservation =
  | {state:'ready'; key:string}
  | {state:'pending'|'unknown'|'unconfirmed'};
export interface RoutePlan<T> {
  label:string;
  read:(signal:AbortSignal,suggestion?:string)=>Promise<RouteObservation>;
  paths:Readonly<Record<string,(signal:AbortSignal)=>Promise<T>>>;
  assist?:Prerequisite['assist'];
  timeoutMs?:number;
  intervalMs?:number;
}

async function route<T>(info:TestInfo,plan:RoutePlan<T>,lifetime:AbortSignal):Promise<T> {
  const {paths,label,read,assist,timeoutMs,intervalMs}=plan;
  if(!paths||typeof paths!=='object'||Array.isArray(paths)||typeof read!=='function')
    throw Error('需要只读状态识别方法与可执行路径');
  // Take a private snapshot of the allowlist before any asynchronous work.
  const choices=new Map(Object.entries(paths));
  if(!choices.size||[...choices].some(([key,fn])=>!key.trim()||typeof fn!=='function'))
    throw Error('每条路径都需要明确的状态名和执行方法');
  let selected:((signal:AbortSignal)=>Promise<T>)|undefined;
  let unknown=false;
  await ensure(info,{
    label,assist,timeoutMs,intervalMs,
    async read(signal,suggestion) {
      const current=await read(signal,suggestion);
      if(current?.state==='pending')return 'pending';
      if(current?.state==='unknown'){
        // Re-observe before asking. A suggestion is never a dispatch key.
        if(unknown)return 'unknown';
        unknown=true;
        return 'pending';
      }
      if(current?.state==='unconfirmed')
        throw Object.assign(Error('操作结果待核实'),{code:'ACTION_UNCERTAIN'});
      if(current?.state!=='ready'||!choices.has(current.key))return 'missing';
      selected=choices.get(current.key);
      return 'ready';
    },
  },lifetime);
  lifetime.throwIfAborted();
  if(!selected)throw Error('未确认可执行路径');
  // Never retry an action, reinterpret an assertion failure or fall through.
  return selected(lifetime);
}

// The caller owns the test data and the definition of equivalence. Without a
// codec the baseline stays in memory. A configured codec stores only the
// minimum original state in local protected recovery storage, never reports.
export interface BaselineCodec<T> {
  /** Encode the minimum original state needed to verify and restore this scope. */
  encode:(before:T)=>string;
  /** Rebuild that same scope in a new process. Do not read the current dirty state here. */
  decode:(encoded:string)=>T;
}
const baselineLimit=262144;
export interface RestorePlan<T> {
  label:string;
  capture:()=>Promise<T>;
  /** Persist the captured baseline only in local protected recovery storage. */
  baseline?:BaselineCodec<T>;
  /** When provided, require fresh evidence that cleanup targets only this run's data. */
  owns?:(before:T)=>Promise<boolean>;
  restore:(before:T)=>Promise<void>;
  /** Only an explicit false permits restoration. Undefined means inconclusive. */
  verify:(before:T)=>Promise<boolean|undefined>;
}
async function withRestore<T,R>(info:TestInfo, plan:RestorePlan<T>, work:()=>Promise<R>,
  guard?:{verifyIdentity:()=>Promise<void>,begin:(baseline?:string)=>Promise<void>,cleanup:()=>Promise<void>}):Promise<R> {
  const {label,capture,restore,verify,owns}=plan;
  if (!label.trim() || label.length>180 || ![capture,restore,verify,work].every(f=>typeof f==='function') ||
    (owns!==undefined&&typeof owns!=='function'))
    throw Error('需要完整的数据保护方案');
  if(plan.baseline&&(typeof plan.baseline.encode!=='function'||typeof plan.baseline.decode!=='function'))
    throw Error('需要完整的数据恢复基线编码方案');
  const before=await base.step('记录初始状态 · '+label,async()=>{
    try {
      const value=await capture();
      if (value===undefined) throw Error('未取得初始状态，停止变更');
      return value;
    } catch(error) {
      await incident(info,label,'capture',safeCause(error));
      throw error;
    }
  });
  const record=(value:string)=>evidence(info,'observe',{label,kind:'restore',value});
  let encoded:string|undefined;
  if(guard&&plan.baseline){
    try {encoded=plan.baseline.encode(before);}
    catch {throw Error('WRITE_RECOVERY_BASELINE · 无法保存原运行基线，未开始变更');}
    if(typeof encoded!=='string'||encoded.length>baselineLimit||encoded.includes('\0')||!encoded.isWellFormed())
      throw Error('WRITE_RECOVERY_BASELINE · 原运行基线超出本地保存范围，未开始变更');
    try {
      if(plan.baseline.decode(encoded)===undefined)throw Error();
    }catch {throw Error('WRITE_RECOVERY_BASELINE · 原运行基线无法解码，未开始变更');}
  }
  // A failed read here cannot have started a mutation. Preserve the incident
  // without opening a restoration obligation. Keep evidence before the RPC,
  // since a dropped begin acknowledgement has an unknown outcome.
  await guard?.verifyIdentity();
  await record('pending');
  // Refusal before work must never trigger even a compensating mutation.
  await guard?.begin(encoded);
  let result:R;
  const failures:unknown[]=[];
  try { result=await work(); } catch(error) {
    failures.push(error);
    // Evidence collection must not prevent cleanup after an operation.
    await incident(info,label,'work',safeCause(error)).catch(()=>{});
  }
  let phase='readback';
  try {
    await base.step('恢复并回读 · '+label,async ()=>{
      const matches=await verify(before);
      if (matches!==true && matches!==false) throw Error('未取得明确的回读结果');
      if (matches===false) {
        if(owns) {
          phase='ownership';
          if(await owns(before)!==true)throw Error('无法确认本次测试数据归属');
        }
        phase='restore';
        if(guard&&encoded!==undefined)await guard.cleanup();
        let failure:unknown;
        try {await restore(before);} catch(error) {
          failure=error;
          await incident(info,label,'restore',safeCause(error)).catch(()=>{});
        }
        phase='verify-restore';
        if (await verify(before)!==true) throw failure??Error('恢复后回读不一致');
      }
    });
    await record('verified');
  } catch(error) {
    failures.push(error);
    await incident(info,label,phase,safeCause(error));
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
  /** Only after account() visits an identity page. Leave once, then only
   * observe the destination. Never place mutations or account changes here. */
  accountNavigation?:{
    leave:()=>Promise<unknown>;
    ready:(tree:import('./device.mjs').DeviceTree)=>boolean;
    timeoutMs?:number;
  };
}
export interface TestDataPlan<T> extends RestorePlan<T>, TestAccount {
  disposition?:never;
  /** Optional initial setup after scope preflight. Never used during a recheck or cleanup. */
  prepare?:Prerequisite;
}
/** Only for a matching per-run authorization to leave the resulting data in place. */
export interface KeepCurrentPlan<T> extends TestAccount {
  disposition:'keep-current';
  label:string;
  prepare?:Prerequisite;
  capture:()=>Promise<T>;
  /** Read the actual final state independently. Only true confirms the intended change. */
  verifyCurrent:(before:T)=>Promise<boolean|undefined>;
}
/** A later read-only decision about an earlier ordinary run, not a new mutation. */
export interface KeepCurrentCheck extends TestAccount {
  disposition:'keep-current';
  label:string;
  verifyCurrent:()=>Promise<boolean|undefined>;
}
export interface TripRecovery {
  /** Opaque original membership and intents. Never attach these to reports. */
  events:readonly Readonly<Record<string,unknown>>[];
  key(group:string,id:string):string;
}
function tripKey(salt:string,group:string,id:string) {
  return createHmac('sha256',salt).update(JSON.stringify([group,id])).digest('hex');
}
export interface RecoveryCheck<T=unknown> extends TestAccount {
  disposition?:never;
  label:string;
  /** The decoder of the codec used by the original lab.withTestData scope. */
  baseline?:Pick<BaselineCodec<T>,'decode'>;
  /** Compare a fresh read with a known, independently established baseline. */
  verify:(original?:TripRecovery,baseline?:T)=>Promise<boolean>;
}
export interface RecoveryPlan<T=unknown> extends RecoveryCheck<T> {
  /** Freshly identify only data attributable to the original run. */
  owns:(original?:TripRecovery,baseline?:T)=>Promise<boolean>;
  /** Recheck the exact target before changing it. Never replay the original operation. */
  restore:(original?:TripRecovery,baseline?:T)=>Promise<void>;
}
async function reserveAccount(info:TestInfo,{device,account,currentAccount,accountNavigation,label}:TestAccount & {label:string},mode:'write'|'verify'|'recover',prepare?:()=>Promise<void>,disposition?:'keep-current') {
  const identity=async()=>{
    let tag:string;
    try{
      const active=await currentAccount?.();
      if(active!=null)return testAccountTag(active);
      tag=testAccountTag(await account());
    }catch(error){
      const reason=safeCause(error);
      await incident(info,label,'identity',reason);
      throw Error('WRITE_ACCOUNT · 无法核对测试账号 ('+reason+')');
    }
    if(accountNavigation){
      const {leave,ready,timeoutMs=15000}=accountNavigation;
      try{
        if(typeof ready!=='function'||typeof leave!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)
          throw Error('invalid navigation');
        try{await leave();}
        catch(error){
          // A lost reply may follow a successful back gesture. Never send it
          // twice. Accept only independent positive evidence of arrival.
          const reason=safeCause(error);
          if(reason!=='timeout'&&reason!=='disconnected')throw error;
          await incident(info,label,'navigation-receipt',reason);
        }
        await device.waitPage(tree=>ready(tree)===true,{timeoutMs,observeOnly:true});
      }catch(error){
        const reason=safeCause(error);
        await incident(info,label,'account-navigation',reason);
        throw Error('ACCOUNT_NAVIGATION · 已读取身份，未确认返回目标页面 ('+reason+')');
      }
    }
    return tag;
  };
  if(disposition){
    if(mode==='recover'||await preflightTestData(device,info.retry,mode,disposition)!==disposition)
      throw Error('WRITE_DISPOSITION · 工程设备方法与本次授权不兼容，未开始操作');
  } else await preflightTestData(device,info.retry,mode);
  if(mode==='write')await prepare?.();
  const tag=await identity();
  const grant=await claimTestData(device,tag,info.retry,mode,disposition);
  const verifyIdentity=async()=>{
    const same=grant.active() && await identity()===tag;
    if(!same || !grant.active()) {
      await incident(info,label,'identity',grant.active()?'identity-changed':'grant-inactive');
      throw Error('WRITE_ACCOUNT · 设备或账号已变化，请核实数据');
    }
  };
  return {grant,verifyIdentity};
}

// A separate recovery attempt has no work callback. It must compare against
// the original baseline, not capture the dirty state as a new baseline.
async function checkRecovery<T>(info:TestInfo,plan:RecoveryCheck<T>,cleanup?:RecoveryPlan<T>) {
  if(plan.disposition!==undefined||'verifyCurrent' in plan)
    throw Error('WRITE_DISPOSITION · 请核对保留现状的授权与核验方式');
  if(!plan.label?.trim()||plan.label.length>180||typeof plan.verify!=='function')throw Error('需要明确的数据恢复核验条件');
  if(plan.baseline&&typeof plan.baseline.decode!=='function')throw Error('需要明确的原运行基线还原方法');
  if(cleanup && (typeof cleanup.owns!=='function'||typeof cleanup.restore!=='function'))
    throw Error('需提供测试数据归属核对和恢复操作');
  const {grant,verifyIdentity}=await reserveAccount(info,plan,cleanup?'recover':'verify');
  const record=(value:string)=>evidence(info,'observe',{label:plan.label,kind:'restore',value});
  let restored=false;
  try {
    const stored=process.env.TESTLAB_TRIP_RECOVERY==='1'?await grant.trip('pending'):null;
    const original=stored?{events:stored.events,key:(group:string,id:string)=>tripKey(stored.salt,group,id)}:undefined;
    let baseline:T|undefined;
    const encoded=await grant.baseline();
    if(encoded!==null){
      if(!plan.baseline)throw Error('WRITE_RECOVERY_BASELINE · 原运行保存了恢复基线，但本次没有提供解码方法');
      if(typeof encoded!=='string')throw Error('WRITE_RECOVERY_BASELINE · 原运行没有保存可还原的基线');
      try {baseline=plan.baseline.decode(encoded);}
      catch {throw Error('WRITE_RECOVERY_BASELINE · 无法还原原运行保存的基线');}
      if(baseline===undefined)throw Error('WRITE_RECOVERY_BASELINE · 原运行基线解码结果无效');
    }else if(plan.baseline){
      throw Error('WRITE_RECOVERY_BASELINE · 原运行没有保存可还原的基线');
    }
    await record('pending');
    let verified=await base.step('核验初始状态 · '+plan.label,()=>plan.verify(original,baseline));
    await verifyIdentity();
    if(verified===false && cleanup) {
      const owned=await base.step('核对原运行的测试数据 · '+plan.label,()=>cleanup.owns(original,baseline));
      if(owned!==true)throw Error('数据恢复未确认 · 无法确认残留归属，未执行清理');
      await verifyIdentity();
      await grant.begin();
      // A timeout after dispatch does not imply failure. Read back once,
      // never issue a second deletion just because the reply was lost.
      let failure:unknown;
      try {await base.step('清理原运行的测试数据 · '+plan.label,()=>cleanup.restore(original,baseline));}
      catch(error){
        failure=error;
        await incident(info,plan.label,'restore',safeCause(error)).catch(()=>{});
      }
      await verifyIdentity();
      verified=await base.step('恢复后回读 · '+plan.label,()=>plan.verify(original,baseline));
      await verifyIdentity();
      if(verified!==true && failure)throw failure;
    } else if(verified===true) {
      await grant.begin(true);
    }
    if(verified!==true)throw Error('数据恢复未确认 · 请核对原始基线和残留归属，已授权清理可使用 lab.recoverTestData');
    await record('verified');
    restored=true;
  } catch(error) {
    await record('unverified');
    throw error;
  } finally {await grant.finish(restored);}
}

// A keep decision is not a successful restore. Commit it only after an independent
// business readback and a positive receipt from the same live grant.
type KeepRequest<T,R>={mode:'write';plan:KeepCurrentPlan<T>;work:()=>Promise<R>}|{mode:'verify';plan:KeepCurrentCheck};
async function keepCurrent<T,R=void>(info:TestInfo,request:KeepRequest<T,R>,lifetime:AbortSignal,checksFailed:()=>boolean):Promise<R>{
  const {plan,mode}=request;
  const {label}=plan;
  if(!label?.trim()||label.length>180||typeof plan.verifyCurrent!=='function'||
     ['verify','restore','owns','baseline'].some(name=>name in plan)||
     (request.mode==='write'?(typeof request.plan.capture!=='function'||typeof request.work!=='function'):
       ('capture' in plan||'prepare' in plan)))
    throw Error('WRITE_DISPOSITION · 保留现状需要独立的结果回读，不能同时配置恢复操作');
  const prepare=request.mode==='write'?request.plan.prepare:undefined;
  const {grant,verifyIdentity}=await reserveAccount(info,plan,mode,
    prepare?()=>ensure(info,prepare,lifetime):undefined,'keep-current');
  const record=(value:string)=>evidence(info,'observe',{label,kind:'restore',value});
  let phase='capture',pending=false,closing=false;
  try {
    if(!grant.finishKept)throw Error('WRITE_DISPOSITION · 工程不支持保留现状');
    let result:R;
    let read:()=>Promise<boolean|undefined>;
    if(request.mode==='write'){
      const before=await base.step('读取当前状态 · '+label,()=>request.plan.capture());
      if(before===undefined)throw Error('未取得初始状态，停止变更');
      await verifyIdentity();
      lifetime.throwIfAborted();
      if(checksFailed())throw Error('WRITE_DISPOSITION · 当前检查失败，未开始变更');
      phase='begin';
      await record('pending');
      pending=true;
      await grant.begin();
      phase='work';
      lifetime.throwIfAborted();
      result=await request.work();
      await verifyIdentity();
      read=()=>request.plan.verifyCurrent(before);
    } else {
      await record('pending');
      pending=true;
      read=()=>request.plan.verifyCurrent();
    }
    phase='readback';
    lifetime.throwIfAborted();
    const confirmed=await base.step('核实现状 · '+label,async()=>read());
    await verifyIdentity();
    lifetime.throwIfAborted();
    if(confirmed!==true||checksFailed())throw Error('WRITE_DISPOSITION · 变更结果未确认，保留现场待核实');
    phase='finish';
    if(mode==='verify')await grant.begin(true);
    closing=true;
    await grant.finishKept();
    pending=false;
    await record('kept');
    return result!;
  } catch(error) {
    await incident(info,label,phase,safeCause(error)).catch(()=>{});
    if(pending)await record('unverified').catch(()=>{});
    if(!closing)await grant.finish(false).catch(()=>{});
    throw error;
  }
}

async function withTestData<T,R>(info:TestInfo, plan:TestDataPlan<T>, work:()=>Promise<R>,lifetime:AbortSignal,
  bind?:(grant:Awaited<ReturnType<typeof claimTestData>>,verify:()=>Promise<void>)=>Promise<void>) {
  if(plan.disposition!==undefined||'verifyCurrent' in plan)
    throw Error('WRITE_DISPOSITION · 请核对数据保护方案与本次授权');
  if(!plan.label?.trim()||plan.label.length>180||![plan.capture,plan.restore,plan.verify,work].every(fn=>typeof fn==='function')||
    (plan.owns!==undefined&&typeof plan.owns!=='function'))
    throw Error('需要完整的数据保护方案');
  if(plan.baseline&&(typeof plan.baseline.encode!=='function'||typeof plan.baseline.decode!=='function'))
    throw Error('需要完整的数据恢复基线编码方案');
  const {prepare}=plan;
  const {grant,verifyIdentity}=await reserveAccount(info,plan,'write',prepare?()=>ensure(info,prepare,lifetime):undefined);
  let restored=false;
  try {
    await bind?.(grant,verifyIdentity);
    return await withRestore(info,{
      label:plan.label,
      // reserveAccount just read the identity. verify() below rechecks it
      // immediately before restore. Never cache across project callbacks.
      capture:()=>plan.capture(),
      baseline:plan.baseline,
      owns:plan.owns===undefined?undefined:async before=>{
        const owned=await plan.owns!(before);
        await verifyIdentity();
        return owned;
      },
      restore:before=>plan.restore(before),
      verify:async before=>{
        await verifyIdentity();
        const ok=await plan.verify(before);
        await verifyIdentity();
        restored=ok===true;
        return ok;
      },
    },work,{verifyIdentity,begin:encoded=>grant.begin(false,encoded),cleanup:()=>grant.cleanup()});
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
function recorder(info:TestInfo,lifetime:AbortSignal) {
  const context=new AsyncLocalStorage<{private:boolean, blocked:boolean, privateTail?:boolean, hiddenTail?:boolean, failureCaptured:boolean, step?:TestStepInfo}>();
  const cameras=new Set<Camera>();
  let count=0,bytes=0,logs=0,live=true,hadCamera=false,waitFrameAttempted=false;
  const note=async(label:string,durationMs:number,failed:boolean,recovered?:'back'|'snapshot'|'scroll'|'tap'|'navigation-refused')=>{
    const scope=context.getStore();
    if(!live||scope?.blocked||scope?.privateTail)return;
    if(scope?.private||scope?.hiddenTail){
      // A data guard hides account-specific details. Only preserve fixed
      // recovery facts. Explicitly sensitive sections remain fully hidden.
      if(failed||!Number.isSafeInteger(durationMs)||durationMs<0||durationMs>120000)return;
      if(recovered==='back')label='返回回执超时 · 两次回读已确认到达目标';
      else if(recovered==='scroll')label='滚动回执丢失 · 两次回读已确认目标';
      else if(recovered==='tap')label='导航回执丢失 · 两次回读已确认目标';
      else if(recovered==='navigation-refused')label='导航目标暂不可点击 · 驱动确认未派发';
      else if(recovered==='snapshot')label='设备读屏 · 只读补采 1 次后完成';
      else return;
    }
    if(logs++>=150)return;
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
  const auditDir=process.env.TESTLAB_TRIP_AUDIT;
  const permit=process.env.TESTLAB_ACTION_PERMIT;
  let mutationTaps:number|undefined,lastSession='',auditSequence=0;
  const entryAvailable=()=>{
    const s=context.getStore();
    return live&&!lifetime.aborted&&!s?.private&&!s?.hiddenTail&&!s?.blocked&&!s?.privateTail&&
      process.env.TESTLAB_ASSISTANCE==='1'&&!!process.env.TESTLAB_INPUT_DIR;
  };
  const sink={note,
    async resolveEntry(plan:NonNullable<Prerequisite['assist']>&{label:string},remaining:number,
      verify:(hint:string)=>Promise<boolean>,capture?:()=>Promise<Buffer>,reserve=0){
      if(!entryAvailable()||plan.navigation||remaining<=reserve)return false;
      const {label,rule,observed,options}=plan;
      const frame:EntryFrame=async(id,signal)=>{
        const [camera]=cameras;
        const permitted=()=>entryAvailable()&&!signal.aborted&&cameras.size===1&&cameras.has(camera)&&
          camera.mode==='all'&&bytes<96*1024*1024;
        if(!capture||!permitted())return false;
        try{
          const raw=await capture();
          if(!raw?.length||!permitted())return false;
          const body=await reportImage(raw);
          if(!body?.length||!permitted()||bytes+body.length>96*1024*1024)return false;
          const jpg=body[0]===255&&body[1]===216&&body[2]===255;
          if(!jpg&&!body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return false;
          await info.attach('entry-'+id+(jpg?'.jpg':'.png'),{contentType:jpg?'image/jpeg':'image/png',body});
          count++;bytes+=body.length;
          return true;
        }catch(error){
          if(error instanceof Error&&error.message==='ENTRY_IMAGE_CHANGED')throw error;
          return false;
        }
      };
      await ensure(info,{label,timeoutMs:remaining,assist:{rule,observed,options},
        read:async(_signal,hint)=>hint===undefined?'unknown':await verify(hint)?'ready':'unknown'
      },lifetime,frame,reserve);
      return true;
    },
    async waitDecision({intent,route,frames,reason,remainingMs,candidates}:{
      intent:string,route:string,frames:number,reason:string,remainingMs:number,candidates:number
    },capture?:()=>Promise<Buffer>){
      const s=context.getStore();
      if(!live||s?.blocked||s?.privateTail||!['wait','entry'].includes(intent)||
        !['native','dialog','webview','partial','viewport'].includes(route)||
        !['observing','undeclared','local','no-candidates','unavailable','budget','assist','dispatched','unbound'].includes(reason)||
        !Number.isSafeInteger(frames)||frames<1||frames>1000000||
        !Number.isSafeInteger(remainingMs)||remainingMs<0||!Number.isSafeInteger(candidates)||candidates<0||candidates>8||logs++>=150)return;
      if(s?.private||s?.hiddenTail)return;
      if(reason==='assist'&&!entryAvailable())reason='unavailable';
      // Only an assisted, public full-capture step may offer an early frame.
      // No pause for an answer, and no replacement of the original deadline.
      const [camera]=cameras;
      const allowed=()=>entryAvailable()&&cameras.size===1&&cameras.has(camera)&&camera.mode==='all'&&bytes<96*1024*1024;
      let frameStatus:'attached'|'unavailable'|'budget'|'conversion'|undefined;
      if(capture&&intent==='wait'&&route==='viewport'&&reason==='undeclared'&&s?.step&&
          remainingMs>=8000&&!waitFrameAttempted&&allowed()){
        waitFrameAttempted=true;
        const start=performance.now();
        frameStatus='unavailable';
        try{
          const raw=await capture();
          // Convert only the screened frame. Keep at least five seconds
          // for the owner notification and the original condition.
          const budget=()=>Math.floor(remainingMs-5000-(performance.now()-start));
          if(allowed()&&raw?.length){
            const ms=Math.min(1200,budget());
            const body=await reportImage(raw,ms);
            const jpg=body?.[0]===255&&body[1]===216&&body[2]===255;
            if(budget()<=0)frameStatus='budget';
            else if(!body?.length||body.length>2*1024*1024)frameStatus='conversion';
            else if(allowed()&&bytes+body.length<=96*1024*1024&&
                (jpg||body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))){
              await info.attach(jpg?'等待现场.jpg':'等待现场.png',{contentType:jpg?'image/jpeg':'image/png',body});
              count++;bytes+=body.length;
              frameStatus='attached';
            }
          }
        }catch{/* A diagnostic cannot change the wait result. */}
        remainingMs=Math.max(0,remainingMs-Math.ceil(performance.now()-start));
      }
      await evidence(info,'observe',{kind:'pageDecision',label:'页面等待判断',intent,route,frames,reason,remainingMs,candidates,
        ...(frameStatus&&{frameStatus})}).catch(()=>{});
    },
    async viewportResult({frames,direction,receipt,outcome,helper}:{frames:number,direction:string,receipt:string,outcome:string,helper?:{dispatch:string,reply:string}}){
      const s=context.getStore();
      if(!live||s?.blocked||s?.privateTail||!Number.isSafeInteger(frames)||frames<5||frames>1000000||
        !['up','down'].includes(direction)||!['not-sent','unknown','received'].includes(receipt)||
        !['unconfirmed','reached'].includes(outcome)||(outcome==='reached'&&receipt==='not-sent')||logs++>=150)return;
      const detail=helper&&['no','unknown','unspecified'].includes(helper.dispatch)&&
        ['unavailable','empty','crash','aborted','failed','truncated','protocol','result','other'].includes(helper.reply)&&
        receipt===(helper.dispatch==='no'?'not-sent':'unknown')?{dispatch:helper.dispatch,reply:helper.reply}:undefined;
      await evidence(info,'observe',{kind:'pageScroll',label:'等待期间滚动核验',frames,direction,receipt,outcome,
        ...(detail&&{helper:detail})}).catch(()=>{});
    },
    async entryResult({frames,action,receipt,outcome}:{frames:number,action:string,receipt:string,outcome:string}){
      const scope=context.getStore();
      if(!live||scope?.blocked||scope?.privateTail||!Number.isSafeInteger(frames)||frames<4||frames>1000000||
        !['none','back','tap'].includes(action)||!['not-sent','unknown','received'].includes(receipt)||
        !['unknown','changed','unconfirmed','reached'].includes(outcome)||logs++>=150)return;
      await evidence(info,'observe',{kind:'pageEntry',label:'入口导航观察',frames,action,receipt,outcome}).catch(()=>{});
    },
    async pageSignal({phase,route,frames,value,remainingMs}:{
      phase:string,route:string,frames:number,value:string,remainingMs?:number
    },publishSensitiveSignal?:boolean){
      const scope=context.getStore();
      if(!live||((scope?.blocked||scope?.privateTail)&&publishSensitiveSignal!==true)||
        !['sampling','timeout'].includes(phase)||!['native','viewport','partial','dialog','webview'].includes(route)||
        !['placeholder','loading','empty','error','auth-required','ready'].includes(value)||
        !Number.isSafeInteger(frames)||frames<4||frames>1000000||
        (phase==='sampling'&&(remainingMs===undefined||!Number.isSafeInteger(remainingMs)||remainingMs<0||remainingMs>120000))||
        logs++>=150)return;
      await evidence(info,'observe',{kind:'pageSignal',label:'页面状态诊断',phase,route,frames,value,
        ...(phase==='sampling'&&{remainingMs})}).catch(()=>{});
    },
    async waitSample({phase,route,frames}:{phase:string,route:string,frames:number}){
      const scope=context.getStore();
      // Like retry counts, allow only fixed diagnostics inside the data guard.
      // Explicit sensitive scopes (including their tails) suppress these samples.
      if(!live||scope?.blocked||scope?.privateTail||!['sampling','timeout'].includes(phase)||
        !['native','viewport','partial','dialog','webview'].includes(route)||
        !Number.isSafeInteger(frames)||frames<4||frames>1000000||logs++>=150)return;
      await evidence(info,'observe',{kind:'pageWait',label:'页面条件连续未命中',phase,route,frames}).catch(()=>{});
    },
    assertActive(){
      if((auditDir&&!live) || (permit&&!existsSync(permit)))throw Error('DEVICE_STOPPED · 本次运行已停止');
    },
    ...(auditDir&&{auditDevice(event:DeviceAuditEvent){
      if(mutationTaps!==undefined&&event.kind==='tap'&&event.phase==='start'&&++mutationTaps>1)
        throw Error('ROUNDTRIP_REPLAY');
      lastSession=event.session;
      appendFileSync(join(auditDir,'actions.jsonl'),JSON.stringify({...event,seq:++auditSequence,deviceSeq:event.seq})+'\n',{mode:0o600});
    }}),
    // A fixed environment fact. It is kept even inside a data guard because
    // it explains why identity, list or loading checks cannot be trusted.
    async deviceNetwork(value:'offline',phase:'open'|'close'|'check'){
      if(!live||context.getStore()?.blocked||value!=='offline'||!['open','close','check'].includes(phase)||logs++>=150)return;
      await evidence(info,'observe',{kind:'deviceNetwork',label:'设备没有网络连接',value,phase}).catch(()=>{});
    },
    async restart(){
      const scope=context.getStore();
      if(!live||scope?.blocked||scope?.privateTail||logs++>=150)return;
      await evidence(info,'observe',{kind:'appRestart',label:'应用已重新启动'}).catch(()=>{});
    },
    async webTarget(result:Awaited<ReturnType<Device['hybrid']>>,durationMs:number){
      if(!live||context.getStore()?.private||context.getStore()?.hiddenTail||logs++>=150)return;
      await evidence(info,'observe',{kind:'webViewTarget',label:'网页目标核验',durationMs,...result}).catch(()=>{});
    },
    async webView({status,samples,whiteSamples,spanMs}:Awaited<ReturnType<Device['sampleWebView']>>){
      if(!live||context.getStore()?.private||context.getStore()?.hiddenTail||logs++>=150)return;
      await evidence(info,'observe',{kind:'webViewSample',label:'网页区域取样',status,samples,whiteSamples,spanMs}).catch(()=>{});
    },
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
    sensitive,hidden:sink.hidden,assertActive:sink.assertActive,
    mutation(event:RoundTripEvent){
      if(!auditDir)return;
      if(event.kind==='intent')mutationTaps=0;
      if(event.kind==='receipt'){
        const sent=mutationTaps;
        mutationTaps=undefined;
        const frame={kind:'mutation',phase:'done',session:lastSession,seq:++auditSequence,taps:sent};
        appendFileSync(join(auditDir,'actions.jsonl'),JSON.stringify(frame)+'\n',{mode:0o600});
      }
    },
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

/** Explicitly independent, read-only observations. Never put mutations in these callbacks. */
export interface GroupCheck extends Omit<Check,'actual'> {
  dependsOn:readonly string[];
  when?:()=>Promise<boolean>;
  requires?:()=>Promise<boolean|undefined>;
  read:()=>Promise<unknown>;
}

function orderChecks(checks:readonly GroupCheck[]) {
  const invalid=()=>Error('检查依赖无效，请核对名称、依赖项、读取方法和循环引用');
  if(!Array.isArray(checks)||!checks.length)throw invalid();
  const byName=new Map<string,GroupCheck>();
  for(const item of checks) {
    if(typeof item?.label!=='string'||!item.label.trim()||item.label.trim()!==item.label||item.label.length>180||
      byName.has(item.label)||!Array.isArray(item.dependsOn)||new Set(item.dependsOn).size!==item.dependsOn.length||
      !Object.hasOwn(item,'expected')||typeof item.read!=='function'||
      [item.when,item.requires].some(f=>f!==undefined&&typeof f!=='function'))throw invalid();
    byName.set(item.label,{...item,dependsOn:[...item.dependsOn]});
  }
  const ordered:GroupCheck[]=[], visiting=new Set<string>(), done=new Set<string>();
  function visit(label:string) {
    if(done.has(label))return;
    const item=byName.get(label);
    if(!item||visiting.has(label))throw invalid();
    visiting.add(label);
    for(const dependency of item.dependsOn)visit(dependency);
    visiting.delete(label);
    done.add(label);
    ordered.push(item);
  }
  for(const label of byName.keys())visit(label);
  return {declared:byName.values(),ordered};
}

async function checkGroup(info:TestInfo,checks:readonly GroupCheck[],compare:(check:Check)=>Promise<void>,signal:AbortSignal) {
  const {declared,ordered}=orderChecks(checks);
  const group=randomUUID(), passed=new Set<string>();
  const note=(label:string,value:string,details?:object)=>evidence(info,'observe',{kind:'groupCheck',group,label,value,...details});
  for(const item of declared)await note(item.label,'planned');
  let failure:unknown, blocked=false;
  for(const item of ordered) {
    const {label,rule,unit,expected,dependsOn}=item;
    signal.throwIfAborted();
    try {
      const blockedBy=dependsOn.filter(dep=>!passed.has(dep));
      if(blockedBy.length) {
        blocked=true;
        await note(label,'blocked',{blockedBy});
        continue;
      }
      if(item.when) {
        const applies=await item.when();
        if(applies===false){await note(label,'not_applicable');continue;}
        if(applies!==true)throw Error('无法判断检查适用范围');
      }
      if(item.requires&&await item.requires()!==true) {
        blocked=true;
        await note(label,'blocked',{reason:'state'});
        continue;
      }
      signal.throwIfAborted();
      const sample:MethodSample={};
      const actual=await methodSample.run(sample,()=>item.read());
      signal.throwIfAborted();
      try {await compare({label,rule,unit,actual,expected});}
      catch(error) {
        // Only our own equality assertion can fail locally. Never retry a
        // transport operation or downgrade a driver error to a mismatch.
        if(!(error instanceof Error&&'matcherResult' in error))throw error;
        failure??=error;
        await note(label,'failed');
        continue;
      }
      passed.add(label);
      const id=randomUUID();
      await note(label,'passed',{id});
      markEffect(info,sample,id);
    } catch(error) {
      await note(label,'error',{reason:safeCause(error)});
      throw error;
    }
  }
  if(failure)throw failure;
  if(blocked)throw Error('检查前提未满足，已保留受阻项');
}

const bindingFields=['identity','object','page','data','code','dependencies','lease'] as const;
const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export type CheckpointBinding=Readonly<Record<typeof bindingFields[number],string>>;
export interface Checkpoint extends Pick<Prerequisite,'label'|'timeoutMs'|'intervalMs'|'recover'> {
  /** Measured digests. The observation must independently establish the full
   * prerequisite including earlier steps. Never include a node or login token. */
  binding:CheckpointBinding;
  read:(signal:AbortSignal)=>Promise<CheckpointBinding|'missing'|'pending'|'unknown'>;
}

async function checkpoints(info:TestInfo,steps:readonly Checkpoint[],signal:AbortSignal,active:()=>void) {
  const labels=new Set<string>();
  if(!Array.isArray(steps)||!steps.length)throw Error('CHECKPOINT_INVALID · 缺少已声明的前提');
  const plan=steps.map((step:Checkpoint)=>{
    if(!step?.label?.trim()||step.label.length>180||labels.has(step.label)||typeof step.read!=='function'||
      (step.recover!==undefined&&typeof step.recover!=='function')||
      !bindingFields.every(key=>digest(step.binding?.[key]))||
      ![step.timeoutMs??15000,step.intervalMs??250].every(n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647))
      throw Error('CHECKPOINT_INVALID · 需要唯一名称、只读核实方法和完整的前提摘要');
    labels.add(step.label);
    const {label,read,recover,timeoutMs,intervalMs}=step;
    const binding={...step.binding};
    return {label,timeoutMs,intervalMs,
      async read(limit:AbortSignal):Promise<Readiness>{
        active();
        const current=await read(limit);
        active();
        limit.throwIfAborted();
        if(current==='missing'||current==='pending')return current;
        return current&&current!=='unknown'&&bindingFields.every(key=>current[key]===binding[key])?'ready':'unknown';
      },
      recover:recover&&((limit:AbortSignal)=>{active();return recover(limit);}),
    };
  });
  // Only an explicitly selected debug case can enter midway. An ordinary
  // run, including a full debug run, verifies the original path in order.
  let start=0;
  const stepId=process.env.TESTLAB_DEBUG_STEP;
  if(stepId&&process.env.TESTLAB_RUN_ID&&info.title.endsWith(' @tl-step-'+stepId)) {
    for(let i=plan.length-1;i>0;i--){
      const item=plan[i];
      const limit=AbortSignal.any([signal,AbortSignal.timeout(item.timeoutMs??15000)]);
      const matched=await item.read(limit)==='ready';
      await evidence(info,'observe',{kind:'checkpoint',label:item.label,value:matched?'verified':'fallback'});
      if(matched){start=i+1;break;}
    }
  }
  for(const item of plan.slice(start))await ensure(info,item,signal);
  active();
}

export interface DeferredReview extends Pick<Check,'label'|'rule'|'unit'> {
  /** Stable identity + object digest, separately measured on readback. */
  target:string;
  expected:number|boolean;
  /** Labels of previously registered checks. */
  dependsOn:readonly string[];
  /** Absolute business deadline in Unix milliseconds, including independent work. */
  deadlineAt:number;
  intervalMs?:number;
  ready?:(signal:AbortSignal)=>Promise<boolean>;
  read:(signal:AbortSignal)=>Promise<'pending'|{target:string,actual:number|boolean}>;
}
export interface Reviews {
  defer(item:DeferredReview):Promise<void>;
  /** Await before overwriting any of these targets. */
  before(targets:readonly string[]):Promise<void>;
}

async function withReviews<T>(info:TestInfo,work:(reviews:Reviews)=>Promise<T>,compare:(check:Check)=>Promise<void>,
  signal:AbortSignal,active:()=>void,remember:(error:Error)=>void) {
  type Entry=DeferredReview & {next:number,done?:boolean,error?:Error};
  const entries=new Map<string,Entry>();
  const group=randomUUID();
  const note=(label:string,value:string,details?:object)=>evidence(info,'observe',{kind:'groupCheck',group,label,value,...details});
  let closed=false,busy=false,first:Error|undefined;
  function fail(reason:unknown) {
    const error=reason instanceof Error?reason:Error('REVIEW_ERROR · 复核未完成');
    first??=error;
    remember(error);
    return error;
  }
  const valid=(value:unknown)=>typeof value==='boolean'||Number.isFinite(value);
  const defer=async(item:DeferredReview)=>{
    active();
    if(closed||busy||!item?.label?.trim()||item.label.trim()!==item.label||item.label.length>180||
      entries.has(item.label)||!digest(item.target)||!valid(item.expected)||
      !Array.isArray(item.dependsOn)||!item.dependsOn.every(dep=>entries.has(dep))||
      new Set(item.dependsOn).size!==item.dependsOn.length||typeof item.read!=='function'||
      (item.ready!==undefined&&typeof item.ready!=='function')||
      !Number.isSafeInteger(item.deadlineAt)||item.deadlineAt-Date.now()>2147483647||
      (item.intervalMs!==undefined&&(!Number.isSafeInteger(item.intervalMs)||item.intervalMs<1||item.intervalMs>2147483647)))
      throw fail(Error('REVIEW_INVALID · 需要明确的对象、预期、已登记依赖和业务截止时间'));
    entries.set(item.label,{...item,dependsOn:[...item.dependsOn],next:0,done:false,error:undefined});
    await note(item.label,'planned',{deadlineAt:item.deadlineAt,dependsOn:item.dependsOn});
  };
  async function sample(item:Entry) {
    const {label,rule,unit,expected,target,deadlineAt,ready,read}=item;
    const expired=()=>Error('REVIEW_UNVERIFIED · 截止时未能核实 · '+label);
    const remaining=deadlineAt-Date.now();
    if(remaining<=0)throw expired();
    const limit=AbortSignal.any([signal,AbortSignal.timeout(remaining)]);
    const check=()=>{
      active();
      if(limit.aborted||Date.now()>=deadlineAt)throw expired();
    };
    check();
    const applicable=ready?await ready(limit):true;
    check();
    if(typeof applicable!=='boolean')throw Error('REVIEW_UNVERIFIED · 未确认复核条件 · '+label);
    const method:MethodSample={};
    const result=applicable?await methodSample.run(method,()=>read(limit)):'pending';
    check();
    if(result==='pending'){
      item.next=Math.min(deadlineAt,Date.now()+(item.intervalMs??250));
      return;
    }
    if(result?.target!==target||!valid(result.actual)||typeof result.actual!==typeof expected)
      throw Error('REVIEW_UNVERIFIED · 未核实原对象或读取结果 · '+label);
    await compare({label,rule,unit,actual:result.actual,expected});
    const id=randomUUID();
    await note(label,'passed',{id});
    markEffect(info,method,id);
    item.done=true;
  }
  async function flush(targets?:readonly string[]) {
    active();
    if(busy)throw fail(Error('REVIEW_BUSY · 请等待正在进行的复核'));
    busy=true;
    try {
      const selected=new Set([...entries.values()].filter(item=>!targets||targets.includes(item.target)));
      for(const item of selected)for(const dep of item.dependsOn)selected.add(entries.get(dep)!);
      // A slow item cannot monopolize the queue. Poll only explicitly pending
      // results. A measured mismatch is terminal, even if a later read might pass.
      for(;;) {
        active();
        const pending=[...selected].filter(item=>!item.done&&!item.error).sort((a,b)=>a.deadlineAt-b.deadlineAt);
        if(!pending.length)break;
        let wake=Infinity;
        for(const item of pending){
          active();
          const blockedBy=item.dependsOn.filter(dep=>entries.get(dep)!.error);
          if(blockedBy.length){
            item.error=entries.get(blockedBy[0])!.error;
            await note(item.label,'blocked',{blockedBy});
            continue;
          }
          if(item.dependsOn.some(dep=>!entries.get(dep)!.done)&&Date.now()<item.deadlineAt){
            wake=Math.min(wake,item.deadlineAt);
            continue;
          }
          if(item.next>Date.now()){wake=Math.min(wake,item.next);continue;}
          try {await sample(item);}
          catch(error){
            item.error=fail(error);
            const failed=error instanceof Error&&'matcherResult' in error;
            await note(item.label,failed?'failed':'error',{reason:safeCause(error)});
          }
          wake=Math.min(wake,item.done||item.error?0:item.next);
        }
        if(wake>Date.now()&&Number.isFinite(wake))await delay(wake-Date.now(),undefined,{signal});
      }
      const error=[...selected].find(item=>item.error)?.error;
      if(error)throw error;
    } finally {busy=false;}
  }
  let result:T;
  try {
    active();
    result=await work({defer,async before(targets){
      if(closed||!Array.isArray(targets)||!targets.length||!targets.every(digest))
        throw fail(Error('REVIEW_INVALID · 需要明确即将覆盖的对象'));
      await flush(targets);
    }});
  }catch(error){fail(error);}
  closed=true;
  try {await flush();}catch(error){fail(error);}
  if(first)throw first;
  return result!;
}

// Playwright serializes cases within each worker. Only the active fixture
// collects opaque method IDs, with a fresh set on every attempt.
export interface ApiOperation {
  id:string;
  readPath:string;
  target:string;
  previous:string|null;
  before:string|boolean|number;
  after:string|boolean|number;
  fields:Record<'owner'|'target'|'value'|'status'|'id',string>;
  ready:string;
  applied:string;
  rejected:string;
}
interface ApiMutation {
  label:string;
  /** Use the project's current session. Never include its value in the plan or evidence. */
  authorization:()=>Promise<string>;
  method:'POST'|'PUT'|'PATCH'|'DELETE';
  path:string;
  body?:Record<string,unknown>;
  operation:ApiOperation;
}
interface ApiReceipt {
  state:'applied'|'rejected'|'unconfirmed';
  response:string;
  replayed:boolean;
}
const globals=globalThis as typeof globalThis & {
  __dolinaTestLabLoaded?:()=>string;
  __dolinaTestLabHelperHit?:(key:string)=>void;
  __dolinaTestLabApi?:(plan:ApiMutation,signal:AbortSignal)=>Promise<ApiReceipt>;
};

export const test = base.extend<{ lab: {
  /** Bind one verified identity to a read-only preflight, without including it in the report. */
  bindTestIdentity(account:string):void;
  roundTrip(plan:RoundTripPlan):Promise<void>;
  withTestData<T,R>(plan:TestDataPlan<T>|KeepCurrentPlan<T>, work:()=>Promise<R>):Promise<R>;
  verifyTestData<T=unknown>(plan:RecoveryCheck<T>|KeepCurrentCheck):Promise<void>;
  recoverTestData<T=unknown>(plan:RecoveryPlan<T>):Promise<void>;
  state(label:string,device:Device,locator:Locator):Promise<DeviceState>;
  withRestore<T,R>(plan:RestorePlan<T>, work:()=>Promise<R>):Promise<R>;
  precondition(condition:Precondition):Promise<void>;
  baseline(value:{build:string,data:string,dependencies:string}):void;
  ensure(plan:Prerequisite):Promise<void>;
  checkpoints(steps:readonly Checkpoint[]):Promise<void>;
  withReviews<T>(work:(reviews:Reviews)=>Promise<T>):Promise<T>;
  /** Select once. The recognition budget does not shorten the business step. */
  route<T>(plan:RoutePlan<T>):Promise<T>;
  waitForUser(question:string, check:()=>Promise<boolean>, options?:UserWaitOptions):Promise<void>;
  sensitive<T>(work:()=>Promise<T>):Promise<T>;
  step<T>(title: string, body: () => Promise<T>): Promise<T>;
  http(entry: HttpEvidence): Promise<void>;
  apiMutation(plan:ApiMutation):Promise<ApiReceipt>;
  check(check: Check, attach?: (step: TestStepInfo) => Promise<void>): Promise<void>;
  checkGroup(checks:readonly GroupCheck[]):Promise<void>;
  observe(label: string, value: unknown, source: 'ui' | 'api' | 'db' | 'log'): Promise<void>;
} }>({
  lab: async ({}, use, info) => {
    const lifetime=new AbortController();
    const record=recorder(info,lifetime.signal);
    let baseline:string|undefined;
    // A project may catch a failed check to restore the session and finish
    // independent work. Its original assertion still belongs to this attempt.
    let failedCheck:Error|undefined;
    let failedChecks=0;
    const active=()=>{lifetime.signal.throwIfAborted();record.assertActive();};
    const remember=(error:Error)=>{failedCheck??=error;failedChecks++;};
    let identity:{path:string,tag:string}|undefined;
    let identityCalls=0;
    const compare=async(check:Check,attach?:(step:TestStepInfo)=>Promise<void>)=>{
      await base.step(check.label, async step => {
        await attach?.(step);
        await evidence(info, 'check', check);
        try {expect(check.actual, check.label).toEqual(check.expected);}
        catch(error){
          failedChecks++;
          if(error instanceof Error&&'matcherResult' in error)failedCheck??=error;
          if(!attach)await record.shoot(step,true);
          throw error;
        }
        if(!attach)await record.shoot(step,false,'断言现场');
      });
    };
    const hits=new Set<string>();
    const repeated=new Set<string>();
    const collect=(key:string)=>{
      if(!/^[a-f0-9]{64}$/.test(key))return;
      const sample=methodSample.getStore();
      if(sample){
        if(sample.key)sample.ambiguous=true;
        else sample.key=key;
      }
      if(hits.has(key))repeated.add(key);
      else if(hits.size<256)hits.add(key);
    };
    if(process.env.TESTLAB_RUN_ID && !globals.__dolinaTestLabHelperHit)globals.__dolinaTestLabHelperHit=collect;
    try {await use({
      sensitive:record.sensitive,
      bindTestIdentity(account) {
        const platform=info.project.name;
        const dir=process.env.TESTLAB_INPUT_DIR;
        if(lifetime.signal.aborted || !dir || !process.env.TESTLAB_RUN_ID ||
          (platform!=='ios' && platform!=='android') || platform!==process.env.TESTLAB_IDENTITY_PLATFORM ||
          info.retry || info.repeatEachIndex)
          throw Error('IDENTITY_UNAVAILABLE · 请在当前会话明确设备和应用，单独调试只读身份预检');
        const path=join(dir,'identity-'+platform);
        if(++identityCalls!==1){
          identity=undefined;
          try {writeFileSync(path+'.invalid','',{flag:'wx',mode:0o600});} catch {}
          throw Error('IDENTITY_REPEATED · 每次预检只能绑定一次身份');
        }
        identity={path,tag:testAccountTag(account)};
      },
      roundTrip: ({switchAccount,...plan}) => record.sensitive(async()=>{
        const switchLogin=async(op:'login'|'returnLogin')=>record.sensitive(async()=>{
          if(!switchAccount)throw Error('ROUNDTRIP_LOGIN · 需要当前工程的切换及身份核实方法');
          lifetime.signal.throwIfAborted();
          const spec=await accountTransition(plan.device,info.retry,op);
          const expected=spec.to;
          let observed:string;
          try{observed=testAccountTag(await switchAccount(spec));}
          catch{throw Error('ROUNDTRIP_LOGIN · 登录切换未核实，先查当前身份，不重复提交');}
          if(observed!==expected)throw Error('ROUNDTRIP_LOGIN · 当前登录与授权身份不符');
          if(op==='returnLogin')await accountTransition(plan.device,info.retry,'loginVerified',observed);
        });
        const sequence=process.env.TESTLAB_ACCOUNT_SEQUENCE==='1';
        if(sequence)await switchLogin('login');
        let permit:Awaited<ReturnType<typeof claimTestData>>|undefined;
        let keys:{salt:string,exclude:string[],addDeadlineAt?:number,progressWatch?:boolean}|undefined;
        let verify:(()=>Promise<void>)|undefined;
        const execute=()=>runRoundTrip(plan,{
          withTestData:(scope,work)=>withTestData(info,scope,()=>{
            // withRestore just checked identity and acquired this grant.
            // No project code ran between that check and this callback.
            if(!permit?.active())throw Error('ROUNDTRIP_STOPPED');
            return work(verify,true);
          },lifetime.signal,async(grant,identity)=>{
            keys=await grant.trip('open');
            permit=grant;
            verify=identity;
          }),
          signal:lifetime.signal,check:compare,selectCandidate,compareMembership,
          precondition:condition=>precondition(info,condition),
          addDeadlineAt:()=>keys?.addDeadlineAt,
          canAdd:async()=>!keys?.progressWatch || (await permit?.trip('canAdd'))===true,
          exclude:(group,id)=>!!keys?.exclude.includes(tripKey(keys.salt,group,id)),
          async record(event:RoundTripEvent){
            if(!permit?.active())throw Error('ROUNDTRIP_STOPPED');
            await permit.trip(event);
            record.mutation(event);
          }
        });
        try{await execute();}
        catch(error){
          // An unresolved write blocks logout. Do not replace the business
          // error with a second failure from the final identity check.
          if(sequence&&!lifetime.signal.aborted)await switchLogin('returnLogin').catch(()=>{});
          throw error;
        }
        if(sequence)await switchLogin('returnLogin');
      },false),
      withTestData: (plan,work) => record.sensitive(()=>{
        const previous=failedChecks;
        return plan.disposition==='keep-current'
          ?keepCurrent(info,{mode:'write',plan,work},lifetime.signal,()=>failedChecks!==previous)
          :withTestData(info,plan,work,lifetime.signal);
      },false),
      verifyTestData: plan => record.sensitive(()=>{
        const previous=failedChecks;
        return plan.disposition==='keep-current'
          ?keepCurrent(info,{mode:'verify',plan},lifetime.signal,()=>failedChecks!==previous)
          :checkRecovery(info,plan);
      },false),
      recoverTestData: plan => record.sensitive(()=>checkRecovery(info,plan,plan),false),
      async state(label,device,locator) {
        if(!label.trim()||label.length>80)throw Error('需要简短的状态名称');
        const value=await device.state(locator);
        if(!record.hidden()&&!value.sensitive)await evidence(info,'observe',{label,kind:'state',source:'ui',value});
        return value;
      },
      withRestore: (plan,work) => withRestore(info,plan,work),
      precondition: condition => precondition(info,condition),
      baseline({build,data,dependencies}) {
        if(![build,data,dependencies].every(d=>typeof d==='string'&&/^[a-f0-9]{64}$/.test(d)))
          throw Error('BASELINE_INVALID · 只记录实测构建、数据快照和依赖的 SHA-256');
        const value=JSON.stringify({build,data,dependencies});
        if(baseline===value)return;
        info.annotations.push({type:'_testlab.baseline',description:value});
        if(baseline)throw Error('BASELINE_CHANGED · 同一次尝试的运行基线发生变化');
        baseline=value;
      },
      ensure: plan => ensure(info,plan,lifetime.signal),
      async checkpoints(steps) {
        try{await checkpoints(info,steps,lifetime.signal,active);}
        catch(error){remember(error instanceof Error?error:Error('CHECKPOINT_INVALID'));throw error;}
      },
      withReviews:work=>withReviews(info,work,compare,lifetime.signal,active,remember),
      route: plan => route(info,plan,lifetime.signal),
      waitForUser: (question,check,options) => record.sensitive(()=>waitForUser(info,question,check,options,
        (step,phase)=>record.shoot(step,false,phase)),false),
      step: record.step,
      async apiMutation(plan) {
        const submit=globals.__dolinaTestLabApi;
        if(!submit||info.project.name!=='api'||info.retry||!plan?.label?.trim()||plan.label.length>180)
          throw Error('API_OPERATION_SCOPE · 使用新版运行器、单次接口用例、apiAccount 和已配置的核验账号');
        let receipt;
        try{receipt=await submit(plan,lifetime.signal);}
        catch(error){
          await evidence(info,'observe',{kind:'apiMutation',label:plan.label,value:'blocked'});
          throw error;
        }
        if(!receipt.replayed&&!/^2\d\d$/.test(receipt.response))
          await incident(info,plan.label,'submission',receipt.response);
        await evidence(info,'observe',{kind:'apiMutation',label:plan.label,value:receipt.state,
          response:receipt.response,replayed:receipt.replayed});
        if(receipt.state!=='applied')throw Error(receipt.state==='rejected'
          ?'API_REJECTED · 已核实请求被拒绝且原值未变'
          :'API_UNCONFIRMED · 请用原 operation 回读，勿重放写入');
        return receipt;
      },
      async http(entry) {
        const url = new URL(entry.response.url());
        const path = url.pathname.slice(0, 512);
        const scheme = ['https:', 'http:'].includes(url.protocol) ? url.protocol.slice(0,-1) : undefined;
        const traceId = entry.response.headers()['x-trace-id']?.slice(0, 128);
        await evidence(info, 'http', { label:entry.method + ' ' + path, method:entry.method, scheme, path,
          status:entry.response.status(), durationMs:Math.max(0,Math.round(performance.now() - entry.startedAt)),
          traceId, request:fields(entry.requestFields), response:fields(entry.responseFields) });
      },
      check:compare,
      checkGroup:checks=>checkGroup(info,checks,compare,lifetime.signal),
      observe: (label, value, source) => evidence(info, 'observe', { label, value, source }),
    });}finally{
      if(globals.__dolinaTestLabHelperHit===collect)delete globals.__dolinaTestLabHelperHit;
      lifetime.abort();
      record.stop();
      // Multiple calls cannot be distinguished by a method-level history entry.
      for(let i=info.annotations.length-1;i>=0;i--){
        const annotation=info.annotations[i];
        if(annotation.type==='_testlab.effect'&&repeated.has(annotation.description?.slice(0,64)??''))
          info.annotations.splice(i,1);
      }
      if(hits.size)info.annotations.push({type:'_testlab.helpers',description:[...hits].join(',')});
      const loaded=globals.__dolinaTestLabLoaded?.();
      if(loaded)info.annotations.push({type:'_testlab.loaded',description:loaded});
    }
    if(info.status==='passed'&&failedCheck)throw failedCheck;
    // Only the runner's private directory survives until terminal validation.
    // Never place the identity in the execution copy, annotations or attachments.
    if(info.status==='passed' && identityCalls>1)throw Error('IDENTITY_REPEATED · 请重新预检');
    if(info.status==='passed' && identity){
      try {writeFileSync(identity.path+'.tag',identity.tag,{flag:'wx',mode:0o600});}
      catch {throw Error('IDENTITY_UNAVAILABLE · 无法写入本次预检，请重新核实身份');}
    }
  },
});
export { expect };

// Playwright exposes annotations before setup starts, including on retries.
// Reuse the same titles in lab.step to keep indices stable across branches.
export function planSteps(...titles:string[]) {
  const description=JSON.stringify(titles);
  if(!titles.length||titles.length>10000||description.length>65536||
    titles.some(t=>typeof t!=='string'||!t.trim()||t.length>180||/[\x00-\x1f]/.test(t))||
    new Set(titles).size!==titles.length)throw Error('步骤计划需要简短、非空且不重复的业务步骤名称');
  return {annotation:{type:'testlab.steps',description}};
}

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
export { type HybridRequest, type HybridResult, type WebViewTarget, openDevice, stateIn, canInspectViewport, type PageWait, type PageSignal, type EntryWait, type DeviceReadTiming, permissionPrompt, testAccountTag, type DeviceWait, type DeviceNode, type DeviceState, type PermissionPrompt, type Device, type Locator, type DialogRule, type DeviceTree } from './device.mjs';
