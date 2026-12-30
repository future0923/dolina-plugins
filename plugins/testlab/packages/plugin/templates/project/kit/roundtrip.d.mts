import type {TripRecovery, TestDataPlan, Precondition, selectCandidate, compareMembership} from './index.js';
import type {CandidatePage} from './pages.mjs';

type Phase = 'business'|'cleanup';
type Action = 'add'|'remove';
type Stage = 'baseline'|'added'|'removed'|'recovery'|'verified';
type Checks = readonly [string,string,string];

export interface RoundTripSnapshot {
  group:string;
  ids:readonly string[];
  /** The entire list, including pagination. A missing frame is not an empty list. */
  complete:boolean;
  /** Observed on the current, ready page. Never reuse a prior observation. */
  fresh:boolean;
  /** True only for a positively identified empty state. */
  empty?:boolean;
  /** Independent evidence that a write cannot arrive later. Required for lost receipts. */
  settled?:boolean;
}

export type TripRecoveryInspection =
  | {status:'restored'|'incomplete'|'conflict'}
  | {status:'pending',group:string,action:Action}
  | {status:'candidate',group:string,target:string};
export function inspectTripRecovery(original:TripRecovery|undefined,frames:readonly RoundTripSnapshot[],
  compare:typeof compareMembership):TripRecoveryInspection;

export interface RoundTripGroup {
  id:string;
  /** Fixed labels for addition, opening from the list, and removal, respectively. */
  checks:Checks;
  excludeIds?:readonly string[];
  /** added/removed must observe the normal return path before diagnostic recovery. */
  read(stage:Stage,target?:string):Promise<RoundTripSnapshot>;
  /** Identify the page before reading its content. Return page even when it shows no list.
   * Settle transient loading within the adapter's bounded read before returning the batch. */
  candidates():Promise<{group:string,rows:readonly {id:string,eligible:boolean}[],complete:boolean,page?:CandidatePage}>;
  /** Find the exact object on a new frame. Never toggle in this callback. */
  locate(action:Action,target:string,phase:Phase):Promise<{id:string,selected:boolean,actionable:boolean}>;
  /** Dispatch exactly once. Unknown receipts must not trigger a retry in the adapter. */
  act(action:Action,target:string,phase:Phase):Promise<void|'unconfirmed'>;
  openFromList(target:string):Promise<{id:string,group:string,fromList:boolean}>;
  /** Opt in only if owns() can precede openFromList(). Read a new frame on
   * the opened detail and bind the exact selected target for act(). Never
   * navigate, mutate, or return a cached frame. Cleanup still uses locate. */
  locateOpened?(target:string):Promise<{group:string,id:string,fresh:boolean,selected:boolean,actionable:boolean}>;
  /** Fresh independent ownership proof, not just a membership difference. */
  owns(target:string):Promise<boolean>;
}

export interface RoundTripPlan extends Omit<TestDataPlan<unknown>,'capture'|'restore'|'verify'|'owns'> {
  groups:readonly RoundTripGroup[];
  /** Only for a locally authorized test account sequence. Return a fresh identity, never a credential. */
  switchAccount?:(spec:{from:string;to:string;login:{user:string;code:string;consent:boolean;channel:string}})=>Promise<string>;
  requireEmpty?:boolean;
}

export type RoundTripEvent = {group:string} & (
  | {kind:'baseline',checks:Checks,ids:readonly string[],empty:boolean}
  | ({target:string,action:Action,phase:Phase} & ({kind:'intent'}|{kind:'receipt',outcome:'returned'|'unknown'}))
  | {kind:'added'|'removed',label:string,target:string,ids:readonly string[],empty:boolean}
  | {kind:'detail',label:string,target:string,expectedTarget:string}
  | {kind:'verified',ids:readonly string[],empty:boolean}
);

type VerifyIdentity = ()=>Promise<void>;
export interface RoundTripRuntime {
  withTestData:(plan:TestDataPlan<ReadonlyMap<string,readonly string[]>>,work:(verifyIdentity?:VerifyIdentity,verifiedAtBegin?:boolean)=>Promise<void>)=>Promise<void>;
  check:(check:{label:string,expected:string,actual:string})=>Promise<void>;
  precondition:(condition:Precondition)=>Promise<void>;
  selectCandidate:typeof selectCandidate;
  compareMembership:typeof compareMembership;
  /** Handle privately. Do not log raw identifiers or issue an action before this resolves. */
  record:(event:RoundTripEvent)=>Promise<void>;
  verifyIdentity?:VerifyIdentity;
  /** Read-only check. Polling cannot extend the service's progress window. */
  canAdd?:()=>Promise<boolean>;
  /** Older services may still send a fixed cutoff. */
  addDeadlineAt?:()=>number|undefined;
  signal?:AbortSignal;
  exclude?:(group:string,id:string)=>boolean;
}
export function runRoundTrip(plan:RoundTripPlan,runtime:RoundTripRuntime):Promise<void>;
