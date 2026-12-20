import {
  EventTypes,
  miniAppLimits as limits,
  MiniAppChanged,
  type MiniAppExportRequest,
  type MiniAppMount,
  type MiniAppRenewed,
  topic,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { createMiniAppDispatch, type HostTransport } from "./mini-app-dispatch";

export type LostMount = "offline" | "unavailable" | "changed";
export type MountObserver = {
  frame: (frame: TopicFrame) => void;
  ready: (lastSeq: number) => void;
  lost: (reason: LostMount) => void;
};
export type ConnectMount = (name: string, cursor: number, events: MountObserver) => () => void;
interface MountOptions extends HostTransport {
  mount: MiniAppMount;
  current: () => boolean;
  connect: ConnectMount;
  closed: (reason: LostMount) => void;
  close: () => Promise<void>;
  renew: (signal: AbortSignal) => Promise<MiniAppRenewed>;
}

/** One opening, one subscription, one private dispatch queue. Clearing a mounted generation is
 * synchronous. No cleanup or renewal promise can reopen the generation or touch a later frame. */
export function createMiniAppMount(options: MountOptions) {
  const { mount } = options;
  const name = topic("map", mount.mountId);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const gate = Promise.withResolvers<void>();
  const watching = new Set(
    mount.snapshot.collections
      .filter((c) => c.operations.includes("subscribe"))
      .slice(0, limits.subscriptions)
      .map((c) => c.alias),
  );
  let deliver: ((aliases: string[]) => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let renewal: Promise<number> | undefined;
  let renewAt: ReturnType<typeof setTimeout> | undefined;
  let expireAt: ReturnType<typeof setTimeout> | undefined;
  let flushAt: ReturnType<typeof setTimeout> | undefined;
  let lastSeq = mount.lastSeq;
  let started = false,
    dirty = false;
  const deadline = setTimeout(() => retire("unavailable"), limits.handshakeMs);
  function valid() {
    return !signal.aborted && options.current() && Date.parse(mount.expiresAt) > Date.now();
  }
  function retire(reason?: LostMount) {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(renewAt);
    clearTimeout(expireAt);
    clearTimeout(deadline);
    clearTimeout(flushAt);
    deliver = undefined;
    watching.clear();
    unsubscribe?.();
    unsubscribe = undefined;
    if (!started) gate.reject(new Error("Viewer unavailable"));
    if (reason) options.closed(reason);
    if (options.current()) void options.close().catch(() => {});
  }
  function flush() {
    if (!started || !deliver || !dirty || flushAt || signal.aborted) return;
    flushAt = setTimeout(() => {
      flushAt = undefined;
      if (!valid()) return retire("unavailable");
      if (!deliver) return;
      dirty = false;
      if (watching.size) deliver([...watching].sort());
    }, 40);
  }
  function schedule() {
    clearTimeout(renewAt);
    clearTimeout(expireAt);
    const remaining = Date.parse(mount.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return retire("unavailable");
    expireAt = setTimeout(() => retire("unavailable"), Math.min(remaining, limits.mountMs));
    renewAt = setTimeout(
      () => {
        void renew().catch(() => retire("unavailable"));
      },
      Math.min(remaining * 0.75, limits.mountMs * 0.75),
    );
  }
  async function renew() {
    if (!valid()) throw new Error("Viewer closed");
    if (renewal) return renewal;
    renewal = options
      .renew(signal)
      .then((result) => {
        if (!valid() || result.lastSeq > lastSeq || Date.parse(result.expiresAt) <= Date.now())
          throw new Error("Viewer closed");
        mount.expiresAt = result.expiresAt;
        schedule();
        return result.lastCall;
      })
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  }
  function frame(frame: TopicFrame) {
    if (!valid() || frame.topic !== name || frame.op !== "ev" || frame.type !== EventTypes.miniAppChanged)
      return retire("unavailable");
    if (frame.seq <= lastSeq) return;
    if (frame.seq !== lastSeq + 1) return retire("unavailable");
    const payload = MiniAppChanged.safeParse(frame.data);
    if (!payload.success || payload.data.kind === "closed") return retire("unavailable");
    lastSeq = frame.seq;
    dirty = true;
    flush();
  }
  const dispatch = createMiniAppDispatch({
    ...options,
    signal,
    recover: renew,
    authorised: () => started && valid(),
    failed: () => retire("unavailable"),
    watch: (alias, active) => {
      if (active) watching.add(alias);
      else watching.delete(alias);
    },
  });
  if (!valid()) retire("unavailable");
  else {
    schedule();
    try {
      unsubscribe = options.connect(name, lastSeq, {
        frame,
        lost: retire,
        ready(cursor) {
          if (!valid() || cursor !== lastSeq || started) return retire("unavailable");
          clearTimeout(deadline);
          started = true;
          gate.resolve();
          flush();
        },
      });
      if (signal.aborted) unsubscribe();
    } catch {
      retire("unavailable");
    }
  }
  return {
    ready: gate.promise,
    signal,
    dispatch,
    latest: dispatch.latest,
    snapshot: mount.snapshot,
    close: () => retire(),
    subscribe(invalidate: (aliases: string[]) => void) {
      if (!valid() || !started || deliver) {
        retire("unavailable");
        return () => {};
      }
      deliver = invalidate;
      flush();
      return () => {
        if (deliver === invalidate) deliver = undefined;
      };
    },
  };
}
export type LiveMiniApp = ReturnType<typeof createMiniAppMount> & {
  exportCsv?: (
    collectionId: string,
    query: MiniAppExportRequest["query"],
    signal: AbortSignal,
  ) => Promise<void>;
};
