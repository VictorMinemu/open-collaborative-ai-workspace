import {
  type AssignPreview,
  type AssignWorkSessionResult,
  type DeviceList,
  EventTypes,
  type WorkSession,
  type WorkSessionDetail,
  type WorkSessionDiff,
  type WorkSessionList,
} from "@ocw/contracts";
import { MutationObserver, QueryClient, QueryObserver, skipToken } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import { handOverFirstPrompt, takeFirstPromptDraft } from "./first-prompt-draft";
import { queryKeys } from "./queries";
import { changeWorkSessionFollow } from "./use-work-live";
import { onWorkProjectFrame, wpKeys } from "./work-project-queries";
import {
  activeTurn,
  applySessionFrame,
  approvalOptions,
  archiveSessionOptions,
  assignPreviewOptions,
  assignSessionOptions,
  currentCheckoutViewer,
  decideCheckout,
  deviceListKey,
  diffOptions,
  fetchWorkHistory,
  fetchWorkTranscript,
  interruptOptions,
  mergeSessionSnapshot,
  onWorkRightsFrame,
  onWorkZoneOrgFrame,
  prepareDeviceSession,
  preparePrompt,
  queuePromptOptions,
  renameSessionOptions,
  resetCheckoutViews,
  resetDeviceViews,
  resetDiffViews,
  resetSessionRights,
  sessionListStale,
  setDeviceProjectCreateMutation,
  settingsPreferencesRetry,
  settleSessionOptions,
  syncWorkSessionConnection,
  workSessionOptions,
  workSessionScope,
  workSessionsOptions,
  wzKeys,
} from "./workzone-queries";

type ApiModule = typeof import("./api");
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<ApiModule>()),
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
}));

/**
 * Phase 07.9-07 (D-08, P-08): the session list follows the member's own `user:` topic. The API delivers a session's
 * DTO only to the people who may see it (`work_session.updated`) and tells the people an audience change removed
 * (`work_session.removed { id }`); the browser applies what it was sent and never decides access itself.
 */

const session = (id: string, updatedAt: string, extra: Partial<WorkSession> = {}): WorkSession => ({
  id,
  conversationId: "0b9f6a52-8c1e-4d3a-9b2f-5c6d7e8f9a01",
  projectId: "0b9f6a52-8c1e-4d3a-9b2f-5c6d7e8f9a02",
  projectName: "ocw",
  deviceId: "0b9f6a52-8c1e-4d3a-9b2f-5c6d7e8f9a03",
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  runtime: "claude-code",
  model: null,
  permissionMode: "default",
  worktree: false,
  branch: null,
  status: "idle",
  title: `Session ${id.slice(0, 4)}`,
  titleSource: "user",
  createdBy: "0b9f6a52-8c1e-4d3a-9b2f-5c6d7e8f9a04",
  createdByName: "Ana",
  queuedCount: 0,
  pendingApprovals: 0,
  lastError: null,
  settings: { requested: {}, effective: null, pending: false },
  fullAccess: false,
  runningSince: null,
  diffStat: null,
  createdAt: "2026-10-20T10:00:00.000Z",
  updatedAt,
  ...extra,
});

const A = "1a1a1a1a-1111-4111-8111-111111111111";
const B = "2b2b2b2b-2222-4222-8222-222222222222";
const C = "3c3c3c3c-3333-4333-8333-333333333333";

const list = (...sessions: WorkSession[]): WorkSessionList => ({ sessions });
const ids = (l: WorkSessionList | undefined) => l?.sessions.map((s) => s.id);
const updated = (s: unknown) => ({ type: EventTypes.workSessionUpdated, data: s });
const removed = (id: string) => ({ type: EventTypes.workSessionRemoved, data: { id } });

it("a viewer-neutral update preserves the latest private action ceiling", () => {
  const current = session(A, "2026-10-20T10:00:00.000Z", { viewerCan: ["work_session.read"] });
  const next = session(A, "2026-10-20T10:00:01.000Z");
  expect(mergeSessionSnapshot(current, next).viewerCan).toEqual(current.viewerCan);
  expect(mergeSessionSnapshot(current, { ...next, viewerCan: [] }).viewerCan).toEqual([]);
});

it("drops the dormant detail on a private update even without a joined session stream", async () => {
  const qc = new QueryClient();
  qc.setQueryData(queryKeys.me, { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" });
  const targets = [
    wzKeys.session(A),
    [...wzKeys.session(A), "assign"],
    wzKeys.controls(A),
    [...wzKeys.diff(A), "org", "reader", "login"],
  ];
  for (const key of targets) qc.setQueryData(key, "stale");
  qc.setQueryData(wzKeys.session(B), "other");
  const data = session(A, "2026-10-20T10:00:01.000Z", { viewerCan: ["work_session.read"] });
  const report = vi.fn();
  await onWorkRightsFrame(
    qc,
    currentCheckoutViewer(qc),
    { op: "eph", topic: "user:reader", ...updated(data) },
    report,
  );
  for (const key of targets) expect(qc.getQueryData(key)).toBeUndefined();
  expect(qc.getQueryData(wzKeys.session(B))).toBe("other");
  expect(report).not.toHaveBeenCalled();
  qc.clear();
});

describe("applySessionFrame (D-08: the list from the member's own topic)", () => {
  const old = list(session(A, "2026-10-22T10:00:00.000Z"), session(B, "2026-10-22T09:00:00.000Z"));

  it("inserts a session it did not have, in recency order", () => {
    const next = applySessionFrame(old, updated(session(C, "2026-10-22T09:30:00.000Z")));
    expect(ids(next)).toEqual([A, C, B]);
  });

  it("replaces a session by id and moves it to its new place", () => {
    const next = applySessionFrame(
      old,
      updated(session(B, "2026-10-22T11:00:00.000Z", { title: "Renamed" })),
    );
    expect(ids(next)).toEqual([B, A]);
    expect(next?.sessions[0]?.title).toBe("Renamed");
  });

  it("keeps the newer copy when an older frame arrives late", () => {
    const next = applySessionFrame(old, updated(session(A, "2026-10-22T08:00:00.000Z", { title: "Stale" })));
    expect(next?.sessions.find((s) => s.id === A)?.title).toBe(`Session ${A.slice(0, 4)}`);
  });

  it("drops an archived session", () => {
    const next = applySessionFrame(
      old,
      updated(session(A, "2026-10-22T12:00:00.000Z", { status: "archived" })),
    );
    expect(ids(next)).toEqual([B]);
  });

  it("drops a session on work_session.removed", () => {
    expect(ids(applySessionFrame(old, removed(B)))).toEqual([A]);
    expect(ids(applySessionFrame(old, removed(C)))).toEqual([A, B]);
  });

  it("ignores payloads that do not parse (a redacted `{}`) and other event types", () => {
    expect(applySessionFrame(old, updated({}))).toBe(old);
    expect(applySessionFrame(old, { type: EventTypes.workSessionRemoved, data: { id: "nope" } })).toBe(old);
    expect(applySessionFrame(old, { type: EventTypes.deviceUpdated, data: { deviceId: A } })).toBe(old);
  });

  it("leaves an unloaded list alone (the first fetch brings it)", () => {
    expect(applySessionFrame(undefined, updated(session(A, "2026-10-22T10:00:00.000Z")))).toBeUndefined();
  });
});

describe("sessionListStale (D-08, P-08: when an org event may have changed which sessions I can read)", () => {
  const me = "4d4d4d4d-4444-4444-8444-444444444444";
  const other = "5e5e5e5e-5555-4555-8555-555555555555";

  it("refetches on my own role or status change (an ex-admin's list drops the rows they no longer read)", () => {
    expect(
      sessionListStale({ type: EventTypes.memberUpdated, data: { userId: me, changed: ["role"] } }, me),
    ).toBe(true);
  });

  it("ignores another member's change and a malformed payload", () => {
    expect(
      sessionListStale({ type: EventTypes.memberUpdated, data: { userId: other, changed: ["role"] } }, me),
    ).toBe(false);
    expect(sessionListStale({ type: EventTypes.memberUpdated, data: null }, me)).toBe(false);
    expect(sessionListStale({ type: EventTypes.memberUpdated, data: { userId: me } }, null)).toBe(false);
  });

  it("still refetches on every structural access change and nothing else", () => {
    for (const type of [
      EventTypes.deviceUpdated,
      EventTypes.unitsUpdated,
      EventTypes.permissionRulesUpdated,
      EventTypes.workProjectUpdated,
    ]) {
      expect(sessionListStale({ type, data: {} }, me), type).toBe(true);
    }
    expect(sessionListStale({ type: EventTypes.messageCreated, data: {} }, me)).toBe(false);
    expect(sessionListStale({ type: EventTypes.projectUpdated, data: {} }, me)).toBe(false);
  });
});

describe("mergeSessionSnapshot (07.10, PD-03: the session view keeps its per-viewer fields)", () => {
  const PROJECT = { id: "4d4d4d4d-4444-4444-8444-444444444444", name: "Payroll" };
  const prev = session(A, "2026-10-22T10:00:00.000Z", { teamProject: PROJECT, title: "Before" });

  it("a ws: snapshot without the team project keeps the previous one; every other field comes from it", () => {
    const next = session(A, "2026-10-22T10:05:00.000Z", { title: "After", queuedCount: 2 });
    const merged = mergeSessionSnapshot(prev, next);
    expect(merged.teamProject).toEqual(PROJECT);
    expect(merged.title).toBe("After");
    expect(merged.queuedCount).toBe(2);
    expect(merged.updatedAt).toBe("2026-10-22T10:05:00.000Z");
  });

  it("keeps a hidden project as hidden", () => {
    const hidden = session(A, "2026-10-22T10:00:00.000Z", { teamProject: null, teamProjectHidden: true });
    const merged = mergeSessionSnapshot(hidden, session(A, "2026-10-22T10:05:00.000Z"));
    expect(merged.teamProject).toBeNull();
    expect(merged.teamProjectHidden).toBe(true);
  });

  it("a snapshot that carries the team project wins, null included, and its pair flag with it", () => {
    expect(
      mergeSessionSnapshot(prev, session(A, prev.updatedAt, { teamProject: null })).teamProject,
    ).toBeNull();
    const hidden = session(A, prev.updatedAt, { teamProject: null, teamProjectHidden: true });
    const named = mergeSessionSnapshot(hidden, session(A, prev.updatedAt, { teamProject: PROJECT }));
    expect(named.teamProject).toEqual(PROJECT);
    expect("teamProjectHidden" in named).toBe(false);
  });

  it("keeps the viewer's canRename across a ws: snapshot; a snapshot that carries it wins (WR-03)", () => {
    const mine = session(A, prev.updatedAt, { canRename: true });
    expect(mergeSessionSnapshot(mine, session(A, "2026-10-22T10:05:00.000Z")).canRename).toBe(true);
    expect(
      mergeSessionSnapshot(mine, session(A, "2026-10-22T10:05:00.000Z", { canRename: false })).canRename,
    ).toBe(false);
  });

  it("keeps the viewer's canArchive across a ws: snapshot; a snapshot that carries it wins (07.13.1.1.2)", () => {
    const mine = session(A, prev.updatedAt, { canArchive: true });
    expect(mergeSessionSnapshot(mine, session(A, "2026-10-22T10:05:00.000Z")).canArchive).toBe(true);
    expect(
      mergeSessionSnapshot(mine, session(A, "2026-10-22T10:05:00.000Z", { canArchive: false })).canArchive,
    ).toBe(false);
    const bare = mergeSessionSnapshot(session(A, prev.updatedAt), session(A, prev.updatedAt));
    expect("canArchive" in bare).toBe(false);
  });

  it("a session without the fields stays without them", () => {
    const bare = session(A, prev.updatedAt);
    const merged = mergeSessionSnapshot(bare, session(A, "2026-10-22T10:05:00.000Z"));
    expect("teamProject" in merged).toBe(false);
    expect("teamProjectHidden" in merged).toBe(false);
    expect("attention" in merged).toBe(false);
  });

  it("keeps the viewer's attention across a ws: snapshot; a snapshot that carries attention wins", () => {
    const waiting = { approval: true, lastTurnEndedAt: "2026-10-22T09:59:00.000Z" };
    const withAttention = session(A, prev.updatedAt, { teamProject: PROJECT, attention: waiting });
    const kept = mergeSessionSnapshot(withAttention, session(A, "2026-10-22T10:05:00.000Z"));
    expect(kept.attention).toEqual(waiting);
    expect(kept.teamProject).toEqual(PROJECT);
    const cleared = { approval: false, lastTurnEndedAt: null };
    const replaced = mergeSessionSnapshot(withAttention, session(A, prev.updatedAt, { attention: cleared }));
    expect(replaced.attention).toEqual(cleared);
    // The project pair is kept independently of attention.
    expect(replaced.teamProject).toEqual(PROJECT);
  });
});

/**
 * 07.13.1.1-06 (D-03, D-06, PD-02, PD-07): Assign to me and the manual rename go through the API only. The hooks are
 * thin wrappers over these option builders, so the request and the cache effects are tested without a DOM.
 */
describe("Assign to me and rename requests (07.13.1.1)", () => {
  const ID = A;
  const get = vi.mocked(api.get);
  const post = vi.mocked(api.post);
  const patch = vi.mocked(api.patch);
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    patch.mockReset();
  });

  const detail = (s: WorkSession): WorkSessionDetail => ({
    session: s,
    prompts: [],
    approvals: [],
    events: [],
    lastSeq: 4,
    viewerCan: ["work_session.read"],
    assign: { allowed: true, reason: null },
  });

  it.each(["closed", "reconnecting"] as const)(
    "suspends queue decisions while %s and restores them from one fresh session read",
    async (status) => {
      vi.useFakeTimers();
      const qc = new QueryClient();
      const key = wzKeys.session(ID);
      const prior = detail(session(ID, "2026-10-22T10:00:00.000Z", { queueRevision: 2 }));
      prior.promptActions = {
        [ID]: { edit: false, cancel: false, reorder: false, priority: false, runNext: true, steer: false },
      };
      const current = detail({ ...prior.session, queueRevision: 3 });
      qc.setQueryData(key, prior);
      const read = vi.fn(async () => current);
      const off = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(
        () => {},
      );
      try {
        expect(syncWorkSessionConnection(qc, "open", false)).toBe(false);
        expect(qc.getQueryData<WorkSessionDetail>(key)?.promptActions?.[ID]?.runNext).toBe(true);
        const down = syncWorkSessionConnection(qc, status, false);
        expect(qc.getQueryData(key)).toMatchObject({
          session: { id: ID, queueRevision: 2 },
          rightsPending: true,
          viewerCan: [],
        });
        expect(qc.getQueryData<WorkSessionDetail>(key)?.promptActions).toBeUndefined();
        const pending = syncWorkSessionConnection(qc, "connecting", down);
        expect(pending).toBe(true);
        await vi.advanceTimersByTimeAsync(500);
        expect(read).not.toHaveBeenCalled();
        expect(syncWorkSessionConnection(qc, "open", pending)).toBe(false);
        await vi.advanceTimersByTimeAsync(500);
        expect(read).toHaveBeenCalledTimes(1);
        expect(qc.getQueryData(key)).toEqual(current);
      } finally {
        off();
        qc.clear();
        vi.useRealTimers();
      }
    },
  );

  it("finishes the new rights read when a refused diff overtakes it, without retrying the diff", async () => {
    const qc = new QueryClient();
    const key = wzKeys.session(ID);
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const prior = detail(session(ID, "2026-10-22T10:00:00.000Z"));
    prior.viewerCan = ["work_session.read", "work_session.prompt", "work_session.diff_view"];
    qc.setQueryData(key, prior);
    const fresh = { ...prior, viewerCan: ["work_session.read", "work_session.prompt"] };
    const pending = Promise.withResolvers<WorkSessionDetail>();
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(fresh);
    const patch = vi.fn();
    const off = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(
      () => {},
    );
    const diff = wzKeys.diff(ID);
    qc.setQueryData(diff, { files: [] });
    const offPatch = new QueryObserver(qc, { queryKey: diff, queryFn: patch, staleTime: Infinity }).subscribe(
      () => {},
    );
    const current = () => qc.getQueryData<WorkSessionDetail>(key);
    try {
      resetSessionRights(qc, ID, "refresh");
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      expect(current()?.viewerCan).toEqual([]);
      await onWorkRightsFrame(
        qc,
        currentCheckoutViewer(qc),
        {
          op: "eph",
          topic: "user:reader",
          type: EventTypes.permissionDenied,
          data: { denialId: ID, sessionId: ID, action: "work_session.diff_view", reason: "not_allowed" },
        },
        vi.fn(),
      );
      pending.resolve(prior);
      await vi.waitFor(() => expect(current()?.viewerCan).toEqual(fresh.viewerCan));
      expect(read).toHaveBeenCalledTimes(2);
      expect(patch).not.toHaveBeenCalled();
      expect(qc.getQueryData(diff)).toBeUndefined();
    } finally {
      pending.resolve(prior);
      offPatch();
      off();
      qc.clear();
    }
  });

  it("withdraws terminal rights before a replacement read, independently of a single refused diff", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = wzKeys.session(ID);
    const prior = detail(session(ID, "2026-10-22T10:00:00.000Z"));
    prior.session.viewerCan = ["work_session.read", "work_session.diff_view", "work_session.terminal_view"];
    prior.viewerCan = prior.session.viewerCan;
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    qc.setQueryData(key, prior);
    const current = () => qc.getQueryData<WorkSessionDetail>(key);
    const pending = Promise.withResolvers<WorkSessionDetail>();
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(prior);
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
    const off = observer.subscribe(() => {});
    try {
      await onWorkRightsFrame(
        qc,
        currentCheckoutViewer(qc),
        {
          op: "eph",
          topic: "user:reader",
          type: EventTypes.permissionDenied,
          data: { denialId: ID, sessionId: ID, action: "work_session.diff_view", reason: "not_allowed" },
        },
        vi.fn(),
      );
      expect(current()?.viewerCan).toEqual(["work_session.read", "work_session.terminal_view"]);
      expect(current()?.session.viewerCan).toEqual(["work_session.read", "work_session.terminal_view"]);
      const stale = observer.refetch();
      onWorkZoneOrgFrame(qc, "reader", {
        op: "ev",
        type: EventTypes.permissionRulesUpdated,
        seq: 1,
        topic: "org:org",
        data: {},
      });
      expect(current()?.viewerCan).toEqual(["work_session.read"]);
      expect(current()?.session.viewerCan).toEqual(["work_session.read"]);
      pending.resolve(prior);
      await stale;
      expect(current()?.viewerCan).toEqual(["work_session.read"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(2);
      expect(current()?.viewerCan).toContain("work_session.terminal_view");
    } finally {
      pending.resolve(prior);
      off();
      qc.clear();
      vi.useRealTimers();
    }
  });

  it("rechecks the detail on a role change before reading a second patch", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = wzKeys.session(ID);
    const prior = detail(session(ID, "2026-10-22T10:00:00.000Z"));
    prior.viewerCan = ["work_session.read", "work_session.diff_view"];
    prior.session.branch = "before-change";
    prior.session.diffStat = { files: 3, additions: 2, deletions: 6 };
    qc.setQueryData(key, prior);
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const read = vi.fn(async () => detail({ ...prior.session, branch: null, diffStat: null }));
    const off = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity }).subscribe(
      () => {},
    );
    const patch = diffOptions(qc, ID, true);
    const patchRead = vi.fn(async () => ({
      files: [],
      branch: "before-change",
      headSha: null,
      patch: "earlier",
      truncated: false,
      generatedAt: prior.session.updatedAt,
    }));
    qc.setQueryData(patch.queryKey, await patchRead());
    const close = new QueryObserver(qc, { ...patch, queryFn: patchRead, staleTime: Infinity }).subscribe(
      () => {},
    );
    patchRead.mockClear();
    try {
      for (let seq = 1; seq <= 8; seq++) {
        onWorkZoneOrgFrame(qc, "reader", {
          op: "ev",
          type: EventTypes.permissionRulesUpdated,
          seq,
          topic: "org:org",
          data: {},
        });
        expect(qc.getQueryData<WorkSessionDetail>(key)?.session).toMatchObject({
          id: ID,
          branch: null,
          diffStat: null,
        });
        expect(qc.getQueryData<WorkSessionDetail>(key)?.viewerCan).toEqual(["work_session.read"]);
        expect(qc.getQueryData(key)).toHaveProperty("checkingChanges", true);
        expect(qc.getQueryData(patch.queryKey)).toBeUndefined();
        await vi.advanceTimersByTimeAsync(4);
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(1);
      expect(patchRead).not.toHaveBeenCalled();
      expect(qc.getQueryData(key)).not.toHaveProperty("checkingChanges");
    } finally {
      off();
      close();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it("removes checkout proof before a private replacement read without discarding the editor or a sibling", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const account = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
    const front = detail(session(ID, "2026-10-22T10:00:00.000Z"));
    front.fileAccess = { sessionFiles: true, promptFileRefs: true, checkoutGeneration: B };
    const key = wzKeys.session(ID);
    qc.setQueryData(queryKeys.me, account);
    qc.setQueryData(key, front);
    const peer = workSessionScope(qc, C);
    const scope = workSessionScope(qc, ID);
    const observer = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
    const release = observer.subscribe(() => {});
    const pending = Promise.withResolvers<WorkSessionDetail>();
    get.mockReturnValue(pending.promise);
    try {
      const refreshing = onWorkRightsFrame(
        qc,
        currentCheckoutViewer(qc),
        {
          op: "eph",
          topic: "user:reader",
          type: EventTypes.workSessionAccessChanged,
          data: { sessionId: ID },
        },
        vi.fn(),
      );
      expect(scope.signal.aborted).toBe(true);
      expect(peer.current()).toBe(true);
      expect(qc.getQueryData(key)).toMatchObject({ session: { id: ID }, rightsPending: true });
      expect(qc.getQueryData(key)).not.toHaveProperty("fileAccess");
      expect(get).not.toHaveBeenCalled();
      await refreshing;
      await vi.advanceTimersByTimeAsync(250);
      expect(get).toHaveBeenCalledOnce();
      pending.resolve({
        ...front,
        fileAccess: { sessionFiles: true, checkoutGeneration: A, promptFileRefs: false },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(qc.getQueryData<WorkSessionDetail>(key)?.fileAccess).toEqual({
        sessionFiles: true,
        checkoutGeneration: A,
        promptFileRefs: false,
      });
    } finally {
      pending.resolve(front);
      release();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it.each(["personal", "organization"])(
    "finishes an authorized replacement when the %s notification arrives first",
    async (first) => {
      vi.useFakeTimers();
      const qc = new QueryClient();
      const account = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
      const prior = detail(session(ID, "2026-10-22T10:00:00.000Z", { branch: "before" }));
      prior.viewerCan = ["work_session.read", "work_session.diff_view"];
      qc.setQueryData(queryKeys.me, account);
      qc.setQueryData(wzKeys.session(ID), prior);
      const observer = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
      const release = observer.subscribe(() => {});
      const pending = Promise.withResolvers<WorkSessionDetail>();
      get.mockReturnValue(pending.promise);
      const personal = () =>
        onWorkRightsFrame(
          qc,
          currentCheckoutViewer(qc),
          {
            op: "eph",
            topic: "user:reader",
            type: EventTypes.workSessionAccessChanged,
            data: { sessionId: ID },
          },
          vi.fn(),
        );
      const org = () =>
        onWorkZoneOrgFrame(qc, "reader", {
          op: "ev",
          type: EventTypes.permissionRulesUpdated,
          seq: 1,
          topic: "org:org",
          data: {},
        });
      try {
        if (first === "personal") await personal();
        else org();
        expect(observer.getCurrentResult().data?.checkingChanges).toBe(true);
        await vi.advanceTimersByTimeAsync(100);
        expect(get).toHaveBeenCalledOnce();
        if (first === "personal") org();
        else await personal();
        await vi.advanceTimersByTimeAsync(500);
        const current = get.mock.calls.filter(([, options]) => options?.signal?.aborted === false);
        expect(current).toHaveLength(1);
        expect(observer.getCurrentResult().data?.session.branch).toBeNull();
        pending.resolve({
          ...detail({ ...prior.session, branch: null }),
          viewerCan: ["work_session.prompt"],
        });
        await vi.advanceTimersByTimeAsync(1);
        expect(observer.getCurrentResult().data?.viewerCan).toEqual(["work_session.prompt"]);
        expect(observer.getCurrentResult().data?.rightsPending).toBeUndefined();
        expect(observer.getCurrentResult().data?.checkingChanges).toBeUndefined();
      } finally {
        pending.resolve(prior);
        release();
        qc.clear();
        vi.useRealTimers();
      }
    },
  );

  it("drops stale branch, counts and a pending patch immediately on a retained-read change", async () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const old = session(ID, "2026-10-22T10:00:00.000Z");
    old.branch = "before-removal";
    old.viewerCan = ["work_session.read", "work_session.diff_view"];
    old.diffStat = { files: 1, additions: 2, deletions: 1 };
    const current = detail(old);
    current.viewerCan = ["work_session.read", "work_session.diff_view"];
    qc.setQueryData(wzKeys.session(ID), current);
    qc.setQueryData(wzKeys.sessions, { sessions: [old] });
    const live = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
    const off = live.subscribe(() => {});
    const delayed = Promise.withResolvers<WorkSessionDiff>();
    const patch = diffOptions(qc, ID, true);
    get.mockReturnValueOnce(delayed.promise);
    const previous = qc.fetchQuery(patch).catch(() => undefined);
    const request = get.mock.calls.at(-1)?.[1] as { signal: AbortSignal };
    const fresh = Promise.withResolvers<WorkSessionDetail>();
    get.mockReturnValueOnce(fresh.promise);
    try {
      await onWorkRightsFrame(
        qc,
        currentCheckoutViewer(qc),
        {
          op: "eph",
          topic: "user:reader",
          type: EventTypes.workSessionAccessChanged,
          data: { sessionId: ID },
        },
        vi.fn(),
      );
      expect(request.signal.aborted).toBe(true);
      expect(qc.getQueryData<WorkSessionDetail>(wzKeys.session(ID))?.session).toMatchObject({
        id: ID,
        branch: null,
        diffStat: null,
      });
      const row = qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0];
      expect(row).toMatchObject({ id: ID, branch: null, diffStat: null });
      expect(row?.viewerCan?.includes("work_session.diff_view")).not.toBe(true);
      delayed.resolve({
        files: [],
        patch: "superseded",
        branch: old.branch,
        headSha: null,
        generatedAt: old.updatedAt,
        truncated: false,
      });
      await previous;
      expect(qc.getQueryData(patch.queryKey)).toBeUndefined();
    } finally {
      fresh.resolve(detail({ ...old, branch: null, diffStat: null }));
      off();
      qc.clear();
    }
  });
  it("a reader keeps prompt text but loses files on downgrade before refetch, without losing an unsent draft", async () => {
    const qc = new QueryClient();
    const key = wzKeys.session(ID);
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const original = detail(session(ID, "2026-10-22T10:00:00.000Z"));
    const prompts = [
      {
        id: B,
        body: "Sent note",
        attachments: [{ id: C, filename: "note.txt" }],
        hostFileRefs: {
          checkoutGeneration: A,
          files: [{ path: "docs/file.md", expiresAt: "2026-12-16T20:00:00.000Z" }],
        },
      },
    ] as WorkSessionDetail["prompts"];
    const refresh = Promise.withResolvers<WorkSessionDetail>();
    get.mockReturnValueOnce(refresh.promise);
    qc.setQueryData(key, { ...original, prompts });
    handOverFirstPrompt({ sessionId: ID, body: "My unsent note", files: [] });
    const query = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
    const off = query.subscribe(() => {});
    try {
      await onWorkRightsFrame(
        qc,
        currentCheckoutViewer(qc),
        {
          op: "eph",
          topic: "user:reader",
          type: EventTypes.workSessionAccessChanged,
          data: { sessionId: ID },
        },
        vi.fn(),
      );
      const interim = qc.getQueryData<WorkSessionDetail>(key);
      expect(interim?.session.id).toBe(ID);
      expect(interim?.prompts).toEqual([{ id: B, body: "Sent note", attachments: [] }]);
      expect(takeFirstPromptDraft(ID)?.body).toBe("My unsent note");
      await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    } finally {
      refresh.resolve(original);
      off();
      qc.clear();
      takeFirstPromptDraft(ID);
    }
  });

  it("keeps the loaded conversation through a 503, suspends private actions and clears it on 403", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const key = wzKeys.session(ID);
    const prior = detail(session(ID, "2026-10-22T10:00:00.000Z", { queueRevision: 2 }));
    prior.viewerCan = ["work_session.read", "work_session.prompt", "work_session.queue"];
    prior.promptActions = {
      [B]: { edit: true, cancel: true, reorder: false, priority: false, runNext: false, steer: false },
    };
    prior.prompts = [
      { id: B, body: "Posted", attachments: [{ id: C, filename: "note.txt" }] },
    ] as WorkSessionDetail["prompts"];
    qc.setQueryData(key, prior);
    const scope = workSessionScope(qc, ID);
    const observer = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
    const off = observer.subscribe(() => {});
    const controlKey = wzKeys.controls(ID);
    qc.setQueryData(controlKey, { model: "old" });
    const readControls = vi.fn(async () => ({ model: "new" }));
    const stopControls = new QueryObserver(qc, {
      queryKey: controlKey,
      queryFn: readControls,
      staleTime: Infinity,
    }).subscribe(() => {});
    try {
      const temporary = new ApiRequestError(503, "unavailable", "Try again");
      get.mockRejectedValueOnce(temporary).mockRejectedValueOnce(temporary);
      await observer.refetch();
      expect(get).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().isError).toBe(true);
      expect(observer.getCurrentResult().data).toMatchObject({
        rightsPending: true,
        viewerCan: [],
        session: { id: ID },
        prompts: [{ id: B, body: "Posted", attachments: [] }],
      });
      expect(observer.getCurrentResult().data?.promptActions).toBeUndefined();
      expect(qc.getQueryData(controlKey)).toBeUndefined();
      expect(readControls).not.toHaveBeenCalled();
      expect(scope.current()).toBe(false);
      expect(workSessionScope(qc, ID).login).toBe(scope.login);
      get.mockResolvedValueOnce(prior);
      await observer.refetch();
      expect(observer.getCurrentResult().data).toEqual(prior);
      await vi.waitFor(() => expect(qc.getQueryData(controlKey)).toEqual({ model: "new" }));
      expect(readControls).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
      expect(patch).not.toHaveBeenCalled();
      get.mockRejectedValue(new ApiRequestError(403, "denied", "Access denied"));
      await observer.refetch();
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(qc.getQueryData(controlKey)).toBeUndefined();
    } finally {
      stopControls();
      off();
      qc.clear();
    }
  });

  it("settles an interrupted first read without subscribing or revealing a previously unknown title", async () => {
    const qc = new QueryClient();
    const pending = Promise.withResolvers<WorkSessionDetail>();
    get.mockReturnValueOnce(pending.promise);
    const observer = new QueryObserver(qc, workSessionOptions(qc, ID));
    const off = observer.subscribe(() => {});
    try {
      expect(get).toHaveBeenCalledOnce();
      resetSessionRights(qc, ID, "removed");
      pending.resolve(detail(session(ID, "2026-10-22T10:00:00.000Z")));
      await pending.promise;
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(observer.getCurrentResult().error).toMatchObject({ status: 404 });
      expect(get).toHaveBeenCalledOnce();
    } finally {
      off();
      qc.clear();
    }
  });

  it("retires only this session's pending work and private sibling reads before a fresh grant", async () => {
    const qc = new QueryClient();
    const prior = session(ID, "2026-10-22T10:00:00.000Z", {
      pendingApprovals: 1,
      canRename: true,
      canArchive: true,
      attention: { approval: true, lastTurnEndedAt: null },
    });
    const cached = {
      ...detail(prior),
      approvals: [{ id: A, request: { summary: "Restricted" } }],
      following: true,
    };
    qc.setQueryData(wzKeys.session(ID), cached);
    qc.setQueryData(wzKeys.sessions, list(prior, session(B, prior.updatedAt)));
    const stop = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity }).subscribe(
      () => {},
    );
    const extras = [
      [...wzKeys.session(ID), "assign"],
      wzKeys.controls(ID),
      ["wz", "visibility", ID, "people", "lookup"],
      ["work-memory", "session", ID],
    ];
    const unrelated = [["wz", "visibility", B], ["work-memory", "session", B], wzKeys.controls(B)];
    for (const key of [...extras, ...unrelated]) qc.setQueryData(key, { marker: 1 });
    const refresh = Promise.withResolvers<WorkSessionDetail>();
    get.mockReturnValueOnce(refresh.promise);
    try {
      resetSessionRights(qc, ID, "refresh");
      for (const key of extras) expect(qc.getQueryData(key)).toBeUndefined();
      for (const key of unrelated) expect(qc.getQueryData(key)).toEqual({ marker: 1 });
      const current = qc.getQueryData<WorkSessionDetail>(wzKeys.session(ID));
      expect(current?.approvals).toEqual([]);
      expect(current?.following).toBeUndefined();
      for (const row of [current?.session, qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]]) {
        expect(row?.pendingApprovals).toBe(0);
        expect(row?.attention?.approval).not.toBe(true);
        expect(row?.canRename).not.toBe(true);
        expect(row?.canArchive).not.toBe(true);
      }
      refresh.resolve(detail(prior));
      await vi.waitFor(() =>
        expect(qc.getQueryData<WorkSessionDetail>(wzKeys.session(ID))?.session.canRename).toBe(true),
      );
      handOverFirstPrompt({ sessionId: ID, body: "Temporary", files: [] });
      resetSessionRights(qc, ID, "removed");
      expect(takeFirstPromptDraft(ID)).toBeUndefined();
      expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions.map((row) => row.id)).toEqual([B]);
    } finally {
      refresh.resolve(detail(prior));
      takeFirstPromptDraft(ID);
      stop();
      qc.clear();
    }
  });

  it.each([
    "archived",
    "active",
    "removed",
    "replacement",
    "denied",
    "changed-again",
    "unmounted",
    "unreadable",
    "other-session",
    "unavailable-detail",
    "refused-write",
    "newer-archived",
    "newer-active",
    "newer-refused",
    "acknowledged",
  ] as const)("reconciles an interrupted archive with a current read only, %s", async (outcome) => {
    const qc = new QueryClient();
    const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
    qc.setQueryData(queryKeys.me, me);
    const old = session(ID, "2026-10-22T10:00:00.000Z", { canArchive: true });
    const current = detail({ ...old, status: outcome === "active" ? "idle" : "archived" });
    if (outcome === "other-session") current.session.id = B;
    // A successful detail already passed assertReadable. The response lists actions only.
    current.viewerCan = [];
    qc.setQueryData(wzKeys.session(ID), detail(old));
    const receipt = Promise.withResolvers<{ ok: true }>();
    const read = Promise.withResolvers<WorkSessionDetail>();
    post.mockReturnValueOnce(receipt.promise);
    get.mockReturnValueOnce(read.promise);
    const mutation = new MutationObserver(qc, archiveSessionOptions(qc, ID));
    const finish = vi.fn();
    const watch = mutation.subscribe(() => {});
    const keepOpen = new QueryObserver(qc, {
      ...workSessionOptions(qc, ID),
      staleTime: Infinity,
      retry: false,
    }).subscribe(() => {});
    try {
      const attempt = mutation.mutate(undefined, { onSuccess: finish });
      const result = attempt.catch(() => "unavailable");
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      if (outcome === "acknowledged") {
        receipt.resolve({ ok: true });
        expect(await result).toBe("archived");
        expect(finish).toHaveBeenCalledTimes(1);
        expect(get).not.toHaveBeenCalled();
        return;
      }
      if (outcome === "unreadable") keepOpen();
      if (outcome === "replacement") {
        qc.setQueryData(queryKeys.me, { ...me, sessionId: "next" });
      } else resetSessionRights(qc, ID, outcome === "removed" ? "removed" : "refresh");
      expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      mutation.setOptions(archiveSessionOptions(qc, ID));
      receipt.reject(
        outcome === "refused-write"
          ? new ApiRequestError(403, "denied", "private response")
          : new DOMException("Aborted", "AbortError"),
      );
      if (outcome === "removed" || outcome === "replacement" || outcome === "unreadable") {
        expect(await result).toBe("unavailable");
        expect(get).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
        expect(get.mock.calls[0]?.[0]).toBe(`/api/v1/work-sessions/${ID}`);
        expect(finish).not.toHaveBeenCalled();
        if (outcome.startsWith("newer-")) {
          const next = Promise.withResolvers<WorkSessionDetail>();
          get.mockReturnValueOnce(next.promise);
          const refresh = qc.invalidateQueries({ queryKey: wzKeys.session(ID), exact: true });
          await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
          expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
          read.resolve(current);
          expect(finish).not.toHaveBeenCalled();
          if (outcome === "newer-refused") next.reject(new ApiRequestError(403, "denied", "unavailable"));
          else next.resolve(outcome === "newer-archived" ? current : detail(old));
          await refresh;
          expect(await result).toBe(outcome === "newer-archived" ? "observed" : "unavailable");
          expect(finish).toHaveBeenCalledTimes(outcome === "newer-archived" ? 1 : 0);
          expect(post).toHaveBeenCalledTimes(1);
          return;
        }
        if (outcome === "unmounted") keepOpen();
        if (outcome === "changed-again") resetSessionRights(qc, ID, "removed");
        if (outcome === "denied") read.reject(new ApiRequestError(403, "denied", "private detail"));
        else if (outcome === "unavailable-detail")
          read.reject(new ApiRequestError(404, "not_found", "unavailable"));
        else read.resolve(current);
        expect(await result).toBe(outcome === "archived" ? "observed" : "unavailable");
      }
      expect(finish).toHaveBeenCalledTimes(outcome === "archived" ? 1 : 0);
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      watch();
      keepOpen();
      qc.clear();
    }
  });

  it("drops old rename replies and callbacks after a same-session permission change", async () => {
    const qc = new QueryClient();
    const prior = session(ID, "2026-10-22T10:00:00.000Z");
    const late = { ...prior, title: "Earlier", updatedAt: "2026-10-22T10:05:00.000Z" };
    const response = Promise.withResolvers<WorkSession>();
    patch.mockReturnValueOnce(response.promise);
    qc.setQueryData(wzKeys.sessions, list(prior));
    const stale = renameSessionOptions(qc, ID);
    const request = stale.mutationFn("Earlier");
    const signal = patch.mock.calls.at(-1)?.[1]?.signal;
    try {
      resetSessionRights(qc, ID, "refresh");
      qc.setQueryData(wzKeys.sessions, list(prior));
      response.resolve(late);
      await expect(request).rejects.toThrow("Session unavailable");
      expect(signal?.aborted).toBe(true);
      stale.onSuccess(late);
      expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]?.title).toBe(prior.title);
      await expect(stale.mutationFn("Earlier")).rejects.toThrow("Session unavailable");
      expect(patch).toHaveBeenCalledOnce();
      const now = renameSessionOptions(qc, ID);
      patch.mockResolvedValueOnce({ ...late, title: "New" });
      now.onSuccess(await now.mutationFn("New"));
      expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]?.title).toBe("New");
    } finally {
      response.resolve(late);
      qc.clear();
    }
  });

  it("does not refresh from a follow reply after the same viewer regains access", async () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, {
      organization: { id: "org" },
      user: { id: "reader" },
      sessionId: "login",
    });
    const key = wzKeys.session(ID);
    const data = { ...detail(session(ID, "2026-10-22T10:00:00.000Z")), following: false };
    qc.setQueryData(key, data);
    const reply = Promise.withResolvers<{ sessionId: string; following: boolean }>();
    const put = vi.mocked(api.put);
    put.mockReset().mockReturnValueOnce(reply.promise);
    const client = new AbortController();
    const viewer = currentCheckoutViewer(qc)!;
    const pending = changeWorkSessionFollow(qc, viewer, ID, true, client.signal);
    try {
      const signal = put.mock.calls.at(-1)?.[1]?.signal;
      resetSessionRights(qc, ID, "refresh");
      qc.setQueryData(key, data);
      const refresh = vi.spyOn(qc, "invalidateQueries");
      reply.resolve({ sessionId: ID, following: true });
      expect(await pending).toBe("discarded");
      expect(signal?.aborted).toBe(true);
      expect(refresh).not.toHaveBeenCalled();
      expect(qc.getQueryData<WorkSessionDetail>(key)?.following).toBe(false);
    } finally {
      reply.resolve({ sessionId: ID, following: true });
      qc.clear();
    }
  });

  it.each(["switch", "removed", "refresh"] as const)(
    "discards a prior private notice after %s, then delivers a new one",
    async (reason) => {
      const qc = new QueryClient();
      const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
      qc.setQueryData(queryKeys.me, me);
      const viewer = currentCheckoutViewer(qc);
      const report = vi.fn();
      const deny = () =>
        onWorkRightsFrame(
          qc,
          viewer,
          {
            op: "eph",
            topic: "user:reader",
            type: EventTypes.permissionDenied,
            data: {
              sessionId: ID,
              action: "work_session.prompt",
              reason: "not_allowed",
              denialId: crypto.randomUUID(),
            },
          },
          report,
        );
      try {
        const pending = deny();
        if (reason === "switch") {
          qc.setQueryData(queryKeys.me, { ...me, sessionId: "other" });
          qc.setQueryData(queryKeys.me, me);
        } else resetSessionRights(qc, ID, reason);
        await pending;
        expect(report).not.toHaveBeenCalled();
        qc.setQueryData(wzKeys.session(ID), detail(session(ID, "2026-10-22T10:00:00.000Z")));
        await deny();
        expect(report).toHaveBeenCalledOnce();
      } finally {
        qc.clear();
      }
    },
  );

  it("withholds a mounted viewer's previous transcript and sibling panels on a failed identity refresh", async () => {
    const qc = new QueryClient();
    const row = session(ID, "2026-10-22T10:00:00.000Z");
    const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
    qc.setQueryData(queryKeys.me, me);
    get.mockResolvedValueOnce(detail(row));
    await qc.fetchQuery(workSessionOptions(qc, ID));
    const observer = new QueryObserver(qc, { ...workSessionOptions(qc, ID), staleTime: Infinity });
    const off = observer.subscribe(() => {});
    qc.setQueryData(wzKeys.controls(ID), { old: true });
    try {
      qc.setQueryData(queryKeys.me, { ...me });
      expect(observer.getCurrentResult().data?.session.id).toBe(ID);
      const denied = new ApiRequestError(401, "expired", "Expired");
      await expect(
        qc.fetchQuery({
          queryKey: queryKeys.me,
          queryFn: async () => {
            throw denied;
          },
          retry: false,
        }),
      ).rejects.toBe(denied);
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(qc.getQueryData(wzKeys.controls(ID))).toBeUndefined();
      expect(get).toHaveBeenCalledOnce();
    } finally {
      off();
      qc.clear();
    }
  });

  it("cancels only the affected subscriber across sessions, clients and a return to the same account", () => {
    const qc = new QueryClient();
    const other = new QueryClient();
    const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
    qc.setQueryData(queryKeys.me, me);
    other.setQueryData(queryKeys.me, { ...me, user: { id: "allowed" } });
    try {
      const reader = workSessionScope(qc, ID);
      const sibling = workSessionScope(qc, B);
      const peer = workSessionScope(other, ID);
      const cancelled = vi.fn();
      reader.signal.addEventListener("abort", cancelled);
      expect(workSessionScope(qc, ID)).toBe(reader);
      resetSessionRights(qc, ID, "refresh");
      expect(cancelled).toHaveBeenCalledOnce();
      expect(reader.current()).toBe(false);
      expect(sibling.current()).toBe(true);
      const restored = workSessionScope(qc, ID);
      expect(restored.current()).toBe(true);
      expect(restored.generation).toBeGreaterThan(reader.generation);
      qc.setQueryData(queryKeys.me, { ...me, organization: { id: "elsewhere" } });
      qc.setQueryData(queryKeys.me, me);
      expect(sibling.current()).toBe(false);
      expect(restored.current()).toBe(false);
      expect(cancelled).toHaveBeenCalledOnce();
      expect(workSessionScope(qc, ID).login).toBeGreaterThan(reader.login);
      expect(workSessionScope(other, ID)).toBe(peer);
      expect(peer.current()).toBe(true);
    } finally {
      qc.clear();
      other.clear();
    }
  });

  it("retires a stale session action without sending it to a restored viewer", async () => {
    const qc = new QueryClient();
    const stale = new MutationObserver(qc, queuePromptOptions(qc, ID));
    const peer = new MutationObserver(qc, queuePromptOptions(qc, B));
    resetSessionRights(qc, ID, "refresh");
    post.mockResolvedValue({ id: C });
    try {
      await expect(stale.mutate(preparePrompt({ body: "Earlier" }))).rejects.toThrow("Session unavailable");
      expect(post).not.toHaveBeenCalled();
      await peer.mutate(preparePrompt({ body: "Elsewhere" }));
      expect(post).toHaveBeenCalledOnce();
      const fresh = new MutationObserver(qc, queuePromptOptions(qc, ID));
      await fresh.mutate(preparePrompt({ body: "Current" }));
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      qc.clear();
    }
  });

  it("the preview is a GET of /assign under the session's key, never kept fresh", async () => {
    const preview: AssignPreview = {
      allowed: true,
      reason: null,
      previousOwnerLosesAccess: false,
      othersLosingAccess: 0,
      cancelledPrompts: 0,
      turnRunning: false,
    };
    get.mockResolvedValueOnce(preview);
    const opts = assignPreviewOptions(ID, true);
    expect(opts.queryKey.slice(0, 3)).toEqual([...wzKeys.session(ID)]);
    expect(opts.staleTime).toBe(0);
    expect(opts.enabled).toBe(true);
    expect(assignPreviewOptions(ID, false).enabled).toBe(false);
    const signal = new AbortController().signal;
    await expect(opts.queryFn({ signal })).resolves.toEqual(preview);
    expect(get).toHaveBeenCalledWith(
      `/api/v1/work-sessions/${ID}/assign`,
      expect.objectContaining({ signal }),
    );
  });

  it("the take-over is one POST of /assign; its success refreshes the session detail and the list", async () => {
    const qc = new QueryClient();
    const before = session(ID, "2026-10-22T10:00:00.000Z");
    qc.setQueryData(wzKeys.session(ID), detail(before));
    qc.setQueryData(wzKeys.sessions, list(before));
    const result: AssignWorkSessionResult = {
      session: session(ID, "2026-10-22T10:05:00.000Z", { createdBy: B, createdByName: "Luis" }),
      removedCount: 1,
      cancelledPrompts: 0,
      settingsDowngraded: false,
    };
    post.mockResolvedValueOnce(result);
    const opts = assignSessionOptions(qc, ID);
    await expect(opts.mutationFn()).resolves.toEqual(result);
    expect(post).toHaveBeenCalledWith(
      `/api/v1/work-sessions/${ID}/assign`,
      expect.objectContaining({ body: {} }),
    );
    opts.onSuccess(result);
    expect(qc.getQueryState(wzKeys.session(ID))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(wzKeys.sessions)?.isInvalidated).toBe(true);
    // The list shows the new owner at once; the refetch confirms it.
    expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]?.createdBy).toBe(B);
  });

  it("a rename PATCHes the session with { title } and writes the answer into the list", async () => {
    const qc = new QueryClient();
    const before = session(ID, "2026-10-22T10:00:00.000Z", { title: "Old title" });
    const cached = detail(before);
    qc.setQueryData(wzKeys.session(ID), cached);
    qc.setQueryData(wzKeys.sessions, list(before));
    const renamed = session(ID, "2026-10-22T10:05:00.000Z", { title: "New title", titleSource: "user" });
    patch.mockResolvedValueOnce(renamed);
    const opts = renameSessionOptions(qc, ID);
    await expect(opts.mutationFn("New title")).resolves.toEqual(renamed);
    expect(patch).toHaveBeenCalledWith(
      `/api/v1/work-sessions/${ID}`,
      expect.objectContaining({ body: { title: "New title" } }),
    );
    opts.onSuccess(renamed);
    expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]?.title).toBe("New title");
    // The open view takes the title from its `ws:` stream (every viewer at once). Its REST snapshot is left alone: a
    // rewrite would re-seed the live view from the snapshot it loaded and drop the events received since.
    expect(qc.getQueryData(wzKeys.session(ID))).toBe(cached);
    expect(qc.getQueryState(wzKeys.session(ID))?.isInvalidated).toBe(false);
  });

  it("the answer keeps the list row's per-viewer fields, also after the shaped `user:` frame (WR-02)", () => {
    const qc = new QueryClient();
    const TEAM = { id: "4d4d4d4d-4444-4444-8444-444444444444", name: "Payroll" };
    const attention = { approval: true, lastTurnEndedAt: "2026-10-22T10:04:00.000Z" };
    // The shaped `user:` frame landed first, at the same updatedAt as the PATCH answer.
    qc.setQueryData(
      wzKeys.sessions,
      list(session(ID, "2026-10-22T10:05:00.000Z", { title: "New title", teamProject: TEAM, attention })),
    );
    renameSessionOptions(qc, ID).onSuccess(session(ID, "2026-10-22T10:05:00.000Z", { title: "New title" }));
    let row = qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0];
    expect(row?.teamProject).toEqual(TEAM);
    expect(row?.attention).toEqual(attention);
    assignSessionOptions(qc, ID).onSuccess({
      session: session(ID, "2026-10-22T10:06:00.000Z", { createdBy: B }),
      removedCount: 0,
      cancelledPrompts: 0,
      settingsDowngraded: false,
    });
    row = qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0];
    expect(row?.createdBy).toBe(B);
    expect(row?.teamProject).toEqual(TEAM);
    expect(row?.attention).toEqual(attention);
  });

  it("an older answer never replaces a newer row in the list", () => {
    const qc = new QueryClient();
    qc.setQueryData(wzKeys.sessions, list(session(ID, "2026-10-22T10:10:00.000Z", { title: "Newer" })));
    renameSessionOptions(qc, ID).onSuccess(session(ID, "2026-10-22T10:05:00.000Z", { title: "Older" }));
    expect(qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0]?.title).toBe("Newer");
  });
});

/**
 * 07.13.1.1.2-04 (D-04, D-05): Settle and Move back to active are one POST each; the answer goes into the list at once
 * and keeps the row's per-viewer fields, so the row moves to Settled (or back) without waiting for the `user:` frame.
 */
describe("Settle and Move back to active requests (07.13.1.1.2)", () => {
  const post = vi.mocked(api.post);
  const ID = A;
  const TEAM = { id: "4d4d4d4d-4444-4444-8444-444444444444", name: "Payroll" };
  const attention = { approval: false, lastTurnEndedAt: "2026-10-22T10:04:00.000Z" };
  beforeEach(() => {
    post.mockReset();
  });

  it("settle POSTs /settle with {} and parses the session; unsettle POSTs /unsettle", async () => {
    const qc = new QueryClient();
    const answer = session(ID, "2026-10-22T10:05:00.000Z", { settledAt: "2026-10-22T10:05:00.000Z" });
    post.mockResolvedValueOnce(answer);
    await expect(settleSessionOptions(qc, ID).mutationFn(true)).resolves.toEqual(answer);
    expect(post).toHaveBeenLastCalledWith(
      `/api/v1/work-sessions/${ID}/settle`,
      expect.objectContaining({ body: {}, schema: expect.anything() }),
    );
    post.mockResolvedValueOnce({ ...answer, settledAt: null });
    await settleSessionOptions(qc, ID).mutationFn(false);
    expect(post).toHaveBeenLastCalledWith(
      `/api/v1/work-sessions/${ID}/unsettle`,
      expect.objectContaining({ body: {} }),
    );
  });

  it("the answer moves the row at once and keeps its teamProject, attention, canRename and canArchive", () => {
    const qc = new QueryClient();
    qc.setQueryData(
      wzKeys.sessions,
      list(
        session(ID, "2026-10-22T10:00:00.000Z", {
          teamProject: TEAM,
          attention,
          canRename: true,
          canArchive: true,
        }),
      ),
    );
    settleSessionOptions(qc, ID).onSuccess(
      session(ID, "2026-10-22T10:05:00.000Z", { settledAt: "2026-10-22T10:05:00.000Z" }),
    );
    let row = qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0];
    expect(row?.settledAt).toBe("2026-10-22T10:05:00.000Z");
    expect(row?.teamProject).toEqual(TEAM);
    expect(row?.attention).toEqual(attention);
    expect(row?.canRename).toBe(true);
    expect(row?.canArchive).toBe(true);
    settleSessionOptions(qc, ID).onSuccess(session(ID, "2026-10-22T10:06:00.000Z", { settledAt: null }));
    row = qc.getQueryData<WorkSessionList>(wzKeys.sessions)?.sessions[0];
    expect(row?.settledAt).toBeNull();
    expect(row?.canArchive).toBe(true);
  });
});

/** Review IN-04: Settings › Work Zone retries a transient failure twice, never a refusal (the New session dialog none). */
describe("settingsPreferencesRetry", () => {
  it("retries a network or server failure twice, a 403 or 404 never", () => {
    const offline = new ApiRequestError(0, "network", "Failed to fetch");
    const server = new ApiRequestError(500, "internal", "boom");
    expect(settingsPreferencesRetry(0, offline)).toBe(true);
    expect(settingsPreferencesRetry(1, server)).toBe(true);
    expect(settingsPreferencesRetry(2, server)).toBe(false);
    expect(settingsPreferencesRetry(0, new ApiRequestError(403, "forbidden", "Forbidden"))).toBe(false);
    expect(settingsPreferencesRetry(0, new ApiRequestError(404, "not_found", "Not found"))).toBe(false);
  });
});

describe("device projections and live session access", () => {
  const item = session("01a11635-d6e7-7c87-9f17-000000000021", "2026-12-14T02:00:00.000Z");
  const cached: DeviceList = {
    devices: [
      {
        id: item.deviceId,
        name: "Test device",
        ownerUserId: item.createdBy,
        ownerName: "Owner",
        projectCount: 1,
        shared: true,
        hostKind: "desktop",
        platform: "darwin",
        status: "online",
        fullAccessOptIn: false,
        isolatedServer: false,
        shareMaxMode: "default",
        lastSeenAt: null,
        daemonVersion: null,
        runtimes: [],
        createdAt: item.updatedAt,
        revokedAt: null,
        projectCreate: { enabled: true, clone: false, supported: true, rootConfigured: true },
        activeSessionCount: 1,
        activeSessions: [{ id: item.id, status: "running" }],
      },
    ],
  };
  it("coalesces device reads when replay delivers each update in a separate task", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = deviceListKey("org", "member", "login");
    qc.setQueryData(key, cached);
    const read = vi.fn(async () => ({ devices: [] }));
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
    const off = observer.subscribe(() => {});
    try {
      for (let n = 0; n < 12; n++) {
        resetDeviceViews(qc);
        expect(qc.getQueryData(key)).toBeUndefined();
        await vi.advanceTimersByTimeAsync(4);
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalledTimes(1);
      expect(qc.getQueryData(key)).toEqual({ devices: [] });
    } finally {
      off();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it("does not replace a new viewer read after the old device observer unmounts", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const key = deviceListKey("org", "member", "login");
    const read = vi.fn(async () => cached);
    qc.setQueryData(key, cached);
    const old = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
    const off = old.subscribe(() => {});
    try {
      resetDeviceViews(qc);
      expect(qc.getQueryData(key)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5);
      off();
      qc.removeQueries({ queryKey: key });
      qc.setQueryData(key, { devices: [] });
      const fresh = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: Infinity });
      const done = fresh.subscribe(() => {});
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(read).not.toHaveBeenCalled();
        expect(qc.getQueryData(key)).toEqual({ devices: [] });
      } finally {
        done();
      }
    } finally {
      off();
      qc.clear();
      vi.useRealTimers();
    }
  });
  it("refetches each visible list once for device frames replayed to several listeners", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const devices = deviceListKey("org", "member", "login");
    const keys = [devices, wzKeys.sessions, wzKeys.projects, wpKeys.index];
    const lists = [cached, { sessions: [] }, { projects: [] }, { projects: [] }];
    const reads = lists.map((value) => vi.fn(async () => value));
    const off = keys.map((key, index) => {
      qc.setQueryData(key, lists[index]);
      return new QueryObserver(qc, {
        queryKey: key,
        queryFn: reads[index],
        staleTime: Infinity,
      }).subscribe(() => {});
    });
    try {
      for (let seq = 1; seq <= 12; seq++) {
        const frame = { op: "ev", type: EventTypes.deviceUpdated, topic: "org:org", seq, data: {} } as const;
        for (let reader = 0; reader < 3; reader++) {
          onWorkZoneOrgFrame(qc, "member", frame);
          onWorkProjectFrame(qc, frame);
        }
        expect(qc.getQueryData(devices)).toEqual(cached);
        await vi.advanceTimersByTimeAsync(4);
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 1, 1]);
      expect(keys.map((key) => qc.getQueryData(key))).toEqual(lists);
    } finally {
      for (const unsubscribe of off) unsubscribe();
      qc.clear();
      vi.useRealTimers();
    }
  });
  describe("lists stay on screen (a device or the connection drops)", () => {
    const devices = deviceListKey("org", "member", "login");
    const row = session(A, "2026-12-25T10:00:00.000Z", {
      viewerCan: ["work_session.read"],
      canRename: true,
      canArchive: true,
      pendingApprovals: 1,
      attention: { approval: true, lastTurnEndedAt: null },
    });
    const frame = (type: string, seq = 1) =>
      ({ op: "ev", type, topic: "org:org", seq, data: { userId: "member" } }) as const;
    const get = vi.mocked(api.get);
    function mount() {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(queryKeys.me, {
        organization: { id: "org" },
        user: { id: "member" },
        sessionId: "login",
      });
      qc.setQueryData(wzKeys.sessions, list(row));
      qc.setQueryData(devices, cached);
      const sessions = new QueryObserver<WorkSessionList>(qc, {
        ...workSessionsOptions(qc),
        staleTime: Infinity,
      });
      const deviceRead = vi.fn(async () => cached);
      const off = [
        sessions.subscribe(() => {}),
        new QueryObserver(qc, { queryKey: devices, queryFn: deviceRead, staleTime: Infinity }).subscribe(
          () => {},
        ),
      ];
      return {
        qc,
        deviceRead,
        shown: () => sessions.getCurrentResult().data?.sessions[0],
        result: () => sessions.getCurrentResult(),
        stop() {
          for (const f of off) f();
          qc.clear();
        },
      };
    }
    beforeEach(() => {
      vi.useFakeTimers();
      get.mockReset();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("a device going offline changes nothing on screen until the new lists arrive", async () => {
      const view = mount();
      get.mockResolvedValue(list({ ...row, deviceOnline: false }));
      try {
        onWorkZoneOrgFrame(view.qc, "member", frame(EventTypes.deviceUpdated));
        expect(view.shown()).toEqual(row);
        expect(view.qc.getQueryData(devices)).toEqual(cached);
        // The device's sessions report their own change in the same burst. That patch must not replace the read.
        view.qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) =>
          applySessionFrame(old, updated({ ...row, updatedAt: "2026-12-25T10:00:01.000Z" })),
        );
        await vi.advanceTimersByTimeAsync(500);
        expect(get).toHaveBeenCalledOnce();
        expect(view.deviceRead).toHaveBeenCalledOnce();
        expect(view.shown()?.deviceOnline).toBe(false);
      } finally {
        view.stop();
      }
    });

    it("the open session keeps its content, rights and changes when a device goes offline", async () => {
      const view = mount();
      const detail = {
        session: { ...row, branch: "main", diffStat: { files: 1, additions: 1, deletions: 0 } },
        prompts: [],
        approvals: [],
        events: [],
        lastSeq: 4,
        viewerCan: ["work_session.read", "work_session.diff_view"],
      } as WorkSessionDetail;
      const read = vi.fn(async () => detail);
      const patch = diffOptions(view.qc, A, true).queryKey;
      view.qc.setQueryData(wzKeys.session(A), detail);
      view.qc.setQueryData(patch, { patch: "diff" });
      const off = [
        new QueryObserver(view.qc, { queryKey: wzKeys.session(A), queryFn: read, staleTime: Infinity }),
        new QueryObserver(view.qc, { ...diffOptions(view.qc, A, true), staleTime: Infinity }),
      ].map((o) => o.subscribe(() => {}));
      get.mockResolvedValue(list(row));
      try {
        onWorkZoneOrgFrame(view.qc, "member", frame(EventTypes.deviceUpdated));
        expect(view.qc.getQueryData(wzKeys.session(A))).toEqual(detail);
        expect(view.qc.getQueryData(patch)).toEqual({ patch: "diff" });
        await vi.advanceTimersByTimeAsync(500);
        expect(read).toHaveBeenCalledOnce();
        // Nor does its row leave "Needs you" while the connection is down or coming back.
        const down = syncWorkSessionConnection(view.qc, "reconnecting", false);
        expect(view.shown()).toMatchObject({ attention: row.attention, pendingApprovals: 1, viewerCan: [] });
        syncWorkSessionConnection(view.qc, "open", down);
        expect(view.shown()).toMatchObject({ attention: row.attention, pendingApprovals: 1, viewerCan: [] });
      } finally {
        for (const f of off) f();
        view.stop();
      }
    });

    it("an interruption keeps the transcript and says that no right was lost, until access really changes", async () => {
      const view = mount();
      const transcript = [...wzKeys.history, currentCheckoutViewer(view.qc), A];
      const search = [...wzKeys.history, currentCheckoutViewer(view.qc), "search"];
      const detail = {
        session: row,
        prompts: [],
        approvals: [],
        events: [],
        viewerCan: ["work_session.prompt"],
      };
      const read = () =>
        view.qc.getQueryData<{ interrupted?: true; rightsPending?: true }>(wzKeys.session(A));
      const off = new QueryObserver(view.qc, {
        queryKey: wzKeys.session(A),
        queryFn: async () => detail,
        staleTime: Infinity,
        initialData: detail,
      }).subscribe(() => {});
      const open = [transcript, search].map((queryKey) =>
        new QueryObserver(view.qc, { queryKey, queryFn: skipToken }).subscribe(() => {}),
      );
      view.qc.setQueryData(transcript, { items: ["read"] });
      view.qc.setQueryData(search, { items: ["found"] });
      get.mockResolvedValue(list(row));
      try {
        const down = syncWorkSessionConnection(view.qc, "reconnecting", false);
        expect(read()).toMatchObject({ rightsPending: true, interrupted: true });
        await onWorkRightsFrame(
          view.qc,
          currentCheckoutViewer(view.qc),
          { op: "ev", type: EventTypes.workSessionUpdated, topic: "user:member", seq: 1, data: row },
          () => {},
        );
        syncWorkSessionConnection(view.qc, "open", down);
        expect(view.qc.getQueryData(transcript)).toEqual({ items: ["read"] });
        expect(view.qc.getQueryData(search)).toEqual({ items: ["found"] });
        await vi.advanceTimersByTimeAsync(500);
        expect(read()?.interrupted).toBeUndefined();
        // An access change is not an interruption, not even when the connection fails before it is settled.
        onWorkZoneOrgFrame(view.qc, "member", frame(EventTypes.permissionRulesUpdated));
        expect(view.qc.getQueryData(transcript)).toBeUndefined();
        resetSessionRights(view.qc, A, "refresh");
        syncWorkSessionConnection(view.qc, "reconnecting", false);
        expect(read()).toMatchObject({ rightsPending: true });
        expect(read()?.interrupted).toBeUndefined();
      } finally {
        off();
        for (const f of open) f();
        view.stop();
      }
    });

    it("a failed refresh after a device update keeps the last list", async () => {
      const view = mount();
      get.mockRejectedValue(new ApiRequestError(503, "unavailable", "Try again"));
      try {
        onWorkZoneOrgFrame(view.qc, "member", frame(EventTypes.deviceUpdated));
        await vi.advanceTimersByTimeAsync(500);
        expect(get).toHaveBeenCalledOnce();
        expect(view.shown()).toEqual(row);
      } finally {
        view.stop();
      }
    });

    it.each(["closed", "reconnecting"] as const)(
      "%s keeps every row in place without its actions, then restores them",
      async (status) => {
        const view = mount();
        get.mockResolvedValue(list(row));
        try {
          const down = syncWorkSessionConnection(view.qc, status, false);
          expect(view.shown()).toEqual({ ...row, viewerCan: [], canRename: false, canArchive: false });
          expect(view.qc.getQueryData(devices)).toEqual(cached);
          await vi.advanceTimersByTimeAsync(5000);
          expect(get).not.toHaveBeenCalled();
          syncWorkSessionConnection(view.qc, "open", down);
          expect(view.shown()).toBeDefined();
          await vi.advanceTimersByTimeAsync(500);
          expect(view.shown()).toEqual(row);
        } finally {
          view.stop();
        }
      },
    );

    it.each([
      EventTypes.permissionRulesUpdated,
      EventTypes.unitsUpdated,
      EventTypes.workProjectUpdated,
      EventTypes.memberUpdated,
    ])("%s withdraws the actions at once and drops a row the new read omits", async (type) => {
      const view = mount();
      get.mockResolvedValue(list());
      try {
        onWorkZoneOrgFrame(view.qc, "member", frame(type));
        expect(view.shown()).toMatchObject({ id: A, viewerCan: [], canRename: false, canArchive: false });
        await vi.advanceTimersByTimeAsync(500);
        expect(view.result().data).toEqual(list());
      } finally {
        view.stop();
      }
    });

    it("an access change whose replacement read fails clears the list, and a refusal always does", async () => {
      for (const [type, status] of [
        [EventTypes.permissionRulesUpdated, 503],
        [EventTypes.deviceUpdated, 403],
      ] as const) {
        const view = mount();
        get.mockRejectedValue(new ApiRequestError(status, "failed", "Failed"));
        try {
          onWorkZoneOrgFrame(view.qc, "member", frame(type));
          await vi.advanceTimersByTimeAsync(500);
          expect(view.result()).toMatchObject({ isError: true, data: undefined });
        } finally {
          view.stop();
        }
      }
    });
  });
  it("isolates the device query by workspace, person and sign-in", () => {
    const current = deviceListKey("org", "owner", "login");
    for (const key of [
      deviceListKey("other", "owner", "login"),
      deviceListKey("org", "member", "login"),
      deviceListKey("org", "owner", "new"),
    ]) {
      expect(current).not.toEqual(key);
    }
    expect(current.slice(0, 2)).toEqual(wzKeys.devices);
  });
  it.each([true, false])(
    "cancels obsolete reads before they can restore a device, including a first read, prior cache = %s",
    async (ready) => {
      const qc = new QueryClient();
      const key = deviceListKey("org", "member", "login");
      if (ready) qc.setQueryData(key, cached);
      const first = Promise.withResolvers<DeviceList>();
      let signal: AbortSignal | undefined;
      let reads = 0;
      const observer = new QueryObserver(qc, {
        queryKey: key,
        queryFn: ({ signal: s }) => {
          reads++;
          if (reads === 1) {
            signal = s;
            return first.promise;
          }
          return Promise.resolve({ devices: [] });
        },
        retry: false,
      });
      const off = observer.subscribe(() => {});
      try {
        expect(reads).toBe(1);
        if (ready) expect(observer.getCurrentResult().data).toEqual(cached);
        for (let i = 0; i < 12; i++) resetDeviceViews(qc);
        expect(signal?.aborted).toBe(true);
        expect(qc.getQueryData(key)).toBeUndefined();
        await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual({ devices: [] }));
        first.resolve(cached);
        await first.promise;
        await Promise.resolve();
        expect(reads).toBe(2);
        expect(qc.getQueryData(key)).toEqual({ devices: [] });
      } finally {
        off();
        qc.clear();
      }
    },
  );
  it("clears restricted projections from inactive queries and updates only the current client", () => {
    const qc = new QueryClient(),
      other = new QueryClient();
    const key = deviceListKey("org", "viewer", "login");
    for (const q of [qc, other]) q.setQueryData(key, cached);
    resetDeviceViews(qc, "sessions");
    expect(qc.getQueryData<DeviceList>(key)?.devices[0]?.name).toBe("Test device");
    expect(qc.getQueryData<DeviceList>(key)?.devices[0]?.activeSessions).toBeUndefined();
    expect(qc.getQueryData<DeviceList>(key)?.devices[0]?.activeSessionCount).toBeUndefined();
    expect(other.getQueryData(key)).toEqual(cached);
    resetDeviceViews(qc);
    expect(qc.getQueryData(key)).toBeUndefined();
    qc.clear();
    other.clear();
  });
  it("does not roll back a pending project switch into a replacement list or recover a removed device", async () => {
    for (const fresh of [true, false]) {
      const qc = new QueryClient();
      qc.setQueryData(queryKeys.me, {
        organization: { id: "org" },
        user: { id: "viewer" },
        sessionId: "login",
      });
      const key = deviceListKey("org", "viewer", "login");
      qc.setQueryData(key, cached);
      const pending = Promise.withResolvers<{ ok: true }>();
      vi.mocked(api.patch).mockReturnValueOnce(pending.promise);
      const saved = new MutationObserver(qc, setDeviceProjectCreateMutation(qc)).mutate({
        id: item.deviceId,
        name: "Test device",
        enabled: false,
      });
      await vi.waitFor(() =>
        expect(qc.getQueryData<DeviceList>(key)?.devices[0]?.projectCreate?.enabled).toBe(false),
      );
      resetDeviceViews(qc);
      if (fresh) qc.setQueryData(key, { devices: [] });
      pending.reject(new Error("refused"));
      await expect(saved).rejects.toThrow("refused");
      expect(qc.getQueryData(key)).toEqual(fresh ? { devices: [] } : undefined);
      qc.clear();
    }
  });
  it("forces an authoritative open even with an infinitely fresh cached session", () => {
    const qc = new QueryClient();
    qc.setQueryData(wzKeys.session(item.id), { session: item });
    qc.setQueryData(wzKeys.session("another"), { session: item });
    prepareDeviceSession(qc, item.id);
    expect(qc.getQueryData(wzKeys.session(item.id))).toBeUndefined();
    expect(qc.getQueryData(wzKeys.session("another"))).toBeDefined();
    qc.clear();
  });
});

describe("changes scoped to a viewer and login", () => {
  const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
  const diff: WorkSessionDiff = {
    patch: "synthetic patch",
    files: [],
    branch: "branch",
    headSha: null,
    truncated: false,
    generatedAt: "2026-12-01T12:00:00.000Z",
  };
  function setup() {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, me);
    return qc;
  }
  it("separates work session, viewer, tenant and new login, and disables unsigned requests", () => {
    const qc = setup();
    const first = diffOptions(qc, A, true);
    expect(first.enabled).toBe(true);
    expect(diffOptions(qc, B, true).queryKey).not.toEqual(first.queryKey);
    for (const replacement of [
      { organization: { id: "other" } },
      { user: { id: "other" } },
      { sessionId: "renewed" },
    ]) {
      qc.setQueryData(queryKeys.me, { ...me, ...replacement });
      expect(diffOptions(qc, A, true).queryKey).not.toEqual(first.queryKey);
    }
    qc.clear();
    expect(diffOptions(qc, A, true).enabled).toBe(false);
  });
  it("aborts an outstanding request, clears prior data and ignores a late answer after removal", async () => {
    const qc = setup();
    const options = diffOptions(qc, A, true);
    const keep = diffOptions(qc, B, true);
    qc.setQueryData(options.queryKey, diff);
    qc.setQueryData(keep.queryKey, diff);
    const late = Promise.withResolvers<WorkSessionDiff>();
    let signal: AbortSignal | undefined;
    vi.mocked(api.get).mockImplementationOnce(async (_, opts) => {
      signal = opts?.signal;
      return late.promise;
    });
    const observer = new QueryObserver(qc, options);
    const off = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(signal).toBeDefined());
      resetDiffViews(qc, A, "refresh");
      resetDiffViews(qc, A, "removed");
      expect(observer.getCurrentResult().isError).toBe(true);
      expect(signal?.aborted).toBe(true);
      expect(observer.getCurrentResult().data).toBeUndefined();
      late.resolve(diff);
      await late.promise;
      await Promise.resolve();
      expect(qc.getQueryData(options.queryKey)).toBeUndefined();
      expect(qc.getQueryData(keep.queryKey)).toEqual(diff);
      expect(observer.getCurrentResult().error).toMatchObject({ status: 404 });
    } finally {
      off();
      qc.clear();
    }
  });
  it("drops a result when the active login changes before an uncancellable transport resolves", async () => {
    const qc = setup();
    const options = diffOptions(qc, A, true);
    const late = Promise.withResolvers<WorkSessionDiff>();
    vi.mocked(api.get).mockReturnValueOnce(late.promise);
    const request = qc.fetchQuery(options);
    qc.setQueryData(queryKeys.me, { ...me, sessionId: "other" });
    late.resolve(diff);
    await expect(request).rejects.toThrow();
    expect(qc.getQueryData(options.queryKey)).toBeUndefined();
    qc.clear();
  });
  it.each([401, 403, 404, 409])(
    "clears the patch immediately when refetching and after HTTP %i",
    async (status) => {
      const qc = setup();
      const options = diffOptions(qc, A, true);
      vi.mocked(api.get).mockResolvedValueOnce(diff);
      const observer = new QueryObserver(qc, options);
      const off = observer.subscribe(() => {});
      try {
        await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(diff));
        const pending = Promise.withResolvers<WorkSessionDiff>();
        vi.mocked(api.get).mockReturnValueOnce(pending.promise);
        const next = observer.refetch();
        expect(qc.getQueryData(options.queryKey)).toBeUndefined();
        pending.reject(new ApiRequestError(status, "unavailable", "unavailable"));
        const failed = await next;
        expect(failed.isError).toBe(true);
        expect(failed.data).toBeUndefined();
        expect(qc.getQueryData(options.queryKey)).toBeUndefined();
      } finally {
        off();
        qc.clear();
      }
    },
  );
  it("refetches only active changes on permission refresh and clears inactive patches", async () => {
    const qc = setup();
    const options = diffOptions(qc, A, true);
    const dormant = diffOptions(qc, B, true);
    qc.setQueryData(dormant.queryKey, diff);
    vi.mocked(api.get)
      .mockResolvedValueOnce(diff)
      .mockResolvedValueOnce({ ...diff, patch: "fresh" });
    const observer = new QueryObserver(qc, options);
    const off = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(diff));
      for (let n = 0; n < 10; n++) resetDiffViews(qc, undefined, "refresh");
      expect(qc.getQueryData(dormant.queryKey)).toBeUndefined();
      await vi.waitFor(() => expect(observer.getCurrentResult().data?.patch).toBe("fresh"));
    } finally {
      off();
      qc.clear();
    }
  });
});

describe("one-use checkout decisions", () => {
  const conflict = {
    attemptId: "a".repeat(64),
    choices: ["copy", "retry", "cancel"] as ["copy", "retry", "cancel"],
  };
  const waiting = session(A, "2026-12-15T09:00:00Z", { status: "provisioning", checkoutConflict: conflict });
  const account = { user: { id: waiting.createdBy }, organization: { id: "org" }, sessionId: "login" };
  const detail = (s: WorkSession): WorkSessionDetail => ({
    session: s,
    viewerCan: ["work_session.read", "work_session.prompt"],
    events: [],
    prompts: [],
    approvals: [],
    lastSeq: 5,
  });
  const copy = { attemptId: conflict.attemptId, choice: "copy" } as const;
  async function setup(s = waiting) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(queryKeys.me, account);
    qc.setQueryData(wzKeys.sessions, list(session(A, waiting.updatedAt)));
    vi.mocked(api.get).mockReset().mockResolvedValueOnce(detail(s));
    vi.mocked(api.post).mockReset();
    await qc.fetchQuery(workSessionOptions(qc, A));
    return qc;
  }
  it.each(["signed out", "different login", "other viewer", "other organization", "returned login"])(
    "withholds a cached transcript across %s until the current viewer's own read",
    async (change) => {
      const row = session(A, waiting.updatedAt);
      const qc = await setup(row);
      const observe = () =>
        new QueryObserver(qc, { ...workSessionOptions(qc, A), staleTime: Infinity }).getCurrentResult();
      const siblingKeys = [
        [...wzKeys.session(A), "assign"],
        wzKeys.controls(A),
        [...wzKeys.diff(A), "old"],
        ["wz", "visibility", A, "people", "search"],
        ["work-memory", "session", A],
      ];
      try {
        expect(observe().data?.session.id).toBe(A);
        for (const key of siblingKeys) qc.setQueryData(key, { from: "prior" });
        handOverFirstPrompt({ sessionId: A, body: "Unsent", files: [] });
        if (change === "signed out") qc.removeQueries({ queryKey: queryKeys.me });
        else if (change === "other viewer") qc.setQueryData(queryKeys.me, { ...account, user: { id: B } });
        else if (change === "other organization")
          qc.setQueryData(queryKeys.me, { ...account, organization: { id: B } });
        else {
          qc.setQueryData(queryKeys.me, { ...account, sessionId: "other" });
          if (change === "returned login") qc.setQueryData(queryKeys.me, account);
        }
        expect(observe().data === undefined).toBe(true);
        expect(qc.getQueryData(wzKeys.sessions)).toBeUndefined();
        for (const key of siblingKeys) expect(qc.getQueryData(key)).toBeUndefined();
        expect(takeFirstPromptDraft(A)).toBeUndefined();
        if (change !== "signed out") {
          vi.mocked(api.get).mockResolvedValueOnce(detail({ ...row, title: "Fresh" }));
          await qc.fetchQuery(workSessionOptions(qc, A));
          expect(observe().data?.session.title).toBe("Fresh");
        }
      } finally {
        takeFirstPromptDraft(A);
        qc.clear();
      }
    },
  );
  it("does not finish an old read after a login changes and changes back", async () => {
    const row = session(A, waiting.updatedAt);
    const qc = await setup(row);
    const late = Promise.withResolvers<WorkSessionDetail>();
    vi.mocked(api.get).mockReturnValueOnce(late.promise);
    const pending = qc.fetchQuery(workSessionOptions(qc, A)).catch(() => undefined);
    const signal = vi.mocked(api.get).mock.calls.at(-1)?.[1]?.signal;
    try {
      qc.setQueryData(queryKeys.me, { ...account, sessionId: "elsewhere" });
      qc.setQueryData(queryKeys.me, account);
      late.resolve(detail(row));
      await pending;
      expect(signal?.aborted).toBe(true);
      expect(qc.getQueryData(wzKeys.session(A))).toBeUndefined();
      vi.mocked(api.get).mockResolvedValueOnce(detail({ ...row, title: "Current" }));
      expect((await qc.fetchQuery(workSessionOptions(qc, A))).session.title).toBe("Current");
    } finally {
      late.resolve(detail(row));
      qc.clear();
    }
  });
  it("consumes just the granted attempt once, even with concurrent actions", async () => {
    const qc = await setup();
    const confirmed = session(A, waiting.updatedAt, { worktree: true });
    const done = Promise.withResolvers<WorkSession>();
    vi.mocked(api.post).mockReturnValueOnce(done.promise);
    const first = decideCheckout(qc, A, copy);
    const second = decideCheckout(qc, A, { ...copy, choice: "cancel" });
    expect(await second).toBe("pending");
    done.resolve(confirmed);
    expect(await first).toBe("accepted");
    expect(api.post).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/work-sessions/${A}/checkout`,
      expect.objectContaining({ body: copy }),
    );
    expect(qc.getQueryState(wzKeys.session(A))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(wzKeys.sessions)?.isInvalidated).toBe(true);
    expect(JSON.stringify(qc.getQueryData(wzKeys.session(A)))).not.toContain(copy.attemptId);
    expect(await decideCheckout(qc, A, copy)).toBe("denied");
    expect(api.post).toHaveBeenCalledTimes(1);
    qc.clear();
  });
  it.each(["viewer", "organization", "login", "attempt", "eligibility"] as const)(
    "does not post after a change of %s",
    async (kind) => {
      const qc = await setup(
        kind === "eligibility"
          ? { ...waiting, checkoutConflict: { ...conflict, choices: ["retry", "cancel"] } }
          : waiting,
      );
      if (kind === "viewer") qc.setQueryData(queryKeys.me, { ...account, user: { id: B } });
      if (kind === "organization") qc.setQueryData(queryKeys.me, { ...account, organization: { id: B } });
      if (kind === "login") qc.setQueryData(queryKeys.me, { ...account, sessionId: B });
      expect(
        await decideCheckout(qc, A, kind === "attempt" ? { ...copy, attemptId: "b".repeat(64) } : copy),
      ).toBe("denied");
      expect(api.post).not.toHaveBeenCalled();
      qc.clear();
    },
  );
  it.each([401, 403, 404])(
    "immediately retires the choice on a %s without fetching it again",
    async (status) => {
      const qc = await setup();
      vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(status, "denied", "private detail"));
      expect(await decideCheckout(qc, A, copy)).toBe("denied");
      expect(JSON.stringify(qc.getQueryData(wzKeys.session(A)) ?? {})).not.toContain(copy.attemptId);
      expect(api.get).toHaveBeenCalledTimes(1);
      expect(await decideCheckout(qc, A, copy)).toBe("denied");
      expect(api.post).toHaveBeenCalledTimes(1);
      qc.clear();
    },
  );
  it.each([0, 409, 503])(
    "reconciles a missing or contested reply (%s) from a fresh GET without another POST",
    async (status) => {
      const qc = await setup();
      vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(status, "retry", "hidden detail"));
      const active = session(A, waiting.updatedAt, { worktree: true });
      vi.mocked(api.get).mockResolvedValueOnce(detail(active));
      expect(await decideCheckout(qc, A, copy)).toBe("accepted");
      expect(api.get).toHaveBeenCalledTimes(2);
      expect(vi.mocked(api.get).mock.calls[1]?.[0]).toBe(`/api/v1/work-sessions/${A}`);
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(qc.getQueryData<WorkSessionDetail>(wzKeys.session(A))?.session).toEqual(active);
      qc.clear();
    },
  );
  it("does not accept a missing reply when the same attempt still needs a decision", async () => {
    const qc = await setup();
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(409, "checkout_unavailable", "private detail"),
    );
    vi.mocked(api.get).mockResolvedValueOnce(detail(waiting));
    expect(await decideCheckout(qc, A, { ...copy, choice: "retry" })).toBe("waiting");
    expect(api.post).toHaveBeenCalledTimes(1);
    qc.clear();
  });

  it("rejects a later owner change even if a cached detail keeps the same attempt", async () => {
    const qc = await setup();
    vi.mocked(api.post).mockResolvedValueOnce(session(A, waiting.updatedAt, { worktree: true }));
    qc.setQueryData<WorkSessionDetail>(wzKeys.session(A), (original) =>
      original ? { ...original, session: { ...original.session, createdBy: B } } : original,
    );
    expect(await decideCheckout(qc, A, copy)).toBe("denied");
    expect(api.post).not.toHaveBeenCalled();
    qc.clear();
  });
  it("keeps the decision hidden after a failed status read and never repeats a POST", async () => {
    const qc = await setup();
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "unexpected"));
    vi.mocked(api.get).mockRejectedValueOnce(new ApiRequestError(0, "network", "unexpected"));
    expect(await decideCheckout(qc, A, copy)).toBe("unknown");
    expect(await decideCheckout(qc, A, copy)).toBe("denied");
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(qc.getQueryData(wzKeys.session(A)) ?? {})).not.toContain(copy.attemptId);
    qc.clear();
  });
  it("keeps a cancelled draft when the server confirms cancellation through the detail read", async () => {
    const qc = await setup();
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "offline", "unexpected"));
    vi.mocked(api.get).mockResolvedValueOnce(detail(session(A, waiting.updatedAt, { status: "completed" })));
    expect(await decideCheckout(qc, A, { ...copy, choice: "cancel" })).toBe("cancelled");
    expect(api.post).toHaveBeenCalledTimes(1);
    qc.clear();
  });
  it.each([
    ["completed", "cancelled"],
    ["waiting", "waiting"],
    ["removed", "unknown"],
    ["denied", "denied"],
  ] as const)(
    "checks the current read when realtime interrupts a lost cancel reply (%s)",
    async (outcome, expected) => {
      const qc = await setup();
      const query = new QueryObserver(qc, { ...workSessionOptions(qc, A), staleTime: Infinity });
      const off = query.subscribe(() => {});
      try {
        const started = Promise.withResolvers<void>();
        const stale = Promise.withResolvers<WorkSessionDetail>();
        vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "offline", "unexpected"));
        vi.mocked(api.get).mockImplementationOnce(() => {
          started.resolve();
          return stale.promise;
        });
        if (outcome === "denied")
          vi.mocked(api.get).mockRejectedValueOnce(new ApiRequestError(403, "denied", "hidden"));
        else if (outcome !== "removed")
          vi.mocked(api.get).mockResolvedValueOnce(
            detail(outcome === "waiting" ? waiting : session(A, waiting.updatedAt, { status: "completed" })),
          );
        const result = decideCheckout(qc, A, { ...copy, choice: "cancel" });
        await started.promise;
        resetCheckoutViews(qc, A, outcome === "removed" ? "clear" : "refresh");
        stale.resolve(detail(waiting));
        expect(await result).toBe(expected);
        expect(api.post).toHaveBeenCalledTimes(1);
        expect(api.get).toHaveBeenCalledTimes(outcome === "removed" ? 2 : 3);
        const latest = query.getCurrentResult().data?.session;
        if (outcome === "completed") expect(latest?.status).toBe("completed");
        if (outcome === "waiting") expect(latest?.checkoutConflict).toEqual(conflict);
        else expect(latest?.checkoutConflict).toBeUndefined();
      } finally {
        off();
        qc.clear();
      }
    },
  );
  it("rejects an out-of-date response if this sign-in changes while the request is in flight", async () => {
    const qc = await setup();
    const late = Promise.withResolvers<WorkSession>();
    vi.mocked(api.post).mockReturnValueOnce(late.promise);
    const first = decideCheckout(qc, A, copy);
    qc.setQueryData(queryKeys.me, { ...account, sessionId: "other" });
    late.resolve(session(A, waiting.updatedAt, { worktree: true }));
    expect(await first).toBe("denied");
    expect(api.post).toHaveBeenCalledTimes(1);
    qc.clear();
  });
  it("keeps a visible checkout mounted but inert through an update for the same pending start", async () => {
    const qc = await setup();
    const query = new QueryObserver(qc, { ...workSessionOptions(qc, A), staleTime: Infinity });
    const visible: boolean[] = [];
    const off = query.subscribe(({ data }) => {
      visible.push(!!data?.session.checkoutConflict);
    });
    const next = Promise.withResolvers<WorkSessionDetail>();
    try {
      vi.mocked(api.get).mockReturnValueOnce(next.promise);
      const notice = session(A, waiting.updatedAt, { status: "provisioning", queuedCount: 1 });
      resetCheckoutViews(qc, A, "refresh", notice);
      await vi.waitFor(() => expect(query.getCurrentResult().isFetching).toBe(true));
      expect(query.getCurrentResult().data?.session.checkoutConflict).toEqual(conflict);
      expect(await decideCheckout(qc, A, copy)).toBe("denied");
      expect(api.post).not.toHaveBeenCalled();
      next.resolve(detail({ ...waiting, queuedCount: 1 }));
      await vi.waitFor(() => expect(query.getCurrentResult().isFetching).toBe(false));
      expect(visible).not.toContain(false);
      expect(query.getCurrentResult().data?.session.checkoutConflict).toEqual(conflict);
      expect(api.get).toHaveBeenCalledTimes(2);
    } finally {
      next.resolve(detail(waiting));
      off();
      qc.clear();
    }
  });
  it.each([
    { status: "completed" },
    { deviceOnline: false },
    { createdBy: B },
    { projectId: B },
    { deviceId: B },
    { worktree: true },
  ] satisfies Partial<WorkSession>[])(
    "retires a choice immediately on a changed session notice (%o)",
    async (change) => {
      const qc = await setup();
      const query = new QueryObserver(qc, { ...workSessionOptions(qc, A), staleTime: Infinity });
      const off = query.subscribe(() => {});
      try {
        vi.mocked(api.get).mockRejectedValueOnce(new ApiRequestError(403, "denied", "hidden"));
        resetCheckoutViews(qc, A, "refresh", { ...waiting, ...change });
        expect(query.getCurrentResult().data?.session.checkoutConflict).toBeUndefined();
        await vi.waitFor(() => expect(query.getCurrentResult().isError).toBe(true));
        expect(await decideCheckout(qc, A, copy)).toBe("denied");
        expect(api.post).not.toHaveBeenCalled();
      } finally {
        off();
        qc.clear();
      }
    },
  );
  it("refetches a delayed choice from the active session on contention or reconnection", async () => {
    const first = session(A, waiting.updatedAt, { status: "provisioning" });
    const qc = await setup(first);
    const query = new QueryObserver(qc, { ...workSessionOptions(qc, A), staleTime: Infinity });
    const off = query.subscribe(() => {});
    try {
      vi.mocked(api.get).mockResolvedValueOnce(detail(waiting));
      resetCheckoutViews(qc, B, "refresh");
      expect(api.get).toHaveBeenCalledTimes(1);
      resetCheckoutViews(qc, A, "refresh");
      await vi.waitFor(() =>
        expect(query.getCurrentResult().data?.session.checkoutConflict).toEqual(conflict),
      );
      expect(api.get).toHaveBeenCalledTimes(2);
      resetCheckoutViews(qc, undefined, "clear");
      expect(query.getCurrentResult().data?.session.checkoutConflict).toBeUndefined();
      expect(qc.getQueryState(wzKeys.session(A))?.isInvalidated).toBe(true);
      expect(await decideCheckout(qc, A, copy)).toBe("denied");
      const fresh = { ...conflict, attemptId: "d".repeat(64) };
      vi.mocked(api.get).mockResolvedValueOnce(detail({ ...waiting, checkoutConflict: fresh }));
      resetCheckoutViews(qc, undefined, "refresh");
      await vi.waitFor(() => expect(query.getCurrentResult().data?.session.checkoutConflict).toEqual(fresh));
      expect(await decideCheckout(qc, A, copy)).toBe("denied");
      expect(api.post).not.toHaveBeenCalled();
    } finally {
      off();
      qc.clear();
    }
  });

  it("retires an in-flight detail and the cached choice on removal", async () => {
    const qc = await setup();
    const late = Promise.withResolvers<WorkSessionDetail>();
    vi.mocked(api.get).mockReturnValueOnce(late.promise);
    const before = qc.fetchQuery(workSessionOptions(qc, A)).catch(() => undefined);
    resetCheckoutViews(qc, A, "clear");
    late.resolve(detail(waiting));
    await before;
    expect(JSON.stringify(qc.getQueryData(wzKeys.session(A)) ?? {})).not.toContain(copy.attemptId);
    expect(await decideCheckout(qc, A, copy)).toBe("denied");
    expect(api.post).not.toHaveBeenCalled();
    qc.clear();
  });

  it("keeps a revoked checkout hidden when the delayed read is refused", async () => {
    const qc = await setup();
    vi.mocked(api.get).mockRejectedValueOnce(new ApiRequestError(403, "denied", "hidden"));
    await expect(qc.fetchQuery(workSessionOptions(qc, A))).rejects.toMatchObject({ status: 403 });
    expect(JSON.stringify(qc.getQueryData(wzKeys.session(A)) ?? {})).not.toContain(copy.attemptId);
    expect(await decideCheckout(qc, A, copy)).toBe("denied");
    expect(api.post).not.toHaveBeenCalled();
    qc.clear();
  });

  it("never takes a private option from list or shared socket snapshots", () => {
    const plain = session(A, waiting.updatedAt);
    expect(mergeSessionSnapshot(plain, waiting)).not.toHaveProperty("checkoutConflict");
    expect(applySessionFrame(list(plain), updated(waiting))?.sessions[0]).not.toHaveProperty(
      "checkoutConflict",
    );
  });
});

describe("shared prompt intents", () => {
  beforeEach(() => vi.clearAllMocks());

  const sessionId = A;
  const turn = { expectedActivePromptId: B, expectedAttemptId: C };
  const target = { ...turn, expectedQueueRevision: 6 };
  it("refreshes a stale human decision without submitting it again", async () => {
    const qc = new QueryClient();
    const change = new MutationObserver(qc, approvalOptions(qc, A));
    const conflict = new ApiRequestError(409, "approval_already_decided", "Refresh");
    vi.mocked(api.post).mockRejectedValueOnce(conflict);
    const refresh = vi.spyOn(qc, "invalidateQueries");
    await expect(change.mutate({ id: B, decision: "once" })).rejects.toBe(conflict);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ queryKey: wzKeys.session(A) }));
    qc.clear();
  });
  it("collecting a failed submission leaves the pending retry of the same intent alive", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const queue = new MutationObserver(qc, queuePromptOptions(qc, sessionId));
    const request = preparePrompt({ body: "One instruction" });
    const started = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<{ id: string }>();
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiRequestError(0, "offline", "Offline"))
      .mockImplementationOnce(() => {
        started.resolve();
        return receipt.promise;
      });
    try {
      await expect(queue.mutate(request)).rejects.toThrow("Offline");
      const pending = queue.mutate(request);
      await started.promise;
      await vi.advanceTimersByTimeAsync(0);
      const signal = vi.mocked(api.post).mock.calls.at(-1)?.[1]?.signal;
      receipt.resolve({ id: C });
      await expect(pending).resolves.toEqual({ id: C });
      expect(signal?.aborted).toBe(false);
      expect(qc.getMutationCache().getAll()).toHaveLength(1);
    } finally {
      qc.clear();
      vi.useRealTimers();
    }
  });
  it("a submission retry uses the same key and delivery", async () => {
    const qc = new QueryClient();
    const queue = new MutationObserver(qc, queuePromptOptions(qc, sessionId));
    const input = { body: "One instruction", requestedMode: "queue" as const, attachmentIds: [B] };
    const request = preparePrompt(input);
    const retry = preparePrompt({ ...input, attachmentIds: [B] }, request);
    expect(request.operationId).toEqual(expect.any(String));
    expect(retry).toBe(request);
    expect(preparePrompt({ ...input, body: "Other instruction" }, request).operationId).not.toBe(
      request.operationId,
    );
    vi.mocked(api.post)
      .mockRejectedValueOnce(new ApiRequestError(0, "offline", "Offline"))
      .mockResolvedValueOnce({ id: C });
    await expect(queue.mutate(request)).rejects.toThrow("Offline");
    await queue.mutate(retry);
    expect(api.post).toHaveBeenCalledTimes(2);
    for (const args of vi.mocked(api.post).mock.calls)
      expect(args).toEqual([
        `/api/v1/work-sessions/${A}/prompts`,
        expect.objectContaining({ body: { ...input, operationId: request.operationId } }),
      ]);
    qc.clear();
  });
  it.each(["steer", "interrupt"] as const)(
    "sends one targeted %s and never retargets an uncertain retry",
    async (requestedMode) => {
      const qc = new QueryClient();
      const send = new MutationObserver(qc, queuePromptOptions(qc, A));
      const input = { body: "Change direction", requestedMode, ...target };
      const request = preparePrompt(input);
      const conflict = new ApiRequestError(
        409,
        requestedMode === "steer" ? "steer_unsupported" : "turn_changed",
        "Refresh the turn",
      );
      vi.mocked(api.post).mockRejectedValueOnce(conflict);
      const refresh = vi.spyOn(qc, "invalidateQueries");
      await expect(send.mutate(request)).rejects.toBe(conflict);
      expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ queryKey: wzKeys.session(A) }));
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith(
        `/api/v1/work-sessions/${A}/prompts`,
        expect.objectContaining({ body: { ...input, operationId: expect.any(String) } }),
      );
      expect(preparePrompt({ ...input, expectedAttemptId: B, expectedQueueRevision: 8 }, request)).toBe(
        request,
      );
      qc.clear();
    },
  );
  it("keeps Stop independent from the instruction and matches only the active attempt", async () => {
    const qc = new QueryClient();
    const stop = new MutationObserver(qc, interruptOptions(qc, A));
    const active = {
      id: B,
      attemptId: C,
      status: "running",
      steeredInto: null,
    } as WorkSessionDetail["prompts"][number];
    expect(activeTurn([{ ...active, steeredInto: C }])).toBeUndefined();
    expect(activeTurn([{ ...active, status: "completed" }])).toBeUndefined();
    expect(activeTurn([active, { ...active, id: C }])).toBeUndefined();
    expect(activeTurn([active])).toEqual(turn);
    vi.mocked(api.post).mockResolvedValueOnce({ ok: true });
    await stop.mutate(turn);
    expect(api.post).toHaveBeenCalledWith(
      `/api/v1/work-sessions/${A}/interrupt`,
      expect.objectContaining({ body: turn }),
    );
    qc.clear();
  });
});

it.each(["logout", "read removal", "permission change"])(
  "discards an outstanding prompt on %s without replaying it on reconnect",
  async (reason) => {
    const qc = new QueryClient();
    let finish: ((value: unknown) => void) | undefined;
    let started = () => {};
    const launch = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(api.post).mockImplementationOnce(() => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const send = new MutationObserver(qc, queuePromptOptions(qc, A));
    const pending = send.mutate(preparePrompt({ body: "Private" }));
    await launch;
    const signal = vi.mocked(api.post).mock.calls.at(-1)?.[1]?.signal;
    if (reason === "logout") qc.clear();
    else resetSessionRights(qc, A, reason === "permission change" ? "refresh" : "removed");
    expect(signal?.aborted).toBe(true);
    expect(qc.getMutationCache().getAll()).toHaveLength(0);
    finish?.({ id: B });
    await expect(pending).rejects.toThrow("Session unavailable");
    qc.clear();
  },
);

describe("Work Zone History", () => {
  const get = vi.mocked(api.get);
  const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
  const login = () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, me);
    return qc;
  };
  const cursor = "c".repeat(80);
  const before = "b".repeat(80);
  const after = "a".repeat(80);
  const phrase = "source & fragment";
  const hit = { sessionId: A, cursor, snippet: phrase };
  const row = (seq: number) => ({ kind: "title", seq, at: "2026-10-22T10:00:00.000Z", text: "Review" });
  const page = { sessionId: A, lastSeq: 1600, matchSeq: 17, before, after, items: [row(16), row(17)] };
  beforeEach(() => {
    get.mockReset();
  });

  it("open an archived match and load the preceding page", async () => {
    const qc = login();
    get.mockResolvedValueOnce({ items: [hit], nextCursor: before });
    const results = await fetchWorkHistory(qc, phrase);
    expect(results.items).toEqual([hit]);
    const url = new URL(get.mock.calls[0]![0], "https://example.test");
    expect(url.pathname).toBe("/api/v1/work-sessions/history");
    expect(url.searchParams.get("q")).toBe(phrase);
    get.mockResolvedValueOnce({ items: [{ ...hit, sessionId: B }], nextCursor: null });
    expect((await fetchWorkHistory(qc, phrase, true)).items.map((item) => item.sessionId)).toEqual([A, B]);
    expect(get.mock.calls.at(-1)?.[0]).toContain(`cursor=${before}`);
    get.mockResolvedValueOnce(page);
    const found = await fetchWorkTranscript(qc, A, { match: cursor });
    expect(found.matchSeq).toBe(17);
    expect(get.mock.calls.at(-1)?.[0]).toBe(`/api/v1/work-sessions/${A}/transcript?before=${cursor}`);
    get.mockResolvedValueOnce({ ...page, matchSeq: null, before: null, items: [row(13), row(14)] });
    const older = await fetchWorkTranscript(qc, A, "before");
    expect(get.mock.calls.at(-1)?.[0]).toContain(`?before=${before}`);
    expect(older.matchSeq).toBe(17);
    expect(older.items.map((item) => item.seq)).toEqual([13, 14, 16, 17]);
    get.mockResolvedValueOnce({ ...page, matchSeq: null, after: null, items: [row(18)] });
    const newer = await fetchWorkTranscript(qc, A, "after");
    expect(newer.items.map((item) => item.seq)).toEqual([13, 14, 16, 17, 18]);
    expect(newer.before).toBeNull();
    expect(newer.after).toBeNull();
    const keys = JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    );
    for (const privateText of [phrase, cursor, before, after]) expect(keys.includes(privateText)).toBe(false);
    qc.clear();
  });

  it("aborts a pending page and drops every match on entitlement loss, including a late reply", async () => {
    const qc = login();
    get.mockResolvedValueOnce({ items: [hit], nextCursor: null }).mockResolvedValueOnce(page);
    await fetchWorkHistory(qc, phrase);
    await fetchWorkTranscript(qc, A, { match: cursor });
    const wait = Promise.withResolvers<typeof page>();
    get.mockReturnValueOnce(wait.promise);
    const pending = fetchWorkTranscript(qc, A, "after");
    const request = get.mock.calls.at(-1)?.[1] as { signal: AbortSignal };
    expect(request.signal.aborted).toBe(false);
    resetSessionRights(qc, A, "removed");
    expect(request.signal.aborted).toBe(true);
    wait.resolve(page);
    await expect(pending).rejects.toThrow();
    expect(qc.getQueriesData({ queryKey: wzKeys.history }).some(([, data]) => data)).toBe(false);
    qc.clear();
  });

  it("does not accept an old login's reply or combine a different cutoff, session or overlapping range", async () => {
    const qc = login();
    get.mockResolvedValueOnce({ items: [hit], nextCursor: null });
    const pending = fetchWorkHistory(qc, phrase);
    qc.setQueryData(queryKeys.me, { ...me, sessionId: "other" });
    await expect(pending).rejects.toThrow();
    for (const patch of [{ sessionId: B }, { lastSeq: 1601 }, { items: [row(16)] }]) {
      get
        .mockResolvedValueOnce(page)
        .mockResolvedValueOnce({ ...page, items: [row(1)], matchSeq: null, ...patch });
      await fetchWorkTranscript(qc, A, { match: cursor });
      await expect(fetchWorkTranscript(qc, A, "before")).rejects.toThrow();
    }
    qc.clear();
  });
});
