export interface CandidatePage {
  /** Match page-specific landmarks independently of result rows. False means a different page was identified. */
  arrived: boolean | 'unknown';
  /** Current, trustworthy observation. Never set for stale, obscured or truncated evidence. */
  fresh: boolean;
  loading?: boolean;
  loadFailed?: boolean;
  /** An explicit visible empty state for this scope, not a missing list or a server diagnosis. */
  empty?: boolean;
}

export type CandidatePageDecision =
  | {status:'not-arrived';action:'check-navigation'}
  | {status:'unknown';action:'inspect'}
  | {status:'loading';action:'wait'}
  | {status:'load-failed';action:'diagnose'}
  | {status:'empty'|'no-candidate';action:'block'}
  | {status:'candidates';action:'select'}
  | {status:'ready';action:'verify'};

/** Pass the selectCandidate result from the same rows to distinguish ready from no-candidate. */
export function classifyCandidatePage<T>(batch:{
  page:CandidatePage;
  rows:readonly T[];
  complete:boolean;
},selection?:{status:'selected';id:string;row:T}|{status:'incomplete'|'ambiguous'|'none'}):CandidatePageDecision;

export interface PageFrame<T> {
  rows: readonly T[];
  /** True only when the whole frame was read without gaps. */
  complete: boolean;
  /** True only when the reader positively confirmed the end of the list. */
  atEnd?: boolean;
  /** A loading or placeholder frame is never data. */
  loading?: boolean;
}

export interface PagesComplete<T> {
  status: 'complete';
  ids: string[];
  rows: T[];
  /** Identities repeated outside a recognised page overlap. Never swallowed. */
  duplicates: string[];
  /** Rows skipped because the next page repeated the previous tail. */
  overlap: number;
  pages: number;
}

export interface PagesIncomplete {
  status: 'incomplete';
  /** loading | partial | empty | identity | frame | error | stalled | limit */
  reason: 'loading' | 'partial' | 'empty' | 'identity' | 'frame' | 'error' | 'stalled' | 'limit';
  pages: number;
  /** What was collected so far. Never treat as the whole list. */
  ids: string[];
  error?: unknown;
}

export function collectPages<T>(options: {
  read(page: number): PageFrame<T> | Promise<PageFrame<T>>;
  maxPages?: number;
  key?(row: T): string | undefined;
}): Promise<PagesComplete<T> | PagesIncomplete>;
