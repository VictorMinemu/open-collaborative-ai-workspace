import { EventTypes, type WorkPrompt, type WorkSession, type WorkSessionDetail } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { buildItems } from "@/components/work-zone/event-stream";
import { queueWithRights } from "@/components/work-zone/session-view";
import { api } from "./api";
import { queryKeys } from "./queries";
import {
  type LiveSession,
  lastTurnEndOf,
  pendingSettlementTurn,
  reduceLiveSession,
  refreshesDetail,
  refreshSessionUsage,
  refreshWorkspaceStatus,
  retrySessionRead,
  sessionReadBehind,
  turnEndedAt,
  watchUsageSettlement,
} from "./use-live-session";
import { resetSessionRights, workSessionOptions, workSessionScope, wzKeys } from "./workzone-queries";

/**
 * The seen-map writer of the session view's data hook (07.10-04, UI-SPEC § 3, R10, PD-09): which stream frames end a
 * turn the open view just watched, and the latest turn end a freshly opened view knows. Both return the server's time,
 * so a client clock behind the API never leaves "Your turn" behind once the viewer has seen the turn.
 */

const SID = "01a11635-d6e7-7c87-9f17-0000000000c1";
const UID = "01a11635-d6e7-7c87-9f17-0000000000a1";

function prompt(over: Partial<WorkPrompt> = {}): WorkPrompt {
  return {
    id: "01a11635-d6e7-7c87-9f17-0000000000e1",
    workSessionId: SID,
    authorUserId: UID,
    authorName: "Ana",
    originDeviceId: null,
    body: "Do it",
    status: "running",
    position: 1,
    createdAt: "2026-10-27T11:00:00.000Z",
    dispatchedAt: "2026-10-27T11:00:01.000Z",
    completedAt: null,
    attachments: [],
    proposedBy: null,
    ...over,
  } as WorkPrompt;
}

function session(over: Partial<WorkSession> = {}): WorkSession {
  return {
    id: SID,
    conversationId: SID,
    projectId: "01a11635-d6e7-7c87-9f17-0000000000b1",
    projectName: "web-app",
    deviceId: "01a11635-d6e7-7c87-9f17-0000000000d1",
    deviceName: "Mac",
    deviceOnline: true,
    runtime: "claude-code",
    model: null,
    permissionMode: "default",
    worktree: false,
    branch: "main",
    status: "running",
    title: "A session",
    titleSource: "user",
    createdBy: UID,
    createdByName: "Ana",
    queuedCount: 0,
    pendingApprovals: 0,
    lastError: null,
    settings: {} as WorkSession["settings"],
    fullAccess: false,
    runningSince: null,
    diffStat: null,
    createdAt: "2026-10-27T10:00:00.000Z",
    updatedAt: "2026-10-27T11:05:00.000Z",
    teamProject: null,
    ...over,
  };
}

const ev = (type: string, data: unknown) => ({ op: "ev" as const, topic: `ws:${SID}`, seq: 7, type, data });

describe("committed assistant text", () => {
  const at = prompt().createdAt;
  const key = { attemptId: UID, messageId: "answer" };
  const first = { ...key, text: "A🪷", start: 0, end: 5 };
  const second = { ...key, text: "é", start: 5, end: 7 };
  const both = { ...key, text: "A🪷é", start: 0, end: 7 };
  const detail: WorkSessionDetail = {
    session: session({ queueRevision: 1 }),
    prompts: [prompt({ attemptId: UID })],
    approvals: [],
    events: [],
    lastSeq: 6,
  };
  const fresh = () => reduceLiveSession(null, { kind: "reset", detail })!;
  const durable = (seq: number, event: unknown) => ({
    kind: "frame" as const,
    frame: { ...ev(EventTypes.workSessionEvent, { at, event }), seq },
  });
  const delta = (data: unknown) => ({
    kind: "frame" as const,
    frame: { op: "eph" as const, topic: `ws:${SID}`, type: "assistant.delta", data },
  });
  const checkpoint = (seq: number, range = first) => durable(seq, { type: "assistant.checkpoint", ...range });
  const final = { type: "assistant.message", ...key, text: "Revised" };
  const prefix = (seq: number, range = first, highWater = range.end) => ({
    ...range,
    firstSeq: seq,
    lastSeq: seq,
    highWater,
    at,
    incomplete: true as const,
    interrupted: false,
  });
  const texts = (s: LiveSession) => buildItems(s).flatMap((i) => (i.kind === "assistant" ? [i.text] : []));
  const apply = (s: LiveSession, ...actions: Parameters<typeof reduceLiveSession>[1][]) =>
    actions.reduce((current, action) => reduceLiveSession(current, action)!, s);

  it("delta, checkpoint, replay and final converge in either order", () => {
    for (const actions of [
      [delta(first), delta({ ...both, start: 1, text: "🪷é" }), checkpoint(7), checkpoint(8, second)],
      [checkpoint(7), delta(first), checkpoint(8, second), delta(both)],
      [delta(both), checkpoint(7), delta(second), checkpoint(8, second)],
    ]) {
      const partial = apply(fresh(), ...actions, checkpoint(8, second));
      expect(texts(partial)).toEqual([both.text]);
      expect(partial.lastSeq).toBe(8);
      expect(partial.refreshFrom).toBeUndefined();
      const done = apply(partial, durable(9, final), delta(second), durable(10, final), delta(first));
      expect(texts(done)).toEqual([final.text]);
      expect(done.lastSeq).toBe(10);
      expect(done.streaming).toEqual({});
      expect(done.confirmed?.size ?? 0).toBe(0);
      const next = apply(done, delta({ ...first, attemptId: SID }));
      expect(texts(next)).toEqual([final.text, first.text]);
      expect(texts(apply(next, durable(11, { ...final, text: "Next", attemptId: SID })))).toEqual([
        final.text,
        "Next",
      ]);
    }
  });

  it("drops an ambiguous tail and asks for a committed read without guessing the cursor", () => {
    const saved = apply(fresh(), checkpoint(7), delta(second));
    for (const broken of [
      delta({ ...second, start: 9, end: 11 }),
      delta({ ...first, start: 1, end: 6 }),
      delta({ ...second, text: "ø" }),
      checkpoint(8, { ...first, text: "B🪷" }),
      checkpoint(8, { ...second, start: 7, end: 9 }),
      durable(10, final),
    ]) {
      const conflict = apply(saved, broken);
      expect(conflict.refreshFrom).toBe(7);
      expect(conflict.lastSeq).toBe(7);
      expect(texts(conflict)).toEqual([first.text]);
      expect(apply(conflict, broken)).toBe(conflict);
      if (conflict.queueReadThrough === 10)
        expect(apply(conflict, { kind: "reset", detail: { ...detail, lastSeq: 9 } })).toBe(conflict);
      const refreshed = apply(conflict, {
        kind: "reset",
        detail: { ...detail, lastSeq: 10, assistantPrefixes: { items: [prefix(8, both)], nextCursor: null } },
      });
      expect(texts(refreshed)).toEqual([both.text]);
      expect(refreshed.refreshFrom).toBeUndefined();
    }
  });

  it("keeps one initial subscription cursor across detail reads and switches it with the session", () => {
    const previous = fresh();
    const refreshed = apply(previous, checkpoint(7), { kind: "reset", detail: { ...detail, lastSeq: 8 } });
    expect(refreshed.lastSeq).toBe(8);
    expect(refreshed.subscribedAfter).toBe(6);
    const other = apply(refreshed, {
      kind: "reset",
      detail: { ...detail, session: session({ id: UID }), lastSeq: 22 },
    });
    expect(other.subscribedAfter).toBe(22);
  });

  it("keeps a final sealed after it leaves the detail window", () => {
    const done = apply(fresh(), durable(7, final));
    const later = apply(done, { kind: "reset", detail: { ...detail, lastSeq: 1600 } });
    expect(apply(later, delta(first), delta(second))).toBe(later);
    expect(texts(later)).toEqual([]);
  });

  it("delivers a new read to clear a conflict even when the server returns the same detail", async () => {
    const qc = new QueryClient();
    const read = async () => {
      await qc.fetchQuery(workSessionOptions(qc, SID));
      return qc.getQueryData<WorkSessionDetail>(wzKeys.session(SID))!;
    };
    const get = vi
      .spyOn(api, "get")
      .mockResolvedValueOnce({ ...detail })
      .mockResolvedValueOnce({ ...detail });
    try {
      const snapshot = await read();
      const conflict = apply(fresh(), { kind: "reset", detail: snapshot }, delta(second));
      expect(conflict.refreshFrom).toBe(6);
      const replacement = await read();
      // The hook runs its reset effect when the detail reference changes.
      expect(replacement).not.toBe(snapshot);
      const current = apply(conflict, { kind: "reset", detail: replacement }, delta(first));
      expect(current.refreshFrom).toBeUndefined();
      expect(texts(current)).toEqual([first.text]);
    } finally {
      get.mockRestore();
      qc.clear();
    }
  });

  it("advances the sequence without replaying checkpoints while rights are pending", () => {
    const withheld = apply(fresh(), { kind: "clear-private" }, checkpoint(7), delta(second));
    expect(withheld.lastSeq).toBe(7);
    expect(withheld.events).toEqual([]);
    expect(texts(withheld)).toEqual([]);
    const stale = apply(withheld, { kind: "reset", detail });
    expect(stale.rightsPending).toBe(true);
    expect(sessionReadBehind(stale, detail)).toBe(true);
    const restored = apply(withheld, {
      kind: "reset",
      detail: { ...detail, lastSeq: 7, assistantPrefixes: { items: [prefix(7)], nextCursor: null } },
    });
    expect(texts(apply(restored, delta(second)))).toEqual([both.text]);
    expect(sessionReadBehind(restored, { ...detail, lastSeq: 7 })).toBe(false);
  });

  it("replaces a stale read that missed a withheld checkpoint, unless a fresher read wins", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, { organization: { id: "org" }, user: { id: UID }, sessionId: "login" });
    const scope = workSessionScope(qc, SID);
    const key = wzKeys.session(SID);
    const withheld = apply(fresh(), { kind: "clear-private" }, checkpoint(7));
    qc.setQueryData(key, detail);
    const next = { ...detail, lastSeq: 7, assistantPrefixes: { items: [prefix(7)], nextCursor: null } };
    const read = vi.fn().mockResolvedValue(next);
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
    const off = observer.subscribe(() => {});
    try {
      expect(sessionReadBehind(withheld, detail)).toBe(true);
      retrySessionRead(qc, scope, detail);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledOnce();
      const current = apply(withheld, { kind: "reset", detail: qc.getQueryData<WorkSessionDetail>(key)! });
      expect(current.rightsPending).toBeFalsy();
      expect(texts(current)).toEqual([first.text]);
      const snapshot = qc.getQueryData<WorkSessionDetail>(key)!;
      retrySessionRead(qc, scope, snapshot);
      qc.setQueryData(key, { ...next, lastSeq: 8 });
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledOnce();
      expect(qc.getQueryData(key)).toMatchObject({ lastSeq: 8 });
    } finally {
      off();
      qc.clear();
      vi.useRealTimers();
    }
  });

  it("withholds old control decisions across reconnect and restores them only from the next detail", () => {
    const prior = {
      ...detail,
      session: session({
        queueRevision: 1,
        viewerCan: ["work_session.diff_view"],
        attention: { approval: true, lastTurnEndedAt: null },
        pendingApprovals: 1,
        canArchive: true,
      }),
    };
    const before = apply(fresh(), { kind: "reset", detail: prior }, delta(first));
    const down = apply(before, { kind: "disconnect" });
    expect(down.lastSeq).toBe(before.lastSeq);
    expect(down.session.viewerCan).toEqual([]);
    expect(down.session.branch).toBeNull();
    expect(down.session.pendingApprovals).toBe(0);
    expect(down.session.canArchive).not.toBe(true);
    expect(texts(apply(down, delta(second)))).toEqual([]);
    const restored = apply(down, { kind: "reset", detail: prior });
    expect(restored.session.viewerCan).toEqual(["work_session.diff_view"]);
    expect(restored.session.canArchive).toBe(true);
  });

  it("clears private data when a permissions invalidation trails the live cursor", () => {
    const qc = new QueryClient();
    const cached: WorkSessionDetail = { ...detail, viewerCan: ["work_session.terminal_view"] };
    qc.setQueryData(wzKeys.session(SID), cached);
    const query = new QueryObserver(qc, { ...workSessionOptions(qc, SID), staleTime: Infinity });
    const off = query.subscribe(() => {});
    try {
      const live = apply(fresh(), { kind: "reset", detail: cached }, checkpoint(7), delta(second));
      resetSessionRights(qc, SID, "refresh");
      const pending = apply(live, { kind: "reset", detail: query.getCurrentResult().data! });
      expect(pending.lastSeq).toBe(7);
      expect(pending.canReadTerminal).toBe(false);
      expect(texts(apply(pending, delta(first)))).toEqual([]);
      expect(pending.confirmed).toBeUndefined();
      const current = apply(pending, {
        kind: "reset",
        detail: { ...detail, lastSeq: 7, assistantPrefixes: { items: [prefix(7)], nextCursor: null } },
      });
      expect(texts(apply(current, delta(second)))).toEqual([both.text]);
    } finally {
      off();
      qc.clear();
    }
  });

  it("keeps the committed prefix on interruption and drops transient data on invalidation or replacement", () => {
    const saved = apply(fresh(), checkpoint(7), delta(second));
    const stopped = apply(
      saved,
      durable(8, {
        type: "prompt.completed",
        promptId: prompt().id,
        interrupted: true,
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
      delta(second),
    );
    expect(texts(stopped)).toEqual([first.text]);
    expect(stopped.streaming).toEqual({});
    expect(buildItems(stopped)[0]).toMatchObject({ kind: "assistant", interrupted: true, seq: 7 });
    const interrupted = { ...prefix(7), interrupted: true };
    const reopened = apply(fresh(), {
      kind: "reset",
      detail: {
        ...detail,
        lastSeq: 1600,
        assistantPrefixes: { items: [interrupted], nextCursor: null },
      },
    });
    expect(texts(reopened)).toEqual([first.text]);
    expect(reopened.streaming).toEqual({});
    const other = apply(saved, { kind: "reset", detail: { ...detail, session: session({ id: UID }) } });
    expect(apply(other, delta(first), checkpoint(7))).toBe(other);
    expect(texts(other)).toEqual([]);
    const cleared = apply(saved, { kind: "clear-private" });
    expect(texts(cleared)).toEqual([]);
    expect(cleared.events.some((e) => e.event.type === "assistant.checkpoint")).toBe(false);
    expect(reduceLiveSession(saved, { kind: "clear" })).toBeNull();
  });

  it("fills a truncated replay from pages at one cutoff, counting the event window overlap once", async () => {
    const page = {
      ...detail,
      lastSeq: 1800,
      events: [{ seq: 1800, at, event: { ...second, type: "assistant.checkpoint" as const } }],
      assistantPrefixes: { items: [prefix(1800, second)], nextCursor: "older" },
    };
    const previous = { ...page, assistantPrefixes: { items: [prefix(7, first, 7)], nextCursor: null } };
    const qc = new QueryClient();
    const read = () => qc.fetchQuery({ ...workSessionOptions(qc, SID), retry: false });
    const get = vi.spyOn(api, "get");
    try {
      get.mockResolvedValueOnce(page).mockResolvedValueOnce(previous);
      const complete = await read();
      expect(get).toHaveBeenCalledTimes(2);
      expect(get.mock.calls[1]?.[0]).toBe(`/api/v1/work-sessions/${SID}?checkpointCursor=older`);
      const reopened = apply(fresh(), { kind: "reset", detail: complete });
      expect(texts(reopened)).toEqual([both.text]);
      expect(reopened.lastSeq).toBe(1800);
      expect(reopened.refreshFrom).toBeUndefined();
      for (const wrong of [
        page,
        { ...previous, lastSeq: 1801 },
        { ...previous, session: session({ id: UID }) },
      ]) {
        get.mockResolvedValueOnce(page).mockResolvedValueOnce(wrong);
        await expect(read()).rejects.toThrow();
      }
      expect(get).toHaveBeenCalledTimes(8);
    } finally {
      get.mockRestore();
      qc.clear();
    }
  });

  it("keeps only authorized live command bytes, separate from replay, and forgets them on disconnect", () => {
    const command = { commandId: SID, attemptId: UID, origin: "claude-code" };
    const begin = durable(7, { type: "command.started", ...command, summary: "Run" });
    const chunk = { ...command, sessionId: SID, stream: "stdout", text: "OK", offset: 0, truncated: false };
    const output = (over = {}) => ({
      kind: "frame" as const,
      frame: {
        op: "eph" as const,
        topic: `ws:${SID}`,
        type: "work_session.terminal",
        data: { ...chunk, ...over },
      },
    });
    const denied = apply(fresh(), begin);
    expect(apply(denied, output())).toBe(denied);
    const granted = apply(
      fresh(),
      { kind: "reset", detail: { ...detail, viewerCan: ["work_session.terminal_view"] } },
      begin,
    );
    const live = apply(
      granted,
      output(),
      output(),
      output({ offset: 4 }),
      output({ sessionId: UID }),
      output({ attemptId: SID }),
    );
    expect(live.terminal?.stdout).toBe("OK");
    expect(live.lastSeq).toBe(7);
    expect(JSON.stringify(live.events)).not.toContain("OK");
    expect(apply(live, { kind: "disconnect" }).terminal).toBeUndefined();
    expect(apply(live, { kind: "clear-private" }).terminal).toBeUndefined();
    expect(apply(live, { kind: "reset", detail: { ...detail, lastSeq: 7 } }).terminal).toBeUndefined();
  });
});

it("a reader keeps prompt text but loses files on downgrade, including an old frame", () => {
  const stored = prompt({
    attachments: [{ id: UID, filename: "draft.txt" } as WorkPrompt["attachments"][number]],
  });
  const state: LiveSession = {
    session: session(),
    prompts: [stored],
    approvals: [],
    events: [],
    streaming: {},
    changes: null,
    lastSeq: 2,
  };
  const frame = ev(EventTypes.promptUpdated, { ...stored, status: "completed", attachmentCount: 1 });
  expect(refreshWorkspaceStatus(frame.type, frame.data)).toBe(true);
  const replayed = reduceLiveSession(state, { kind: "frame", frame });
  expect(replayed?.lastSeq).toBe(frame.seq);
  expect(replayed?.prompts[0]).toMatchObject({ body: "Do it", status: "completed", attachments: [] });
  expect(replayed?.prompts[0]).not.toHaveProperty("attachmentCount");
  const invalidated = reduceLiveSession(state, { kind: "clear-private" });
  expect(invalidated?.prompts[0]).toMatchObject({ body: "Do it", attachments: [] });
  expect(stored.attachments).toHaveLength(1);
});

it("never restores an old change payload from the shared stream, including after regrant", () => {
  const message = prompt();
  const old = {
    files: [],
    branch: "old-branch",
    headSha: null,
    at: "2026-10-27T11:04:00.000Z",
    truncated: false,
  };
  const state: LiveSession = {
    session: session({
      viewerCan: ["work_session.diff_view"],
      branch: old.branch,
      diffStat: { files: 1, additions: 2, deletions: 0 },
    }),
    prompts: [message],
    approvals: [],
    events: [],
    streaming: {},
    changes: old,
    lastSeq: 6,
  };
  const cleared = reduceLiveSession(state, { kind: "clear-private" });
  expect(cleared?.session).toMatchObject({ branch: null, diffStat: null });
  expect(cleared?.prompts[0]?.body).toBe(message.body);
  for (const current of [state, cleared]) {
    const frame = ev(EventTypes.workSessionChanges, old);
    const next = reduceLiveSession(current, { kind: "frame", frame });
    expect(next?.lastSeq).toBe(frame.seq);
    expect(next?.changes).toBeNull();
    expect(refreshesDetail(frame)).toBe(true);
    expect(refreshesDetail(ev(EventTypes.workSessionChanges, { invalidated: true }))).toBe(true);
  }
});

describe("turnEndedAt", () => {
  it("a prompt that completes or fails ends a turn, at its completion time", () => {
    const at = "2026-10-27T11:04:00.000Z";
    expect(turnEndedAt(ev(EventTypes.promptUpdated, prompt({ status: "completed", completedAt: at })))).toBe(
      Date.parse(at),
    );
    expect(turnEndedAt(ev(EventTypes.promptUpdated, prompt({ status: "failed", completedAt: at })))).toBe(
      Date.parse(at),
    );
  });

  it("the session turning idle ends a turn, at its update time", () => {
    expect(turnEndedAt(ev(EventTypes.workSessionUpdated, session({ status: "idle" })))).toBe(
      Date.parse("2026-10-27T11:05:00.000Z"),
    );
  });

  it("anything else does not: a running or queued prompt, a busy session, an ephemeral or unparsable frame", () => {
    expect(turnEndedAt(ev(EventTypes.promptUpdated, prompt({ status: "running" })))).toBeNull();
    expect(turnEndedAt(ev(EventTypes.promptUpdated, prompt({ status: "queued" })))).toBeNull();
    expect(turnEndedAt(ev(EventTypes.workSessionUpdated, session({ status: "running" })))).toBeNull();
    expect(turnEndedAt(ev(EventTypes.workSessionEvent, {}))).toBeNull();
    expect(turnEndedAt(ev(EventTypes.promptUpdated, { nope: true }))).toBeNull();
    expect(turnEndedAt({ op: "eph", topic: `ws:${SID}`, type: "assistant.delta", data: {} })).toBeNull();
  });
});

describe("lastTurnEndOf", () => {
  it("is the latest of the viewer's last turn end and the prompts' completion times", () => {
    const s = session({ attention: { approval: false, lastTurnEndedAt: "2026-10-27T11:02:00.000Z" } });
    const prompts = [
      prompt({ status: "completed", completedAt: "2026-10-27T11:03:00.000Z" }),
      prompt({ status: "running", completedAt: null }),
    ];
    expect(lastTurnEndOf({ session: s, prompts })).toBe(Date.parse("2026-10-27T11:03:00.000Z"));
    expect(lastTurnEndOf({ session: s, prompts: [] })).toBe(Date.parse("2026-10-27T11:02:00.000Z"));
    expect(lastTurnEndOf({ session: session(), prompts: [] })).toBe(0);
  });
});

it("reloads a neutral approval marker with a fresh participant read", () => {
  expect(refreshesDetail(ev(EventTypes.approvalUpdated, { id: UID, status: "pending" }))).toBe(true);
});

it("applies the viewer's approval read even if a later message overtakes it", () => {
  const waiting = prompt({ id: SID, version: 2, status: "queued", dispatchedAt: null });
  const decisions = (edit: boolean) => ({
    [waiting.id]: { edit, cancel: true, reorder: true, priority: true, runNext: true, steer: false },
  });
  const approval = {
    id: UID,
    workSessionId: SID,
    canDecide: false,
    request: { tool: "a tool", summary: "Waiting for an authorized participant.", paths: [] },
    status: "pending" as const,
    decidedBy: null,
    decidedByName: null,
    decision: null,
    comment: null,
    createdAt: prompt().createdAt,
    decidedAt: null,
  };
  const view = {
    session: session({ queueRevision: 7, status: "waiting_approval" }),
    approvals: [],
    prompts: [prompt(), waiting],
    promptActions: decisions(true),
    events: [],
    lastSeq: 6,
  };
  const start = reduceLiveSession(null, { kind: "reset", detail: view });
  const pending = reduceLiveSession(start, {
    kind: "frame",
    frame: ev(EventTypes.approvalUpdated, approval),
  })!;
  expect(pending.approvals).toEqual([approval]);
  const authorized = {
    ...approval,
    canDecide: true,
    request: { tool: "Edit", summary: "Add a guide", paths: ["notes/guide.md"] },
  };
  const read = { ...view, approvals: [authorized], lastSeq: 7, promptActions: decisions(true) };
  const later = reduceLiveSession(pending, {
    kind: "frame",
    frame: {
      ...ev(EventTypes.workSessionEvent, {
        at: approval.createdAt,
        event: { type: "assistant.message", messageId: SID, text: "Checking" },
      }),
      seq: 8,
    },
  })!;
  const resolved = reduceLiveSession(later, { kind: "reset", detail: read })!;
  expect(resolved.approvals).toEqual([authorized]);
  expect(resolved.lastSeq).toBe(8);
  expect(resolved.events).toHaveLength(1);
  expect(resolved.events).toEqual(later.events);
  for (const edit of [true, false]) {
    const fresh = { ...read, prompts: structuredClone(read.prompts), promptActions: decisions(edit) };
    const updated = reduceLiveSession(later, { kind: "reset", detail: fresh })!;
    const visible = queueWithRights(updated, fresh, true);
    expect(visible.promptActions?.[waiting.id]?.edit).toBe(edit);
    expect(visible.prompts).toBe(fresh.prompts);
    expect(visible.events).toEqual(later.events);
    expect(visible.approvals).toEqual([authorized]);
    expect(sessionReadBehind(updated, fresh)).toBe(false);
  }

  // The reader may keep the conversation during reauthorization, including the
  // later ordinary message, but an old approval must not surface in that interval.
  const revoked = reduceLiveSession(resolved, { kind: "clear-private" })!;
  expect(revoked.events).toEqual(resolved.events);
  expect(revoked.approvals).toEqual([]);
  const replayed = reduceLiveSession(revoked, {
    kind: "frame",
    frame: { ...ev(EventTypes.approvalUpdated, authorized), seq: 9 },
  })!;
  expect(replayed.lastSeq).toBe(9);
  expect(replayed.approvals).toEqual([]);
  expect(replayed.lastApprovalSeq).toBeUndefined();
  const permitted = reduceLiveSession(replayed, {
    kind: "reset",
    detail: { ...read, lastSeq: 9, events: resolved.events },
  })!;
  expect(permitted.approvals).toEqual([authorized]);

  // A newer audience or decision always wins over the delayed participant read.
  for (const frame of [
    ev(EventTypes.workSessionVisibilityChanged, { workSessionId: SID }),
    ev(EventTypes.approvalUpdated, { ...approval, status: "denied", decision: "deny" }),
    ev(EventTypes.promptUpdated, { ...prompt(), queueRevision: 8 }),
  ]) {
    const changed = reduceLiveSession(later, { kind: "frame", frame: { ...frame, seq: 9 } })!;
    expect(reduceLiveSession(changed, { kind: "reset", detail: read })).toBe(changed);
  }
  const cleared = reduceLiveSession(later, { kind: "clear-private" });
  expect(reduceLiveSession(cleared, { kind: "reset", detail: read })).toBe(cleared);
  const neutral = reduceLiveSession(resolved, {
    kind: "reset",
    detail: { ...read, lastSeq: 8, approvals: [approval] },
  })!;
  expect(reduceLiveSession(neutral, { kind: "reset", detail: read })).toBe(neutral);
});

describe("refreshesDetail (07.13.1.1 WR-01)", () => {
  it("an audience change (a take-over or a visibility change) refreshes the per-viewer detail", () => {
    expect(refreshesDetail(ev(EventTypes.workSessionVisibilityChanged, { workSessionId: SID }))).toBe(true);
  });

  it("a session update, a timeline event or an ephemeral frame does not", () => {
    expect(refreshesDetail(ev(EventTypes.workSessionUpdated, session()))).toBe(false);
    expect(
      refreshesDetail(
        ev(EventTypes.workSessionEvent, {
          at: "2026-10-27T11:05:00.000Z",
          event: { type: "session.owner_changed", fromUserId: UID, toUserId: SID },
        }),
      ),
    ).toBe(false);
    expect(
      refreshesDetail({
        op: "eph",
        topic: `ws:${SID}`,
        type: EventTypes.workSessionVisibilityChanged,
        data: { workSessionId: SID },
      } as never),
    ).toBe(false);
  });
});

it("a complete prompt read can catch up while the same turn publishes a later message", () => {
  const running = prompt({ version: 4, attemptId: UID });
  const read = {
    session: session({ queueRevision: 7, steerable: true }),
    prompts: [running],
    events: [],
    approvals: [],
    lastSeq: 6,
    promptActions: {},
  };
  const before = reduceLiveSession(null, {
    kind: "reset",
    detail: { ...read, session: session({ queueRevision: 6, status: "idle" }), prompts: [], lastSeq: 5 },
  })!;
  const pending = reduceLiveSession(before, {
    kind: "frame",
    frame: { ...ev(EventTypes.promptUpdated, { ...running, queueRevision: 7 }), seq: 6 },
  })!;
  const later = reduceLiveSession(pending, {
    kind: "frame",
    frame: ev(EventTypes.workSessionEvent, {
      at: running.createdAt,
      event: { type: "assistant.message", messageId: UID, text: "Reading the file" },
    }),
  })!;
  expect(later.events).toHaveLength(1);
  const updated = reduceLiveSession(later, { kind: "reset", detail: read })!;
  expect(updated.prompts[0]?.attemptId).toBe(UID);
  expect(updated.session.queueRevision).toBe(7);
  expect(updated.session.status).toBe("running");
  expect(updated.queueReadThrough).toBeUndefined();
  expect(updated.lastSeq).toBe(7);
  expect(updated.events).toEqual(later.events);
  const prefix = { ...later.events[0]!, seq: 5 };
  const recovered = reduceLiveSession(later, { kind: "reset", detail: { ...read, events: [prefix] } })!;
  expect(recovered.events).toEqual([prefix, ...later.events]);
  for (const frame of [
    ev(EventTypes.promptUpdated, { ...running, version: 5, queueRevision: 8 }),
    ev(EventTypes.workSessionVisibilityChanged, { workSessionId: SID }),
    ev(EventTypes.workSessionEvent, {
      at: running.createdAt,
      event: { type: "prompt.started", promptId: running.id },
    }),
    ev(EventTypes.workSessionUpdated, session({ queueRevision: 7, status: "idle" })),
    { ...ev(EventTypes.workSessionEvent, {}), seq: 8 },
  ]) {
    const newer = reduceLiveSession(pending, { kind: "frame", frame })!;
    expect(reduceLiveSession(newer, { kind: "reset", detail: read })).toBe(newer);
  }
});

it("a delayed row cannot reverse a newer queue revision", () => {
  const first = prompt({ status: "queued", version: 3, body: "Edited", runNext: true });
  const other = prompt({ id: UID, position: 2, status: "queued", version: 2, priority: "high" });
  const rights = { edit: true, cancel: false, reorder: true, priority: true, runNext: true, steer: false };
  const detail = {
    session: session({ queueRevision: 9 }),
    prompts: [first, other],
    events: [],
    approvals: [],
    lastSeq: 5,
    promptActions: { [first.id]: rights },
  };
  const read = () => reduceLiveSession(null, { kind: "reset", detail })!;
  const row = (p: WorkPrompt, seq = 6) => ({
    kind: "frame" as const,
    frame: { ...ev(EventTypes.promptUpdated, p), seq },
  });
  const delayed = reduceLiveSession(read(), row({ ...first, version: 2, queueRevision: 8, body: "Old" }))!;
  expect(delayed.prompts[0]?.body).toBe("Edited");
  const partial = reduceLiveSession(
    delayed,
    row({ ...other, priority: "low", runNext: true, version: 3, queueRevision: 10 }, 7),
  )!;
  expect(partial.prompts.filter((p) => p.runNext)).toEqual([first]);
  expect(partial.promptActions).toBeUndefined();
  const gap = reduceLiveSession(
    read(),
    row({ ...first, status: "cancelled", version: 4, queueRevision: 11 }, 9),
  )!;
  expect(gap.promptActions).toBeUndefined();
  const stale = reduceLiveSession(gap, { kind: "reset", detail })!;
  expect(stale.promptActions).toBeUndefined();
  const fresh = {
    ...detail,
    lastSeq: 11,
    session: session({ queueRevision: 11 }),
    prompts: [{ ...other, runNext: true, version: 4 }],
    promptActions: { [other.id]: rights },
  };
  for (const tab of [partial, stale]) {
    const reset = reduceLiveSession(tab, { kind: "reset", detail: fresh })!;
    expect(reset.prompts).toEqual(fresh.prompts);
    expect(reset.promptActions).toEqual(fresh.promptActions);
    expect(reduceLiveSession(reset, row(first, 7))).toBe(reset);
    expect(reduceLiveSession(reset, { kind: "reset", detail })?.prompts).toEqual(fresh.prompts);
    expect(reduceLiveSession(reset, { kind: "clear" })).toBeNull();
  }
});

describe("Session lifecycle", () => {
  const offlineSince = "2026-10-27T11:03:00.000Z";
  const parked = session({
    status: "host_offline",
    offlineSince,
    deviceOnline: true,
    queueRevision: 9,
    queuedCount: 1,
    settings: { requested: {}, effective: null, pending: false },
  });
  const queued = prompt({ status: "queued", dispatchedAt: null, version: 2 });
  const detail = {
    session: parked,
    prompts: [queued],
    events: [],
    approvals: [],
    lastSeq: 6,
    promptActions: {
      [queued.id]: { edit: true, cancel: true, reorder: true, priority: true, runNext: true, steer: false },
    },
  };
  const refresh = () => reduceLiveSession(null, { kind: "reset", detail })!;
  const stateFrame = (change: Partial<WorkSession>, seq = 7) => ({
    kind: "frame" as const,
    frame: { ...ev(EventTypes.workSessionUpdated, { ...parked, ...change }), seq },
  });

  it("Host offline since survives refresh and a stale online frame", () => {
    const offline = refresh();
    const stale = {
      ...parked,
      status: "idle" as const,
      updatedAt: "2026-10-27T11:02:00.000Z",
      offlineSince: null,
    };
    const after = reduceLiveSession(offline, stateFrame(stale))!;
    expect(after.lastSeq).toBe(7);
    expect(after.session).toMatchObject({ status: "host_offline", offlineSince });
    expect(after.prompts).toEqual([queued]);
    expect(after.promptActions).toEqual(detail.promptActions);
    const snapshot = reduceLiveSession(after, {
      kind: "reset",
      detail: { ...detail, session: stale, lastSeq: 7 },
    })!;
    expect(snapshot.session).toMatchObject({ status: "host_offline", offlineSince });
    const awake = reduceLiveSession(
      snapshot,
      stateFrame({ status: "idle", offlineSince: null, updatedAt: "2026-10-27T11:06:00.000Z" }, 8),
    )!;
    expect(awake.session).toMatchObject({ status: "idle", offlineSince: null });
    expect(awake.prompts).toEqual([queued]);
    expect(awake.promptActions).toEqual(detail.promptActions);
    expect(reduceLiveSession(awake, stateFrame({}, 9))?.session.status).toBe("idle");
  });

  it("does not discard a known time on a legacy repeated park or infer a return from a truncated stream", () => {
    const before = refresh();
    const repeat = reduceLiveSession(
      before,
      stateFrame({ offlineSince: undefined, updatedAt: "2026-10-27T11:05:05.000Z" }),
    )!;
    expect(repeat.session.offlineSince).toBe(offlineSince);
    for (const revision of [9, undefined]) {
      const legacy = { ...repeat, session: { ...repeat.session, queueRevision: revision } };
      const gap = reduceLiveSession(
        legacy,
        stateFrame(
          {
            queueRevision: revision,
            status: "idle",
            offlineSince: null,
            updatedAt: "2026-10-27T11:05:30.000Z",
          },
          10,
        ),
      )!;
      expect(gap.session).toMatchObject({ status: "host_offline", offlineSince });
      expect(gap.queueReadThrough).toBe(10);
      expect(gap.promptActions).toBeUndefined();
      expect(gap.prompts).toEqual([queued]);
    }
  });
});

describe("authorized session usage refresh", () => {
  const pending: WorkSessionDetail = {
    session: session(),
    approvals: [],
    prompts: [prompt()],
    events: [],
    lastSeq: 6,
    sessionUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      completeness: "pending",
      yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["pending"] },
    },
  };
  const final: WorkSessionDetail = {
    ...pending,
    sessionUsage: {
      ...pending.sessionUsage!,
      inputTokens: 71,
      outputTokens: 20,
      completeness: "aggregate",
      yourCost: { costMicrosUsd: 0, estimatedMicrosUsd: null, coverage: ["measured"] },
    },
  };
  function cache() {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    qc.setQueryData(queryKeys.me, { organization: { id: "org" }, user: { id: UID }, sessionId: "login" });
    const scope = workSessionScope(qc, SID);
    qc.setQueryData(wzKeys.session(SID), pending);
    const focus = new EventTarget();
    const read = vi.spyOn(qc, "invalidateQueries");
    return { qc, focus, read, scope };
  }
  it("starts the fallback budget at completion and keeps it stable across ordinary rereads", () => {
    expect(pendingSettlementTurn(pending)).toBeNull();
    expect(
      pendingSettlementTurn({ ...pending, session: session({ status: "waiting_approval" }) }),
    ).toBeNull();
    const completedAt = "2026-10-27T11:55:00.000Z";
    const completed = {
      ...pending,
      session: session({ status: "idle" }),
      prompts: [prompt({ status: "completed", completedAt })],
    };
    expect(pendingSettlementTurn(completed)).toBe(Date.parse(completedAt));
    expect(pendingSettlementTurn({ ...completed, lastSeq: 50 })).toBe(Date.parse(completedAt));
    expect(pendingSettlementTurn({ ...completed, rightsPending: true })).toBeNull();
    expect(pendingSettlementTurn({ ...completed, sessionUsage: final.sessionUsage })).toBeNull();
  });
  it("refreshes a non-payer after a durable settlement overtakes an earlier detail read", async () => {
    vi.useFakeTimers();
    const { qc, scope } = cache();
    const before = { ...final, sessionUsage: { ...final.sessionUsage!, yourCost: null } };
    const after = { ...before, lastSeq: 7, sessionUsage: { ...before.sessionUsage, inputTokens: 162 } };
    const key = wzKeys.session(SID);
    qc.setQueryData(key, before);
    const old = Promise.withResolvers<WorkSessionDetail>();
    const get = vi.spyOn(api, "get").mockReturnValueOnce(old.promise).mockResolvedValueOnce(after);
    const observer = new QueryObserver(qc, workSessionOptions(qc, SID));
    const off = observer.subscribe(() => {});
    const frame = ev(EventTypes.workSessionUsageChanged, { sessionId: SID });
    try {
      const inFlight = observer.refetch();
      expect(get).toHaveBeenCalledOnce();
      refreshSessionUsage(qc, scope, frame);
      refreshSessionUsage(qc, scope, frame);
      old.resolve(before);
      await inFlight;
      await vi.advanceTimersByTimeAsync(500);
      expect(get).toHaveBeenCalledTimes(2);
      expect(qc.getQueryData(key)).toEqual(after);
      expect(
        reduceLiveSession(reduceLiveSession(null, { kind: "reset", detail: before }), {
          kind: "frame",
          frame,
        })?.lastSeq,
      ).toBe(7);
      refreshSessionUsage(qc, scope, { ...frame, data: { sessionId: UID } });
      refreshSessionUsage(qc, scope, { ...frame, topic: `ws:${UID}` });
      refreshSessionUsage(qc, scope, { ...frame, data: { sessionId: SID, cost: 0 } });
      await vi.advanceTimersByTimeAsync(500);
      expect(get).toHaveBeenCalledTimes(2);
      refreshSessionUsage(qc, scope, frame);
      resetSessionRights(qc, SID, "refresh", "offline");
      await vi.advanceTimersByTimeAsync(500);
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      old.resolve(before);
      off();
      get.mockRestore();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it("uses the existing detail read for settings, never a fabricated receipt or a transcript delta", () => {
    const event = (type: string) => refreshWorkspaceStatus(EventTypes.workSessionEvent, { event: { type } });
    expect(event("session.settings")).toBe(true);
    expect(event("prompt.completed")).toBe(true);
    expect(event("usage.receipt")).toBe(false);
    expect(event("assistant.delta")).toBe(false);
  });
  it("bounds automatic reads and still allows a refocus after the last timer", () => {
    vi.useFakeTimers();
    const { qc, focus, read, scope } = cache();
    let stop: (() => void) | undefined;
    try {
      stop = watchUsageSettlement(qc, scope, focus);
      vi.advanceTimersByTime(90000);
      expect(read).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
      focus.dispatchEvent(new Event("focus"));
      expect(read).toHaveBeenCalledTimes(6);
      expect(read).toHaveBeenLastCalledWith(
        { queryKey: wzKeys.session(SID), exact: true },
        { cancelRefetch: false },
      );
      qc.setQueryData(wzKeys.session(SID), final);
      focus.dispatchEvent(new Event("focus"));
      expect(read).toHaveBeenCalledTimes(6);
    } finally {
      stop?.();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it.each(["settled", "unmounted", "offline", "removed", "logout", "switch"] as const)(
    "retires timers and focus callbacks when %s",
    (reason) => {
      vi.useFakeTimers();
      const { qc, focus, read, scope } = cache();
      let stop: (() => void) | undefined;
      try {
        stop = watchUsageSettlement(qc, scope, focus);
        vi.advanceTimersByTime(1000);
        expect(read).toHaveBeenCalledTimes(1);
        if (reason === "settled") qc.setQueryData(wzKeys.session(SID), final);
        if (reason === "unmounted") stop();
        if (reason === "offline") resetSessionRights(qc, SID, "refresh", "offline");
        if (reason === "removed") resetSessionRights(qc, SID, "removed");
        if (reason === "logout") qc.removeQueries({ queryKey: queryKeys.me });
        if (reason === "switch")
          qc.setQueryData(queryKeys.me, {
            organization: { id: "org" },
            user: { id: SID },
            sessionId: "other",
          });
        read.mockClear();
        focus.dispatchEvent(new Event("focus"));
        vi.advanceTimersByTime(90000);
        expect(read).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        stop?.();
        qc.clear();
        vi.useRealTimers();
      }
    },
  );
  it("clears a private cost immediately and refuses a delayed detail without unmounting the editor", async () => {
    const { qc } = cache();
    const key = wzKeys.session(SID);
    qc.setQueryData(key, final);
    const old = Promise.withResolvers<WorkSessionDetail>();
    const call = vi.spyOn(api, "get").mockImplementationOnce(() => old.promise);
    const observer = new QueryObserver(qc, workSessionOptions(qc, SID));
    const unwatch = observer.subscribe(() => {});
    try {
      const read = observer.refetch();
      expect(call).toHaveBeenCalledOnce();
      resetSessionRights(qc, SID, "refresh", "offline");
      expect(qc.getQueryData(key)).toMatchObject({ session: { id: SID }, rightsPending: true });
      expect(qc.getQueryData(key)).not.toHaveProperty("sessionUsage");
      old.resolve(final);
      await read;
      expect(qc.getQueryData(key)).not.toHaveProperty("sessionUsage");
    } finally {
      old.resolve(final);
      call.mockRestore();
      unwatch();
      qc.clear();
    }
  });
  it("preserves a live tail when a delayed usage read has an older cut even before a queue revision exists", () => {
    const start = reduceLiveSession(null, { kind: "reset", detail: pending });
    const latest = reduceLiveSession(start, {
      kind: "frame",
      frame: ev(EventTypes.workSessionEvent, {
        at: prompt().createdAt,
        event: { type: "assistant.message", messageId: UID, text: "Current reply" },
      }),
    })!;
    expect(latest.lastSeq).toBe(7);
    expect(latest.events).toHaveLength(1);
    expect(reduceLiveSession(latest, { kind: "reset", detail: final })).toBe(latest);
  });
});
