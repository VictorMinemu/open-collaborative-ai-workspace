import { isApiError } from "./api";

/** A 403 or 404: the answer is no longer this viewer's to see. */
export const refusedRead = (err: unknown): boolean => isApiError(err, 403) || isApiError(err, 404);

/** What a list shows of a query that is read again and again (the parts of a TanStack Query result it needs). */
export interface KeptQuery<T> {
  data: T | undefined;
  isError: boolean;
  error: unknown;
  errorUpdateCount: number;
}

export interface Kept<T> {
  data: T | undefined;
  /** Nothing to show and the last request failed. */
  failed: boolean;
  /** `data` is from before a refresh that failed. */
  stale: boolean;
}

/**
 * A refresh never empties a list: what arrived last stays until something newer does (`stale` says so), and only a list
 * that never arrived is `failed`. It stays failed while it is read again: TanStack Query puts a query without data back
 * to `pending` on every attempt, which made the page flicker between "Loading" and the error (2026-12-28, point 8).
 * Data the viewer may no longer read is dropped, never kept.
 */
export function keptQuery<T>(q: KeptQuery<T>): Kept<T> {
  const data = q.isError && refusedRead(q.error) ? undefined : q.data;
  return {
    data,
    failed: data === undefined && (q.isError || q.errorUpdateCount > 0),
    stale: data !== undefined && q.isError,
  };
}

/** `keptQuery` as the status a tree root shows. */
export function keptStatus(q: KeptQuery<unknown>): "ready" | "error" | "loading" {
  const kept = keptQuery(q);
  return kept.data !== undefined ? "ready" : kept.failed ? "error" : "loading";
}
