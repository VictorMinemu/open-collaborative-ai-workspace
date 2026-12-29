"use client";

import {
  EphemeralTypes,
  type LiveInputFrame,
  type LiveServerFrame,
  type Permission,
  PRESENCE_CLIENT_THROTTLE_MS,
  type WorkActivitySignal,
  type WorkLiveClientFrame,
  WorkSessionFollow,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { connectLive, type LiveConnection, type LiveSocketOptions } from "@/components/browser/live-socket";
import {
  CONTROL_LOST,
  canTake,
  type LiveUiState,
  type LiveView,
  nextLeaseDeadline,
  showsFrames,
  uiStateOf,
} from "@/components/browser/live-store";
import { api } from "./api";
import type { TranscriptRead } from "./live-answers";
import { signedInMe, useMe } from "./queries";
import { usePresence, useRealtime, useRealtimeStatus } from "./realtime";
import { useWorkSessionScope, workSessionScope, wzKeys } from "./workzone-queries";

/** A write receipt cannot supersede a more recent decision in another tab. Only the
 * viewer-bound session read supplies the header, including after an ambiguous failure. */
export async function changeWorkSessionFollow(
  qc: QueryClient,
  viewer: string,
  id: string,
  enabled: boolean,
  signal: AbortSignal,
) {
  const queryKey = wzKeys.session(id);
  const scope = workSessionScope(qc, id);
  const current = () => {
    if (signal.aborted || !viewer || scope.viewer !== viewer || !scope.current()) return;
    const detail = qc.getQueryData<TranscriptRead>(queryKey);
    return detail?.session.id === id ? detail : undefined;
  };
  const before = current();
  if (!before || before.rightsPending || before.following !== !enabled) return "discarded";
  let confirmed = false;
  try {
    const write = enabled ? api.put : api.del;
    const result = await write(`/api/v1/work-sessions/${id}/follow`, {
      schema: WorkSessionFollow,
      signal: AbortSignal.any([signal, scope.signal]),
    });
    confirmed = result.sessionId === id && result.following === enabled;
  } catch {
    // A timed out request could still have committed. Fetch the authoritative state below.
  }
  if (!current()) return "discarded";
  await qc.invalidateQueries({ queryKey, exact: true });
  const after = current();
  if (!after) return "discarded";
  return confirmed && !after.rightsPending && after.following === enabled ? "saved" : "conflict";
}

export function useWorkSessionFollow(id: string, detail?: TranscriptRead) {
  const qc = useQueryClient();
  const scope = useWorkSessionScope(id);
  const { viewer } = scope;
  const pending = useRef<AbortController | null>(null);
  const status = useRealtimeStatus();
  const last = useRef(status);
  useEffect(() => {
    if (last.current !== "open" && status === "open" && scope.current() && viewer) {
      void qc.invalidateQueries({ queryKey: wzKeys.session(id), exact: true }, { cancelRefetch: false });
    }
    last.current = status;
  }, [id, qc, viewer, status, scope]);
  useEffect(() => {
    if (!viewer || !id) return;
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [viewer, id]);
  const change = useMutation({
    mutationKey: ["wz", "follow", viewer, id, scope.generation],
    retry: false,
    gcTime: 0,
    networkMode: "always",
    mutationFn: ({ enabled, controller }: { enabled: boolean; controller: AbortController }) =>
      scope.current()
        ? changeWorkSessionFollow(qc, viewer ?? "", id, enabled, controller.signal)
        : Promise.resolve("discarded" as const),
    onSettled: (_data, _err, { controller }) => {
      if (pending.current === controller) pending.current = null;
    },
  });
  const following = viewer && detail?.session.id === id ? detail.following : undefined;
  const busy = !!detail?.rightsPending || change.isPending;
  return {
    following,
    busy,
    conflict: change.data === "conflict" || change.isError,
    toggle: () => {
      if (!scope.current() || pending.current || busy || following === undefined) return;
      const controller = new AbortController();
      pending.current = controller;
      change.mutate({ enabled: !following, controller });
    },
  };
}

type Signal = WorkActivitySignal["state"];
export function workSignal({
  connected,
  focused,
  typing,
  canType,
  viewingDiff,
}: {
  connected: boolean;
  focused: boolean;
  typing: boolean;
  canType: boolean;
  viewingDiff: boolean;
}): Signal | null {
  if (!connected) return null;
  if (!focused) return "away";
  if (viewingDiff) return "viewing_diff";
  return typing && canType ? "typing" : "passive";
}

/** Reuse the foreground ws subscription. Never queue input across tabs, changes of
 * permission or a lost socket. Only an enum leaves the composer. */
export function useWorkSessionActivity(id: string, canType: boolean, viewingDiff: boolean) {
  const scope = useWorkSessionScope(id);
  const client = useRealtime();
  const status = useRealtimeStatus();
  const userId = signedInMe(useMe({ enabled: false }))?.user.id;
  const topic = `ws:${id}`;
  const joined = usePresence(topic).some((member) => member.userId === userId);
  const report = useRef<((typing: boolean) => void) | null>(null);
  useEffect(() => {
    const connected = joined && status === "open";
    if (!client || !connected) return;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let resume: ReturnType<typeof setTimeout> | undefined;
    let previous: Signal | null = null;
    let sent = 0;
    const update = (typing: boolean, force = false) => {
      clearTimeout(expiry);
      if (!scope.current()) return;
      const focused = !document.hidden && document.hasFocus();
      const state = workSignal({ connected, focused, typing, canType, viewingDiff });
      if (state === "typing") expiry = setTimeout(() => update(false), 4000);
      // The app-wide monitor already handles document visibility and idle.
      if (!state || document.hidden || client.status.getState().status !== "open") return;
      if (!force && previous === state && (state !== "typing" || Date.now() - sent < 2000)) return;
      client.sendEphemeral(topic, EphemeralTypes.workSessionActivity, { state });
      sent = Date.now();
      previous = state;
    };
    const focus = () => {
      clearTimeout(resume);
      update(false);
      // Global Online can trail a rapid tab switch by one throttle interval.
      if (viewingDiff && !document.hidden && document.hasFocus())
        resume = setTimeout(() => update(false, true), PRESENCE_CLIENT_THROTTLE_MS + 50);
    };
    report.current = update;
    focus();
    window.addEventListener("focus", focus);
    window.addEventListener("blur", focus);
    document.addEventListener("visibilitychange", focus);
    return () => {
      report.current = null;
      clearTimeout(expiry);
      clearTimeout(resume);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", focus);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [client, joined, status, topic, canType, viewingDiff, scope]);
  return useCallback((typing: boolean) => report.current?.(typing), []);
}

/** Only the effective rights in the active viewer's detail authorize a checkout read. */
export function workCanViewChanges(detail: { viewerCan?: readonly Permission[] }) {
  return detail.viewerCan?.includes("work_session.diff_view") === true;
}

/**
 * The live view of one Work Zone session's browser (07.13-16; D-15, D-20, D-27, PD-13). One socket per open Browser
 * panel, through the bots' `connectLive` with the session's own route (`workLivePath`): the same authentication (the
 * access JWT as a subprotocol, never in the URL), reconnects, silence checks and final close codes. Its state has the
 * bots' `LiveView` shape (the session as the context, the runtime's label as the "bot"), so their chips, placeholder
 * and words render it unchanged; it lives here, per panel, never in the bots' one global live store.
 *
 * Frames go straight from the socket to the frame element's listeners: only the latest one is held (for an element that
 * mounts after it arrived), and it is dropped whenever the state stops showing the page (private, ended, no
 * permission), so a private page never stays in memory. Nothing here logs (P-10). Unmounting the panel closes the
 * socket, and the API stops asking the device for frames once no one watches.
 *
 * 07.13-21 (D-20, D-22): the person the server lets take control (`viewerCan.control`: the asker of the current or last
 * turn) takes the page, keeps it, types into it and hands it back with "Done, save my sign-in" (`release { save: true }`)
 * or "Done" (`save: false`). Input goes out only while this socket holds the page; the server drops anything before its
 * first `lease` frame anyway. A take asked before the socket is ready (the sign-in card's Open and sign in) waits in
 * `wantControl` and goes out as soon as the server allows it.
 */

/** The Work Zone's `idle`: the socket is open and the session has no page yet ("Nothing to show yet"). */
export function workUiStateOf(v: Pick<LiveView, "conn" | "server">): LiveUiState {
  const s = uiStateOf(v);
  return s === "connecting" && v.conn === "open" && v.server?.state === "connecting" ? "idle" : s;
}

/** States whose frame area shows the page. Unlike the bots' idle, the Work Zone's has no page to show. */
export function workShowsFrames(state: LiveUiState): boolean {
  return state !== "idle" && showsFrames(state);
}

/** Why a take was refused (the server's `refused` frame, or this client knowing it before asking). */
export type WorkRefusal = "not_allowed" | "someone_else" | "expired";

/** The bots' view plus the Work Zone's refusal line (shown under the frame until the next take). */
export interface WorkLiveView extends LiveView {
  refused: WorkRefusal | null;
}

/** The fixed sentence of a refused take, never naming a bot (UI-SPEC Refusals, in the Work Zone's words). */
export function workRefusalSentence(reason: WorkRefusal): string {
  switch (reason) {
    case "not_allowed":
      return "Only the person who asked can take control here.";
    case "someone_else":
      return "Someone else is in control right now.";
    case "expired":
      return "The page closed. The agent can open it again.";
  }
}

/** Take control is offered with `viewerCan.control` on a page that is there (the Work Zone's idle has none). */
export function workCanTake(v: Pick<LiveView, "viewerCan" | "server">, state: LiveUiState): boolean {
  return state !== "idle" && canTake(v, state);
}

export interface WorkLiveHooks {
  /** A short notice for the person (a toast in the panel): "{agent} continues." after a confirmed hand back. */
  notify?: (text: string) => void;
}

export interface FrameBus {
  latest: Blob | null;
  listeners: Set<(jpeg: Blob) => void>;
}

export interface WorkLive {
  getView(): WorkLiveView;
  subscribe(onChange: () => void): () => void;
  frames: FrameBus;
  start(): void;
  /** Closes the socket (1000) and forgets the latest frame. */
  stop(): void;
  /** Try again: a fresh view on a new socket. */
  retry(): void;
  /** Take control now, or as soon as the server allows it. */
  take(): void;
  /** "Keep control" in the last minutes before control ends without input. */
  keep(): void;
  /** Hand back: `save` = "Done, save my sign-in" (D-22). */
  release(save: boolean): void;
  /** One input frame from the frame element, sent only while this person controls the page; never kept or logged. */
  input(frame: LiveInputFrame): void;
}

function freshView(sessionId: string, agent: string, attempt: number): WorkLiveView {
  return {
    contextId: sessionId,
    bot: { id: sessionId, name: agent },
    expanded: false,
    wantControl: false,
    pending: null,
    closeAfterRelease: false,
    conn: "connecting",
    server: null,
    viewerCan: null,
    leaseDeadline: null,
    sensitive: false,
    hasFrame: false,
    attempt,
    signIn: null,
    closeOnRefuse: false,
    phoneArea: null,
    refused: null,
  };
}

export function createWorkLive(
  sessionId: string,
  agent: string,
  options: LiveSocketOptions = {},
  hooks: WorkLiveHooks = {},
): WorkLive {
  let view = freshView(sessionId, agent, 0);
  let conn: LiveConnection | null = null;
  let leaseSeen: string | null = null;
  const listeners = new Set<() => void>();
  const frames: FrameBus = { latest: null, listeners: new Set() };

  const emit = () => {
    for (const l of listeners) l();
  };

  /**
   * A Work Zone frame on the bots' socket: `WorkLiveClientFrame` is structurally one of the bots' client frames
   * (`release` carries an extra `save`), and the socket sends it as JSON unchanged.
   */
  const send = (frame: WorkLiveClientFrame): boolean => conn?.send(frame) ?? false;

  /** A wanted take, sent once the socket is open and the server allows it; refused at once when it never will be. */
  const settleTake = (): Partial<WorkLiveView> | null => {
    if (!view.wantControl || view.conn !== "open" || !view.server || !view.viewerCan) return null;
    const s = workUiStateOf(view);
    if (s === "controlling") return { wantControl: false };
    if (!view.viewerCan.control) return { wantControl: false, refused: "not_allowed" };
    if (s === "private") return { wantControl: false, refused: "someone_else" };
    if (s === "ended" || s === "no_permission") return { wantControl: false, refused: "expired" };
    if (!workCanTake(view, s)) return null;
    return send({ type: "take" }) ? { wantControl: false, pending: "take", refused: null } : null;
  };

  const patch = (p: Partial<WorkLiveView>) => {
    view = { ...view, ...p };
    const taken = settleTake();
    if (taken) view = { ...view, ...taken };
    emit();
  };

  const controlling = () => workUiStateOf(view) === "controlling";

  const onServer = (frame: LiveServerFrame) => {
    switch (frame.type) {
      case "viewerCan":
        patch({ viewerCan: { watch: frame.watch, control: frame.control } });
        return;
      case "lease": {
        const leaseDeadline = nextLeaseDeadline(
          { expiresAt: leaseSeen, deadline: view.leaseDeadline },
          frame.expiresAt,
          Date.now(),
        );
        leaseSeen = frame.expiresAt;
        patch({ leaseDeadline });
        return;
      }
      case "focus":
        patch({ sensitive: frame.sensitive });
        return;
      case "refused":
        patch({ pending: null, wantControl: false, refused: frame.reason });
        return;
      case "state": {
        const before = workUiStateOf(view);
        const after = workUiStateOf({ conn: view.conn, server: frame });
        const next: Partial<WorkLiveView> = { server: frame };
        if (!workShowsFrames(after)) {
          frames.latest = null;
          next.hasFrame = false;
        }
        if (after === "controlling") {
          if (view.pending === "take") next.pending = null;
          next.refused = null;
        } else {
          next.leaseDeadline = null;
          leaseSeen = null;
          if (before === "controlling" && view.pending === "release") {
            next.pending = null;
            hooks.notify?.(`${agent} continues.`);
          }
          // A take the server never answered with control (the page ended, someone else took it) is no longer pending.
          if (view.pending === "take" && after !== "live" && after !== "paused") next.pending = null;
        }
        patch(next);
        return;
      }
    }
  };

  const connect = () => {
    conn = connectLive(
      sessionId,
      {
        onStatus(status) {
          const p: Partial<WorkLiveView> = { conn: status };
          if (status === "error" || status === "closed") {
            frames.latest = null;
            p.hasFrame = false;
          }
          patch(p);
        },
        onServer,
        onControlLost() {
          hooks.notify?.(CONTROL_LOST);
        },
        onFrame(jpeg) {
          // Defense in depth (T-07.13-16-03): a frame that arrives while the view shows a placeholder is dropped unseen.
          if (!workShowsFrames(workUiStateOf(view))) return;
          frames.latest = jpeg;
          if (!view.hasFrame) patch({ hasFrame: true });
          for (const l of frames.listeners) l(jpeg);
        },
      },
      { target: { kind: "work_browser", id: sessionId }, ...options },
    );
  };

  const disconnect = () => {
    conn?.close();
    conn = null;
    frames.latest = null;
  };

  return {
    getView: () => view,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    frames,
    start() {
      if (!conn) connect();
    },
    stop: disconnect,
    retry() {
      disconnect();
      leaseSeen = null;
      view = freshView(sessionId, agent, view.attempt + 1);
      emit();
      connect();
    },
    take() {
      if (view.pending === "take" || controlling()) return;
      patch({ wantControl: true, refused: null });
    },
    keep() {
      if (controlling()) send({ type: "keep" });
    },
    release(save) {
      if (!controlling() || view.pending === "release") return;
      if (send({ type: "release", save })) patch({ pending: "release" });
    },
    input(frame) {
      if (controlling()) send(frame);
    },
  };
}

/** What the panel's controls call: take, keep, hand back (with or without saving) and the frame's input. */
export type WorkLiveActions = Pick<WorkLive, "take" | "keep" | "release" | "input">;

/**
 * The hook the Browser panel mounts: one socket while it is mounted (`agent` = the runtime's label, e.g. "Claude
 * Code"). The panel is keyed by the session, so another session is another mount and another socket. Returns the view,
 * the frame bus for the frame element, Try again and the takeover actions.
 */
export function useWorkLive(
  sessionId: string,
  agent: string,
  options?: LiveSocketOptions,
  hooks?: WorkLiveHooks,
): { view: WorkLiveView; frames: FrameBus; retry: () => void; actions: WorkLiveActions } {
  const [live] = useState(() => createWorkLive(sessionId, agent, options, hooks));
  useEffect(() => {
    live.start();
    return () => live.stop();
  }, [live]);
  const view = useSyncExternalStore(live.subscribe, live.getView, live.getView);
  return { view, frames: live.frames, retry: live.retry, actions: live };
}
