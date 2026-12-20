"use client";

import {
  canonicalFileName,
  SESSION_FILE_LOOKUP_LIMITS as limits,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { api, isApiError } from "./api";
import { watchSessionFileProof } from "./use-live-session";
import type { WorkSessionScope } from "./workzone-queries";

type FileChoice = WorkSessionFileLookupResult["files"][number];
type WithoutFiles =
  | "idle"
  | "loading"
  | "checking"
  | "empty"
  | "expired"
  | "invalid"
  | "unavailable"
  | "offline"
  | "refused";
export type FileLookupState = { prefix: string } & (
  | { status: WithoutFiles }
  | ({ status: "ready" } & WorkSessionFileLookupResult)
  | { status: "selected"; file: FileChoice }
);

const idle: FileLookupState = { status: "idle", prefix: "" };

/** One view owns its candidates. Keep names and handles out of query caches,
 * URLs and storage. A candidate alone never counts as a verified selection. */
export function createSessionFileLookup(
  scope: WorkSessionScope,
  checkoutGeneration: string,
  watch?: (close: () => void) => (() => void) | undefined,
) {
  let unwatch: (() => void) | undefined;
  let state: FileLookupState = idle;
  let mounted = false;
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const current = () => mounted && !!scope.viewer && scope.current() && !scope.signal.aborted;

  function publish(next: FileLookupState) {
    state = next;
    for (const listener of listeners) listener();
  }
  function cancel() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
  }
  function close() {
    mounted = false;
    unwatch?.();
    unwatch = undefined;
    scope.signal.removeEventListener("abort", close);
    cancel();
    publish(idle);
  }
  function clear() {
    cancel();
    publish(idle);
  }
  function expire() {
    cancel();
    publish({ status: "expired", prefix: "" });
  }
  async function lookup(request: WorkSessionFileLookupRequest, prefix: string, exact?: FileChoice) {
    if (!current()) return;
    cancel();
    const pending = new AbortController();
    active = pending;
    // The original choice can expire while its validation is still in flight.
    if (exact)
      timer = setTimeout(expire, Math.min(Date.parse(exact.expiresAt) - Date.now(), limits.selectionMs));
    const matches = () => active === pending && current();
    try {
      const result = await api.post<unknown>(`/api/v1/work-sessions/${scope.id}/files/lookup`, {
        body: request,
        signal: pending.signal,
      });
      if (!matches()) return;
      clearTimeout(timer);
      const { files, truncated } = WorkSessionFileLookupResult.parse(result);
      if (new Set(files.map((file) => file.handle)).size !== files.length) {
        publish({ status: "unavailable", prefix: "" });
        return;
      }
      if (exact) {
        const checked = files[0];
        if (
          truncated ||
          files.length !== 1 ||
          !checked ||
          checked.handle !== exact.handle ||
          checked.path !== exact.path ||
          checked.expiresAt !== exact.expiresAt
        ) {
          publish({ status: "unavailable", prefix: "" });
          return;
        }
      } else if (files.some((file) => !canonicalFileName(file.path).startsWith(canonicalFileName(prefix)))) {
        publish({ status: "unavailable", prefix });
        return;
      }
      if (!files.length && !truncated) {
        publish({ status: "empty", prefix });
        return;
      }
      if (files.length) {
        const delay = Math.min(...files.map((file) => Date.parse(file.expiresAt))) - Date.now();
        if (delay <= 0) return expire();
        timer = setTimeout(expire, Math.min(delay, limits.selectionMs));
      }
      publish(
        exact ? { status: "selected", file: exact, prefix } : { status: "ready", files, truncated, prefix },
      );
    } catch (error) {
      if (!matches()) return;
      clearTimeout(timer);
      const status = isApiError(error, 0)
        ? "offline"
        : isApiError(error, 401) || isApiError(error, 403)
          ? "refused"
          : "unavailable";
      publish({ status, prefix: status === "refused" || isApiError(error, 404) || exact ? "" : prefix });
    } finally {
      if (active === pending) active = undefined;
    }
  }
  function change(prefix: string) {
    cancel();
    if (!current() || !prefix) return clear();
    const request = WorkSessionFileLookupRequest.safeParse({ kind: "search", prefix, checkoutGeneration });
    if (!request.success) {
      publish({ prefix, status: "invalid" });
      return;
    }
    publish({ prefix, status: "loading" });
    timer = setTimeout(() => void lookup(request.data, prefix), 250);
  }
  async function select(handle: string) {
    if (!current() || state.status !== "ready") return;
    const file = state.files.find((item) => item.handle === handle);
    if (!file) return;
    if (Date.parse(file.expiresAt) <= Date.now()) return expire();
    const prefix = state.prefix;
    const request = WorkSessionFileLookupRequest.parse({ kind: "validate", handle, checkoutGeneration });
    publish({ prefix, status: "checking" });
    await lookup(request, prefix, file);
  }
  return {
    open() {
      if (!scope.current() || scope.signal.aborted || !scope.viewer) return close;
      mounted = true;
      scope.signal.addEventListener("abort", close, { once: true });
      unwatch = watch?.(close);
      return close;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => (current() ? state : idle),
    change,
    clear,
    select,
    retry: () => change(state.prefix),
  };
}

export function useWorkSessionFiles(
  scope: WorkSessionScope,
  checkoutGeneration: string,
  canMention: boolean,
) {
  const qc = useQueryClient();
  const lookup = useMemo(
    () =>
      createSessionFileLookup(scope, checkoutGeneration, (close) =>
        watchSessionFileProof(qc, scope, checkoutGeneration, canMention, close),
      ),
    [qc, scope, checkoutGeneration, canMention],
  );
  useLayoutEffect(() => lookup.open(), [lookup]);
  const state = useSyncExternalStore(lookup.subscribe, lookup.read, () => idle);
  return { state, change: lookup.change, clear: lookup.clear, select: lookup.select, retry: lookup.retry };
}
