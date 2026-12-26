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
