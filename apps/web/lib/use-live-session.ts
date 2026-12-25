"use client";

import {
  EventTypes,
  type RevokeCause,
  type RevokedFrame,
  SessionEvent,
  WorkApproval,
  WorkPrompt,
  WorkSession,
  WorkSessionAccessChanged,
  type WorkSessionChanges,
  type WorkSessionDetail,
  WorkSessionEventPayload,
  type WorkSessionEventRecord,
  type WorkSessionList,
  WorkSessionTerminal,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { hostAvailable } from "@/components/work-zone/meta";
import { markSeen } from "@/components/work-zone/sidebar/use-seen-sessions";
import {
  appendTerminal,
  createTerminalBatch,
  type LiveTerminal,
  sameCommand,
} from "@/components/work-zone/terminal-output";
import {
  answerKey,
  assistantDelta,
  assistantRecord,
  endsTurn,
  type LiveAnswers,
  repairAnswers,
  replayAnswers,
  type TranscriptRead,
} from "./live-answers";
import { useRealtimeStatus, useTopic } from "./realtime";
import { refreshAfterReplay } from "./replay-refresh";
import { onWorkConnectorFrame } from "./work-connector-queries";
import {
  mergeSessionSnapshot,
  resetDiffViews,
  resetSessionRights,
  useWorkSession,
  useWorkSessionScope,
  type WorkSessionScope,
  withoutSessionRights,
  workSessionConnectionLost,
  workSessionScope,
  wzKeys,
} from "./workzone-queries";

export interface LiveSession extends LiveAnswers {
  session: WorkSession;
  prompts: WorkPrompt[];
  promptActions?: WorkSessionDetail["promptActions"];
  /** The next detail read must contain this entire queue change. */
  queueReadThrough?: number;
  queueRevisionThrough?: number;
  /** Most recent committed viewer snapshot, independent of the live event cursor. */
  detailThrough?: number;
  approvals: WorkApproval[];
  lastApprovalSeq?: number;
  events: WorkSessionEventRecord[];
  rightsPending?: true;
  canReadTerminal?: boolean;
  terminal?: LiveTerminal;
  openTerminal?: () => () => void;
  changes: WorkSessionChanges | null;
  /** The initial cut belongs to this subscription. Subsequent reads do not start a new one. */
  subscribedAfter?: number;
  lastSeq: number;
}

type Action =
  | { kind: "reset"; detail: TranscriptRead }
  | { kind: "frame"; frame: TopicFrame }
  | { kind: "disconnect" }
  | { kind: "clear-private" }
  | { kind: "close-terminal" }
  | { kind: "terminal-batch"; frames: readonly WorkSessionTerminal[] }
  | { kind: "clear" };

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

// Even a historical prompt is only a text/status invalidation. File pointers are read from current detail.
const SharedPrompt = WorkPrompt.omit({ attachments: true, hostFileRefs: true, results: true });
function withoutFiles(prompts: WorkPrompt[]) {
  return prompts.map(({ attemptId: _attempt, hostFileRefs: _refs, results: _results, ...p }) => ({
    ...p,
    attachments: [],
  }));
}

/** Only the viewer's fresh queue read may authorize a reference. A stale
 * response may withdraw that permission, but cannot repopulate the queue. */
function currentFileReferences(prompts: WorkPrompt[], detail?: TranscriptRead) {
  const generation =
    detail?.fileAccess?.sessionFiles &&
    detail.fileAccess.promptFileRefs &&
    detail.viewerCan?.includes("work_session.prompt") &&
    hostAvailable(detail.session)
      ? detail.fileAccess.checkoutGeneration
      : undefined;
  if (!prompts.some((p) => p.hostFileRefs && p.hostFileRefs.checkoutGeneration !== generation))
    return prompts;
  return prompts.map((prompt) => {
    if (!prompt.hostFileRefs || prompt.hostFileRefs.checkoutGeneration === generation) return prompt;
    const { hostFileRefs: _refs, ...row } = prompt;
    return row;
  });
}

function invalidateQueue(state: LiveSession, seq: number, revision = 0): LiveSession {
  return {
    ...state,
    prompts: withoutFiles(state.prompts),
    promptActions: undefined,
    queueReadThrough: seq,
    queueRevisionThrough: Math.max(
      state.queueRevisionThrough ?? 0,
      state.session.queueRevision ?? 0,
      revision,
    ),
  };
}

/** A fresh queue or permission read may carry an older session projection.
 * Keep its private fields, but don't let it undo a newer committed park or return. */
function currentLifecycle(previous: WorkSession | undefined, incoming: WorkSession): WorkSession {
  if (!previous || previous.id !== incoming.id) return incoming;
  if (Date.parse(incoming.updatedAt) < Date.parse(previous.updatedAt)) {
    return {
      ...incoming,
      status: previous.status,
      deviceOnline: previous.deviceOnline,
      runningSince: previous.runningSince,
      offlineSince: previous.offlineSince,
      completedAt: previous.completedAt,
      updatedAt: previous.updatedAt,
    };
  }
  if (
    previous.status === "host_offline" &&
    previous.offlineSince &&
    incoming.status === "host_offline" &&
    !incoming.offlineSince
  )
    return { ...incoming, offlineSince: previous.offlineSince };
  return incoming;
}

/** Keep one live command, never a historical output log. Validate the originating
 * lifecycle, per-stream offset and the shared byte budget before accepting any text. */
function terminalFrames(state: LiveSession, frames: readonly WorkSessionTerminal[]): LiveSession {
  if (
    !state.canReadTerminal ||
    state.rightsPending ||
    state.refreshFrom !== undefined ||
    !hostAvailable(state.session)
  )
    return state;
  const latest = state.events.findLast(
    ({ event }) =>
      event.type === "command.started" ||
      event.type === "command.completed" ||
      event.type === "prompt.started" ||
      endsTurn(event),
  )?.event;
  if (latest?.type !== "command.started") return state;
  let terminal = state.terminal;
  for (const frame of frames) {
    if (
      frame.sessionId === state.session.id &&
      frame.origin === state.session.runtime &&
      sameCommand(frame, latest)
    )
      terminal = appendTerminal(terminal, frame);
  }
  return terminal === state.terminal ? state : { ...state, terminal };
}

// A normal queue refresh can overlap the end of a command. Preserve only an
// already received tail with the same lifecycle. Replay can never create it.
function reconcileTerminal(previous: LiveTerminal | undefined, events: WorkSessionEventRecord[]) {
  if (!previous) return;
  const latest = events.findLast(
    ({ event }) =>
      event.type === "command.started" ||
      event.type === "command.completed" ||
      event.type === "prompt.started" ||
      (!previous.complete && endsTurn(event)),
  )?.event;
  if (
    (latest?.type !== "command.started" && latest?.type !== "command.completed") ||
    !sameCommand(previous, latest)
  )
    return;
  if (latest.type === "command.completed" && !previous.complete) return { ...previous, complete: true };
  return previous;
}

/** A private refresh hides checkpoints and approvals. Its replacement must
 * cover the withheld events as well as the last complete queue revision. */
export function sessionReadBehind(state: LiveSession, detail: TranscriptRead) {
  if (detail.rightsPending || state.session.id !== detail.session.id) return false;
  return (
    detail.lastSeq < (state.detailThrough ?? 0) ||
    detail.lastSeq < (state.queueReadThrough ?? 0) ||
    detail.lastSeq < (state.lastApprovalSeq ?? 0) ||
    (!!state.rightsPending && detail.lastSeq < state.lastSeq) ||
    (detail.session.queueRevision ?? 0) < (state.queueRevisionThrough ?? state.session.queueRevision ?? 0)
  );
}

/** Replace only the stale read. An intervening successful GET or a change of
 * login can satisfy or retire this request before the replay burst settles. */
export function retrySessionRead(qc: QueryClient, scope: WorkSessionScope, detail: TranscriptRead) {
  const key = wzKeys.session(scope.id);
  let active = true;
  const stale = () => active && scope.current() && qc.getQueryData(key) === detail;
  if (stale()) refreshAfterReplay(qc, { queryKey: key, exact: true }, stale);
  return () => {
    active = false;
  };
}

export function reduceLiveSession(state: LiveSession | null, action: Action): LiveSession | null {
  if (action.kind === "clear") return null;
  if (action.kind === "close-terminal") return state?.terminal ? { ...state, terminal: undefined } : state;
  if (action.kind === "disconnect" || action.kind === "clear-private")
    return (
      state && {
        ...state,
        rightsPending: true,
        session: withoutSessionRights(state.session),
        approvals: [],
        prompts: withoutFiles(state.prompts),
        promptActions: undefined,
        lastApprovalSeq: undefined,
        changes: null,
        streaming: {},
        confirmed: undefined,
        streamedBytes: undefined,
        sealed: undefined,
        canReadTerminal: false,
        terminal: undefined,
        events: state.events.filter(({ event }) => event.type !== "assistant.checkpoint"),
      }
    );
  if (action.kind === "reset") {
    const d = action.detail;
    const sameSession = state?.session.id === d.session.id;
    if (d.rightsPending) return sameSession ? reduceLiveSession(state, { kind: "clear-private" }) : null;
    const canReadTerminal = d.viewerCan?.includes("work_session.terminal_view") === true;
    // Revoking a private grant must win even if the queue read is stale.
    if (sameSession && state?.canReadTerminal && !canReadTerminal)
      state = { ...state, canReadTerminal: false, terminal: undefined };
    if (sameSession && state) {
      const prompts = currentFileReferences(state.prompts, d);
      if (prompts !== state.prompts) state = { ...state, prompts };
    }
    // A silent usage refresh may have read its snapshot before a later
    // message. Older sessions have no queue revision to detect this race.
    if (sameSession && state && !state.session.queueRevision && d.lastSeq < state.lastSeq) return state;
    let tail: LiveSession | undefined;
    if (state && sessionReadBehind(state, d)) return state;
    if (state?.session.id === d.session.id && state.session.queueRevision) {
      if (d.lastSeq < state.lastSeq) {
        // Keep the newer live tail (including provisional bytes) and replace
        // the rows and their viewer-specific decisions as one projection.
        if (!state.queueReadThrough && d.session.queueRevision === state.session.queueRevision) {
          return {
            ...state,
            detailThrough: d.lastSeq,
            prompts: currentFileReferences(d.prompts, hostAvailable(state.session) ? d : undefined),
            promptActions: d.promptActions,
            approvals: d.approvals,
            lastApprovalSeq: undefined,
          };
        }
        tail = state;
      }
    }
    const events = tail ? [...d.events, ...tail.events.filter((e) => e.seq > d.lastSeq)] : d.events;
    const session = currentLifecycle(state?.session, d.session);
    return {
      session,
      prompts: currentFileReferences(d.prompts, hostAvailable(session) ? d : undefined),
      promptActions: d.promptActions,
      approvals: d.approvals,
      detailThrough: d.lastSeq,
      events,
      ...replayAnswers(d, events, sameSession ? state?.sealed : undefined),
      canReadTerminal,
      terminal:
        sameSession && canReadTerminal && hostAvailable(session)
          ? reconcileTerminal(state?.terminal, events)
          : undefined,
      changes: null,
      subscribedAfter:
        sameSession && state?.subscribedAfter !== undefined ? state.subscribedAfter : d.lastSeq,
      lastSeq: tail?.lastSeq ?? d.lastSeq,
    };
  }
  if (!state) return state;
  if (action.kind === "terminal-batch") return terminalFrames(state, action.frames);
  const f = action.frame;
  if (f.topic !== `ws:${state.session.id}` || state.refreshFrom !== undefined) return state;
  if (f.op === "eph") {
    if (state.rightsPending) return state;
    if (f.type === "work_session.terminal") {
      const frame = WorkSessionTerminal.safeParse(f.data).data;
      return frame ? terminalFrames(state, [frame]) : state;
    }
    if (f.type !== "assistant.delta" || !f.data || typeof f.data !== "object") return state;
    const delta = SessionEvent.safeParse({ ...f.data, type: "assistant.delta" }).data;
    if (delta?.type !== "assistant.delta") return state;
    const answers = assistantDelta(state, delta, state.lastSeq);
    return answers === state ? state : { ...state, ...answers };
  }
  if (f.seq <= state.lastSeq) return state;
  const next = { ...state, lastSeq: f.seq };
  if (
    (state.session.queueRevision ||
      f.type === EventTypes.workSessionUpdated ||
      f.type === EventTypes.workSessionEvent) &&
    f.seq > state.lastSeq + 1
  )
    return invalidateQueue({ ...state, ...repairAnswers(state, state.lastSeq), terminal: undefined }, f.seq);
  switch (f.type) {
    case EventTypes.workSessionEvent: {
      const p = WorkSessionEventPayload.safeParse(f.data);
      if (!p.success) return next;
      const event = p.data.event;
      if (event.type === "assistant.delta" || event.type === "command.output") return next;
      if (state.rightsPending && event.type === "assistant.checkpoint") return next;
      if (event.type === "assistant.message" && state.sealed?.has(answerKey(event))) return next;
      const row = { seq: f.seq, at: p.data.at, event };
      const answers = assistantRecord(next, row, state.lastSeq);
      if (answers.refreshFrom !== undefined)
        return { ...state, ...answers, lastSeq: state.lastSeq, terminal: undefined };
      Object.assign(next, answers);
      next.events = [...state.events, row];
      if (
        event.type === "command.started" ||
        event.type === "prompt.started" ||
        (endsTurn(event) && !state.terminal?.complete)
      )
        next.terminal = undefined;
      if (event.type === "command.completed") next.terminal = reconcileTerminal(state.terminal, [row]);
      if (state.session.queueRevision && refreshWorkspaceStatus(f.type, f.data))
        return invalidateQueue(next, f.seq);
      return next;
    }
    case EventTypes.workSessionUpdated: {
      const parsed = WorkSession.safeParse(f.data);
      if (!parsed.success || parsed.data.id !== state.session.id) return invalidateQueue(next, f.seq);
      const incoming = currentLifecycle(state.session, parsed.data);
      const revision = state.session.queueRevision;
      if (revision && (!incoming.queueRevision || incoming.queueRevision < revision))
        return invalidateQueue(next, f.seq);
      // A session snapshot does not identify every changed row in the batch.
      if (revision && (state.queueReadThrough || incoming.queueRevision !== revision))
        return invalidateQueue(next, f.seq, incoming.queueRevision);
      const merged = mergeSessionSnapshot(state.session, incoming);
      if (!hostAvailable(merged)) {
        next.terminal = undefined;
        next.prompts = currentFileReferences(next.prompts);
      }
      return { ...next, session: state.rightsPending ? withoutSessionRights(merged) : merged };
    }
    case EventTypes.promptUpdated: {
      const p = SharedPrompt.safeParse(f.data);
      if (!p.success || p.data.workSessionId !== state.session.id) return invalidateQueue(next, f.seq);
      // A shared frame lacks per-viewer actions, private targets and sibling rows.
      // Never merge half of a versioned operation into the displayed waiting set.
      if (state.session.queueRevision || p.data.queueRevision)
        return invalidateQueue(next, f.seq, p.data.queueRevision);
      const { attemptId: _attempt, ...row } = p.data;
      return { ...next, prompts: upsert(state.prompts, { ...row, attachments: [] }) };
    }
    case EventTypes.workSessionVisibilityChanged:
      return invalidateQueue(reduceLiveSession(next, { kind: "clear-private" })!, f.seq);
    case EventTypes.approvalUpdated: {
      if (state.rightsPending) return next;
      const p = WorkApproval.safeParse(f.data);
      return p.success
        ? { ...next, approvals: upsert(state.approvals, p.data), lastApprovalSeq: f.seq }
        : next;
    }
    case EventTypes.workSessionChanges:
      // Old and new shared events are invalidations. Only the current viewer's GET may supply names.
      return { ...next, changes: null };
    default:
      return next;
  }
}

/**
 * When a stream frame ends a turn the open view just watched (07.10-04, R10): a prompt that completed or failed, or the
 * session turning idle. Returns the server's time of that end, so the seen map is never behind the API's
 * `lastTurnEndedAt` when the browser's clock is; null for any other frame.
 */
/** What a session frame must carry to end a turn (the rest of the snapshot is the reducer's business). */
const TurnState = WorkSession.pick({ status: true, updatedAt: true });

export function turnEndedAt(frame: TopicFrame): number | null {
  if (frame.op === "eph") return null;
  if (frame.type === EventTypes.promptUpdated) {
    const p = SharedPrompt.safeParse(frame.data);
    if (!p.success || (p.data.status !== "completed" && p.data.status !== "failed")) return null;
    return p.data.completedAt ? Date.parse(p.data.completedAt) : 0;
  }
  if (frame.type === EventTypes.workSessionUpdated) {
    const p = TurnState.safeParse(frame.data);
    return p.success && p.data.status === "idle" ? Date.parse(p.data.updatedAt) : null;
  }
  return null;
}

/**
 * 07.13.1.1 (WR-01): a durable frame saying the session's audience changed (an Assign to me, a visibility change). The
 * detail's per-viewer fields (`viewerCan`, `viewerState`, `assign`) are decided for the old shape, so the view
 * refetches them; the `ws:` snapshot never carries them (ADR-0031).
 */
export function refreshesDetail(frame: TopicFrame): boolean {
  return (
    frame.op !== "eph" &&
    (frame.type === EventTypes.workSessionVisibilityChanged ||
      frame.type === EventTypes.approvalUpdated ||
      frame.type === EventTypes.workSessionChanges)
  );
}

/** A fresh detail can replace the checkout without changing session identity.
 * Drop the view's local choices synchronously, before React paints the replacement. */
export function watchSessionFileProof(
  qc: QueryClient,
  scope: WorkSessionScope,
  checkoutGeneration: string,
  canMention: boolean,
  discard: () => void,
) {
  const key = wzKeys.session(scope.id);
  const read = () => qc.getQueryData<TranscriptRead>(key);
  const { deviceId, projectId } = read()?.session ?? {};
  function current() {
    const row = read();
    const access = row?.fileAccess;
    return (
      scope.current() &&
      !!scope.viewer &&
      row?.session.id === scope.id &&
      !row.rightsPending &&
      row.session.deviceId === deviceId &&
      row.session.projectId === projectId &&
      hostAvailable(row.session) &&
      access?.sessionFiles === true &&
      access.checkoutGeneration === checkoutGeneration &&
      (access.promptFileRefs && row.viewerCan?.includes("work_session.prompt") === true) === canMention
    );
  }
  if (!current()) {
    discard();
    return;
  }
  return qc.getQueryCache().subscribe(({ query }) => {
    if (key.every((part, index) => query.queryKey[index] === part) && !current()) discard();
  });
}

/** A settlement can arrive while the previous detail is in flight. Cancel
 * the earlier read and coalesce replayed invalidations for this login. */
export function refreshSessionUsage(qc: QueryClient, scope: WorkSessionScope, frame: TopicFrame) {
  if (
    frame.op !== "ev" ||
    frame.type !== EventTypes.workSessionUsageChanged ||
    frame.topic !== `ws:${scope.id}` ||
    !scope.viewer ||
    !scope.current() ||
    WorkSessionAccessChanged.safeParse(frame.data).data?.sessionId !== scope.id
  )
    return;
  refreshAfterReplay(qc, { queryKey: wzKeys.session(scope.id), exact: true }, scope.current);
}

/** Only a viewer's own pending receipts justify polling. No receipt travels on the session stream. */
export function usagePending(usage: WorkSessionDetail["sessionUsage"]) {
  return usage?.completeness === "pending" || usage?.yourCost?.coverage.includes("pending") === true;
}

/** A late receipt can be the last event of a turn. Poll a finite number of
 * times on the same detail query. Refocus remains a user-initiated retry
 * after that budget runs out. Never cancel another in-flight detail read.
 */
export function watchUsageSettlement(qc: QueryClient, scope: WorkSessionScope, focus: EventTarget) {
  const key = wzKeys.session(scope.id);
  const delays = [1000, 2000, 4000, 8000, 16000];
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function authorized() {
    const current = qc.getQueryData<TranscriptRead>(key);
    return (
      !stopped &&
      scope.viewer &&
      scope.current() &&
      current?.session.id === scope.id &&
      !current.rightsPending &&
      usagePending(current.sessionUsage)
    );
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    focus.removeEventListener("focus", refresh);
    scope.signal.removeEventListener("abort", stop);
  }
  function refresh() {
    if (!authorized()) return stop();
    void qc.invalidateQueries({ queryKey: key, exact: true }, { cancelRefetch: false });
  }
  function schedule() {
    const delay = delays[attempt++];
    if (stopped || delay === undefined) return;
    timer = setTimeout(() => {
      refresh();
      schedule();
    }, delay);
  }
  if (authorized()) {
    scope.signal.addEventListener("abort", stop, { once: true });
    focus.addEventListener("focus", refresh);
    schedule();
  }
  return stop;
}

/** The latest turn end a freshly loaded view knows (the viewer's own last turn, every finished prompt); 0 if none. */
export function lastTurnEndOf(detail: { session: WorkSession; prompts: readonly WorkPrompt[] }): number {
  const times = [detail.session.attention?.lastTurnEndedAt, ...detail.prompts.map((p) => p.completedAt)]
    .filter((t): t is string => typeof t === "string")
    .map((t) => Date.parse(t))
    .filter(Number.isFinite);
  return Math.max(0, ...times);
}

/** The settlement budget belongs to the most recent completed turn. A first
 * turn can run longer than all the retry intervals combined. */
export function pendingSettlementTurn(detail: TranscriptRead | undefined) {
  if (!detail || detail.rightsPending || !usagePending(detail.sessionUsage)) return null;
  const ended = lastTurnEndOf(detail);
  if (ended === 0 && (detail.session.status === "running" || detail.session.status === "waiting_approval"))
    return null;
  return ended;
}

/**
 * REST snapshot + `ws:<id>` stream (durable events with seq replay, ephemeral deltas) → live session state. The
 * subscription opts into presence: whoever has the session open is shown as watching it.
 *
 * RT-01: when the server drops the stream because the viewer lost access (role, rule or device change), `revoked`
 * turns true for this id: the cached detail is removed and not refetched, and the stream stays closed. It resets
 * when the id changes. `lostTitle` keeps the title the viewer was already looking at; `lostCause` is the frame's
 * reason code (07.9, D-13), null when the server gave none.
 */
export function useLiveSession(id: string) {
  const qc = useQueryClient();
  const scope = useWorkSessionScope(id);
  const [lost, setLost] = useState<{ id: string; title: string | null; cause: RevokeCause | null } | null>(
    null,
  );
  const revoked = lost?.id === id;
  const query = useWorkSession(id, { enabled: !revoked });
  const [state, dispatch] = useReducer(reduceLiveSession, null);
  const resync = useRef<{ id: string; login: number; resume: (lastSeq: number) => void } | null>(null);
  const disconnected = workSessionConnectionLost(useRealtimeStatus());
  const settlementTurn = useMemo(() => pendingSettlementTurn(query.data), [query.data]);
  useEffect(() => {
    if (settlementTurn !== null && !revoked && !disconnected && !query.isError && !state?.rightsPending)
      return watchUsageSettlement(qc, scope, window);
  }, [settlementTurn, revoked, disconnected, query.isError, state?.rightsPending, qc, scope]);
  const terminalReader = useMemo(
    () =>
      createTerminalBatch({
        id,
        signal: scope.signal,
        terminalAccessCurrent: () => {
          const read = qc.getQueryData<TranscriptRead>(wzKeys.session(id));
          return (
            scope.current() &&
            read?.session.id === id &&
            !read.rightsPending &&
            read.viewerCan?.includes("work_session.terminal_view") === true &&
            hostAvailable(read.session)
          );
        },
        watch: (check) =>
          qc.getQueryCache().subscribe(({ query }) => {
            const [area, kind, key] = query.queryKey;
            if (area === "wz" && kind === "session" && key === id) check();
          }),
        schedule: (callback) => requestAnimationFrame(callback),
        cancel: (handle) => cancelAnimationFrame(handle),
        publish: (frames) => dispatch({ kind: "terminal-batch", frames }),
        clear: () => dispatch({ kind: "close-terminal" }),
      }),
    [id, qc, scope],
  );

  useEffect(() => {
    if (disconnected) dispatch({ kind: "disconnect" });
  }, [disconnected]);
  const refreshFrom = state?.session.id === id ? state.refreshFrom : undefined;
  const behind = !!state && !!query.data && sessionReadBehind(state, query.data);
  const stale = behind || refreshFrom !== undefined ? query.data : undefined;
  useEffect(() => {
    if (!stale || stale.rightsPending || query.isFetching || query.isError || disconnected || revoked) return;
    return retrySessionRead(qc, scope, stale);
  }, [stale, query.isFetching, query.isError, disconnected, revoked, scope, qc]);

  useEffect(() => {
    if (!scope.current() || query.data !== qc.getQueryData(wzKeys.session(id))) return;
    if (!query.data || revoked) {
      resync.current = null;
      dispatch({ kind: "clear" });
      return;
    }
    dispatch({ kind: "reset", detail: query.data });
    if (query.data.rightsPending || query.isError || behind) return;
    // Resetting rights retires the original scope. Only the current login's complete replacement
    // may resume, and dispatch must precede any replay frames from that cut.
    const pending = resync.current;
    if (pending?.id === id && pending.login === scope.login && query.data.session.id === id) {
      resync.current = null;
      pending.resume(query.data.lastSeq);
    }
    // The viewer opened the session: its finished turns are seen in this browser ("Your turn" leaves, 07.10-04).
    markSeen(query.data.session.id, Math.max(Date.now(), lastTurnEndOf(query.data)));
  }, [query.data, revoked, query.isError, behind, qc, id, scope]);

  const onFrame = useCallback(
    (frame: TopicFrame) => {
      if (frame.topic !== `ws:${id}` || !scope.current()) return;
      if (frame.op === "eph" && frame.type === "work_session.terminal")
        return terminalReader.push(frame.data);
      if (frame.op === "ev") {
        if (frame.type === EventTypes.workSessionVisibilityChanged) terminalReader.retire();
        else terminalReader.flush();
      }
      dispatch({ kind: "frame", frame });
      if (frame.type === EventTypes.workSessionUsageChanged) refreshSessionUsage(qc, scope, frame);
      onWorkConnectorFrame(qc, id, frame);
      // A turn ended while the view is open: the viewer saw it (local only, never sent; 07.10-04, R10).
      const ended = turnEndedAt(frame);
      if (ended !== null) markSeen(id, Math.max(Date.now(), ended));
      // Settings and what the caller may pick follow the session (D-07): refresh the controls with it.
      if (frame.op !== "eph" && frame.type === EventTypes.workSessionUpdated) {
        void qc.invalidateQueries({ queryKey: wzKeys.controls(id) });
      }
      // WR-01: who owns the session (or who reads it) changed: re-decide what this viewer may do from the API.
      if (frame.op !== "eph" && refreshWorkspaceStatus(frame.type, frame.data)) {
        void qc.invalidateQueries({ queryKey: wzKeys.session(id), exact: true });
      }
      if (frame.op !== "eph" && frame.type === EventTypes.workSessionChanges) {
        resetDiffViews(qc, id, "refresh");
      }
      if (refreshesDetail(frame)) {
        void qc.invalidateQueries({ queryKey: wzKeys.session(id), exact: true });
        void qc.invalidateQueries({ queryKey: wzKeys.controls(id) });
      }
    },
    [qc, id, scope, terminalReader],
  );
  const ready = state !== null && state.session.id === id;
  const title = ready ? state.session.title : null;
  useEffect(() => {
    if (!ready || revoked) return;
    // The private removal can precede the stream revocation. An unopened
    // session has no committed title and stays on the ordinary 404 path.
    const removed = () => {
      if (scope.signal.reason !== "removed") return;
      dispatch({ kind: "clear" });
      setLost({ id, title, cause: "visibility" });
    };
    scope.signal.addEventListener("abort", removed, { once: true });
    return () => scope.signal.removeEventListener("abort", removed);
  }, [scope, ready, revoked, id, title]);
  const onRevoked = useCallback(
    (frame: RevokedFrame) => {
      if (frame.topic !== `ws:${id}` || !scope.current()) return;
      dispatch({ kind: "clear" });
      resetSessionRights(qc, id, "removed");
      setLost({ id, title, cause: frame.cause ?? null });
      qc.removeQueries({ queryKey: wzKeys.session(id) });
      // Drop the row at once: a refetch may now be refused (403) and would otherwise keep the stale list.
      qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) =>
        old ? { ...old, sessions: old.sessions.filter((s) => s.id !== id) } : old,
      );
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
    [qc, id, title, scope],
  );
  // This is the view that shows the session, so the viewer counts as watching it (presence opt-in, RT-04).
  useTopic(
    ready && !revoked ? `ws:${id}` : null,
    onFrame,
    state?.subscribedAfter,
    (topic, resume) => {
      if (topic !== `ws:${id}` || revoked) return;
      const current = workSessionScope(qc, id);
      if (!current.viewer || current.login !== scope.login) return;
      resync.current = { id, login: current.login, resume };
      dispatch({ kind: "clear-private" });
      resetSessionRights(qc, id, "refresh", "reconnected");
    },
    {
      presence: true,
      onRevoked,
    },
  );

  return {
    state:
      ready && !revoked && query.data
        ? (disconnected || query.isError || query.data.rightsPending) && !state.rightsPending
          ? reduceLiveSession(state, { kind: "clear-private" })
          : state.canReadTerminal
            ? { ...state, openTerminal: terminalReader.open }
            : state
        : null,
    query,
    revoked,
    lostTitle: revoked ? (lost?.title ?? null) : null,
    /** Why the live view was taken away (D-13: `visibility`, `role`, `device`, `module`); null when not said. */
    lostCause: revoked ? (lost?.cause ?? null) : null,
  };
}

/** Authority changes at prompt and controller boundaries. An ambiguous tool
 * outcome is also a reason to refetch, never to resubmit the operation. */
export function refreshWorkspaceStatus(type: string, data: unknown): boolean {
  if (type === EventTypes.promptUpdated || type === EventTypes.workSessionUpdated) return true;
  if (type !== EventTypes.workSessionEvent || !data || typeof data !== "object" || !("event" in data))
    return false;
  const event = data.event;
  return (
    !!event &&
    typeof event === "object" &&
    "type" in event &&
    (event.type === "session.settings" ||
      event.type === "prompt.started" ||
      event.type === "prompt.completed" ||
      (event.type === "tool.completed" && "summary" in event && event.summary === "unknown"))
  );
}
