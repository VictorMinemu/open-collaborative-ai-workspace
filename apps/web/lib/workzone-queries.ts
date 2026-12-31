"use client";

import {
  ApprovePairingRequest,
  AssignPreview,
  AssignWorkSessionResult,
  type CreatePromptRequest,
  type CreateWorkSessionRequest,
  CreateWorkSessionResult,
  DenyPairingRequest,
  DeviceList,
  EventTypes,
  MeResponse,
  normalizeUserCode,
  Ok,
  PairingRequestView,
  ProjectList,
  type ResolveApprovalRequest,
  RuntimeControls,
  type RuntimeId,
  type ScratchConvertRequest,
  SessionCommandResult,
  SessionControls,
  type SessionSettingsPatch,
  type SwitchSessionRuntimeRequest,
  topic,
  type UpdateDeviceRequest,
  type UpdatePromptRequest,
  type UpdateWorkZoneUserPreferencesRequest,
  WorkApproval,
  type WorkAssistantPrefix,
  WorkCheckoutConflict,
  WorkCheckoutDecision,
  type WorkHistoryHit,
  WorkHistoryPage,
  WorkPermissionDenied,
  WorkProjectCreation,
  WorkPrompt,
  WorkSession,
  WorkSessionAccessChanged,
  WorkSessionDetail,
  WorkSessionDiff,
  WorkSessionList,
  WorkSessionRemovedEvent,
  WorkTranscriptPage,
  WorkZoneUserPreferences,
} from "@ocw/contracts";
import type { ConnectionStatus, TopicFrame } from "@ocw/realtime-client";
import {
  type Query,
  type QueryClient,
  skipToken,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { hostAvailable } from "@/components/work-zone/meta";
import { ApiRequestError, api, isApiError } from "./api";
import { takeFirstPromptDraft, useFirstPromptDraft } from "./first-prompt-draft";
import type { TranscriptRead } from "./live-answers";
import { queryKeys, signedInMe, useMe } from "./queries";
import { useRealtimeStatus, useTopic } from "./realtime";
import { oncePerClient, refreshAfterReplay } from "./replay-refresh";
import { clearHeldPrompts, undelivered } from "./work-outbox";
import { needsWorkNotice, WORK_DENIED } from "./work-session-rights";

export const wzKeys = {
  history: ["wz", "history"] as const,
  devices: ["wz", "devices"] as const,
  projects: ["wz", "projects"] as const,
  sessions: ["wz", "sessions"] as const,
  session: (id: string) => ["wz", "session", id] as const,
  diff: (id: string) => ["wz", "diff", id] as const,
  controls: (id: string) => ["wz", "controls", id] as const,
  runtimeControls: (deviceId: string, runtime: RuntimeId, folderId?: string) =>
    ["wz", "controls", "runtime", deviceId, runtime, ...(folderId ? [folderId] : [])] as const,
  /** The member's own start preference (07.13.1.1.3, ADR-0050). */
  preferences: ["wz", "preferences"] as const,
};

// ---- devices & projects ----

/** Keep the established invalidation prefix. A second login must perform its own read. */
export const deviceListKey = (organization: string, user: string, session: string) =>
  [...wzKeys.devices, organization, user, session] as const;

function deviceKey(me: MeResponse | null) {
  return me?.organization?.id && me.user?.id && me.sessionId
    ? deviceListKey(me.organization.id, me.user.id, me.sessionId)
    : null;
}

function currentDeviceKey(qc: QueryClient) {
  const state = qc.getQueryState<MeResponse>(queryKeys.me);
  return deviceKey(state ? signedInMe(state) : null);
}

function sameDeviceViewer(qc: QueryClient, key: ReturnType<typeof deviceKey>) {
  const live = currentDeviceKey(qc);
  return !!key && !!live && key.every((part, i) => part === live[i]);
}

const refusedRead = (error: unknown) => [401, 403, 404].some((status) => isApiError(error, status));

// An access change may have shortened these lists. Their rows stay on screen, without actions, only until the
// replacement read: a device going offline must never look like a page reload, and a lost grant must never linger.
const unconfirmed = new WeakSet<Query>();

/** Reads a list whose rows may be on screen. A refusal clears them, and so does any failure after an access change. */
async function readList<T>(
  qc: QueryClient,
  queryKey: readonly unknown[],
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  const query = qc.getQueryCache().find({ queryKey, exact: true });
  try {
    const list = await read();
    if (query && !signal.aborted) unconfirmed.delete(query);
    return list;
  } catch (error) {
    if (query && !signal.aborted && (refusedRead(error) || unconfirmed.has(query)))
      query.setState({ data: undefined, dataUpdatedAt: 0, status: "pending" });
    throw error;
  }
}

export function useViewerDevices(qc: QueryClient) {
  const me = signedInMe(
    useQuery(
      {
        queryKey: queryKeys.me,
        enabled: false,
        queryFn: ({ signal }) => api.get("/api/v1/me", { schema: MeResponse, signal }),
      },
      qc,
    ),
  );
  const key = deviceKey(me);
  const queryKey = key ?? [...wzKeys.devices, "unavailable"];
  return useQuery(
    {
      queryKey,
      enabled: key !== null,
      queryFn: ({ signal }) =>
        readList(qc, queryKey, signal, async () => {
          const list = await api.get("/api/v1/devices", { schema: DeviceList, signal });
          if (signal.aborted || !sameDeviceViewer(qc, key)) throw new Error("Device list unavailable");
          return list;
        }),
      select: (d) => (key ? d.devices : undefined),
      gcTime: 0,
      staleTime: 0,
      retry: false,
    },
    qc,
  );
}

/**
 * The devices the viewer may use. `folders` adds the ones where only some folders are shared with them (ADR-0127), for
 * the screens that start or show work in those folders; anything about a whole device never offers them.
 */
export function useDevices(opts: { folders?: boolean } = {}) {
  const list = useViewerDevices(useQueryClient());
  const { data } = list;
  const shown = useMemo(
    () => (opts.folders || !data ? data : data.filter((d) => !d.projectsOnly)),
    [data, opts.folders],
  );
  return { ...list, data: shown };
}

// A permission event can arrive during the first GET, with no previous data to invalidate.
// Abort it immediately. Only the active observers need one new read after a replay burst.
const pendingViewerReads = new WeakMap<QueryClient, Set<Query>>();
function scheduleViewerRead(qc: QueryClient, query: Query) {
  if (!query.isActive()) return;
  let pending = pendingViewerReads.get(qc);
  if (!pending) {
    pending = new Set();
    pendingViewerReads.set(qc, pending);
    queueMicrotask(() => {
      const reads = pendingViewerReads.get(qc);
      pendingViewerReads.delete(qc);
      if (reads)
        void qc.refetchQueries({
          type: "active",
          predicate: (q) => reads.has(q) && q.state.fetchStatus === "idle",
        });
    });
  }
  pending.add(query);
}

export function resetDeviceViews(qc: QueryClient, scope: "all" | "sessions" = "all") {
  for (const query of qc.getQueryCache().findAll({ queryKey: wzKeys.devices })) {
    const key = query.queryKey;
    const list = qc.getQueryData<DeviceList>(key);
    if (scope === "sessions" && list) {
      void qc.cancelQueries({ queryKey: key, exact: true });
      qc.setQueryData<DeviceList>(key, {
        devices: list.devices.map(
          ({ activeSessions: _sessions, activeSessionCount: _count, ...device }) => device,
        ),
      });
    } else {
      query.reset();
    }
    // Clear obsolete values immediately, then group reads across browser tasks.
    // A replacement sign-in or a new observer must never run the previous read.
    refreshAfterReplay(qc, { queryKey: key, exact: true });
  }
}

/**
 * Reads the session and device lists again with the current rows on screen. `confirm`: access may have changed, so the
 * rows lose their actions now and leave if the read fails.
 */
function refreshWorkLists(qc: QueryClient, confirm = false) {
  const viewer = currentCheckoutViewer(qc);
  if (confirm) {
    withdrawRowActions(qc);
    for (const queryKey of [wzKeys.sessions, wzKeys.devices]) {
      for (const query of qc.getQueryCache().findAll({ queryKey })) {
        if (query.isActive()) unconfirmed.add(query);
        else query.reset();
      }
    }
    resetDeviceViews(qc, "sessions");
  } else refreshAfterReplay(qc, { queryKey: wzKeys.devices });
  // A `user:` frame patches this list in the same burst and clears its invalidation. It never replaces the read.
  refreshAfterReplay(
    qc,
    { queryKey: wzKeys.sessions, exact: true },
    () => viewer === currentCheckoutViewer(qc),
  );
}

/** Detail otherwise has infinite freshness. Enter through the regular audited GET once. */
export function prepareDeviceSession(qc: QueryClient, id: string) {
  const queryKey = wzKeys.session(id);
  qc.removeQueries({ queryKey, exact: true, type: "inactive" });
  void qc.resetQueries({ queryKey, exact: true, type: "active" });
}

export function useProjects() {
  return useQuery({
    queryKey: wzKeys.projects,
    queryFn: ({ signal }) => api.get("/api/v1/projects", { schema: ProjectList, signal }),
    select: (d) => d.projects,
  });
}

/** The same cached response as useProjects, with the private reservation limits and eligible servers. */
export function useScratchBlock() {
  return useQuery({
    queryKey: wzKeys.projects,
    queryFn: ({ signal }) => api.get("/api/v1/projects", { schema: ProjectList, signal }),
    select: (d) => d.scratch,
  });
}

export function useConvertScratch(id: string) {
  return useMutation({
    mutationFn: (body: ScratchConvertRequest) =>
      api.post(`/api/v1/work-sessions/${id}/convert`, { body, schema: WorkProjectCreation }),
  });
}

/** Keep pairing codes and proofs out of the query and mutation caches. The response and the
 * one-use decision live only in the open dialog and are bound to the original sign-in. */
export async function requestPairingReview(qc: QueryClient, code: string, signal: AbortSignal) {
  const key = currentDeviceKey(qc);
  const userCode = normalizeUserCode(code);
  const current = () => !signal.aborted && sameDeviceViewer(qc, key);
  function stale(): never {
    throw new ApiRequestError(404, "pairing_not_found", "Pairing unavailable");
  }
  if (!key || !userCode || !current()) return stale();
  const request = PairingRequestView.parse(
    await api.post("/api/v1/devices/pairings/lookup", {
      body: { userCode },
      schema: PairingRequestView,
      signal,
    }),
  );
  const { review } = request;
  const live = (time: number) => current() && Date.parse(request.expiresAt) > time;
  if (!live(Date.now()) || normalizeUserCode(request.userCode) !== userCode) return stale();
  if (review) {
    if (
      review.ownerUserId !== key[3] ||
      review.organizationId !== key[2] ||
      review.machine.name !== request.name ||
      review.machine.platform !== request.platform ||
      review.machine.runtimeVersion !== request.runtimeVersion
    )
      return stale();
    Object.freeze(review.machine);
    Object.freeze(review);
  }
  Object.freeze(request);
  // The scoped list provides an additional live owner and target check. Key state and generation
  // are deliberately private. The API reconstructs that part under lock on every decision.
  const available = (time: number) => {
    if (!live(time)) return false;
    if (!review || review.intent === "new") return true;
    const list = qc.getQueryState<DeviceList>(key);
    return (
      !list?.error &&
      !!list?.data?.devices.some(
        (d) =>
          !d.revokedAt &&
          d.id === review.deviceId &&
          d.ownerUserId === review.ownerUserId &&
          d.name === review.targetName,
      )
    );
  };
  let used = false;
  async function decide(action: "approve" | "deny", name?: string) {
    if (used || !available(Date.now())) return stale();
    used = true;
    const body = { userCode, ...(review ? { review } : {}) };
    if (action === "approve") {
      await api.post("/api/v1/devices/pairings/approve", {
        body: ApprovePairingRequest.parse({ ...body, name: name?.trim() }),
        schema: Ok,
        signal,
      });
    } else {
      await api.post("/api/v1/devices/pairings/deny", {
        body: DenyPairingRequest.parse(body),
        schema: Ok,
        signal,
      });
    }
    if (!key || !current()) return stale();
    void qc.invalidateQueries({ queryKey: key, exact: true });
  }
  return { request, available, decide };
}
type Review = Awaited<ReturnType<typeof requestPairingReview>>;

/** A close, retry, permission change or sign-out aborts both the lookup and a pending response. */
export function usePairingLookup(code: string | null) {
  const qc = useQueryClient();
  const [state, setState] = useState<{ code: string; data?: Review; error?: ApiRequestError } | null>(null);
  useEffect(() => {
    setState(null);
    if (!code) return;
    const controller = new AbortController();
    void requestPairingReview(qc, code, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ code, data });
      },
      (err) => {
        if (!controller.signal.aborted)
          setState({
            code,
            error: new ApiRequestError(
              isApiError(err) ? err.status : 400,
              "pairing_failed",
              "Pairing unavailable",
            ),
          });
      },
    );
    return () => controller.abort();
  }, [qc, code]);
  return state?.code === code ? state : null;
}

export function useUpdateDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateDeviceRequest & { id: string }) =>
      api.patch(`/api/v1/devices/${id}`, { body, schema: Ok }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: wzKeys.projects }),
        qc.invalidateQueries({ queryKey: wzKeys.devices }),
      ]),
  });
}

/** The fixed sentences of the New projects switch (07.22-19, UI-SPEC § 6). */
export const DEVICE_PROJECT_CREATE_TOASTS = {
  on: (device: string) => `Members can create projects on ${device}`,
  off: (device: string) => `Project creation is off on ${device}`,
  failed: "Couldn't change this setting. Try again.",
} as const;

export type SetDeviceProjectCreateVariables = { id: string; name: string; enabled: boolean };

/**
 * 07.22-19 (D-04, R1): "Members can create projects here" on one device. One `PATCH /devices/:id` carrying only
 * `projectCreateEnabled` (a switch-only body is what a Work Zone admin may send on someone else's device; the API
 * decides). Optimistic: the cached device flips at once and reverts on a refusal, with the fixed toasts.
 */
export function setDeviceProjectCreateMutation(qc: QueryClient) {
  return {
    mutationFn: ({ id, enabled }: SetDeviceProjectCreateVariables) =>
      api.patch(`/api/v1/devices/${id}`, {
        body: { projectCreateEnabled: enabled } satisfies UpdateDeviceRequest,
        schema: Ok,
      }),
    onMutate: async ({ id, enabled }: SetDeviceProjectCreateVariables) => {
      const key = currentDeviceKey(qc);
      if (!key) throw new Error("Device list unavailable");
      await qc.cancelQueries({ queryKey: key, exact: true });
      if (!sameDeviceViewer(qc, key)) throw new Error("Device list unavailable");
      const previous = qc.getQueryData<DeviceList>(key);
      let optimistic: DeviceList | undefined;
      if (previous) {
        optimistic = qc.setQueryData<DeviceList>(key, {
          ...previous,
          devices: previous.devices.map((d) =>
            d.id === id && d.projectCreate ? { ...d, projectCreate: { ...d.projectCreate, enabled } } : d,
          ),
        });
      }
      return { key, previous, optimistic };
    },
    onError: (
      _err: unknown,
      _vars: SetDeviceProjectCreateVariables,
      ctx:
        | {
            key: NonNullable<ReturnType<typeof deviceKey>>;
            previous: DeviceList | undefined;
            optimistic: DeviceList | undefined;
          }
        | undefined,
    ) => {
      if (
        ctx?.previous &&
        ctx.optimistic &&
        sameDeviceViewer(qc, ctx.key) &&
        qc.getQueryData(ctx.key) === ctx.optimistic
      )
        qc.setQueryData(ctx.key, ctx.previous);
      toast.error(DEVICE_PROJECT_CREATE_TOASTS.failed);
    },
    onSuccess: (_ok: Ok, { name, enabled }: SetDeviceProjectCreateVariables) => {
      toast.success(enabled ? DEVICE_PROJECT_CREATE_TOASTS.on(name) : DEVICE_PROJECT_CREATE_TOASTS.off(name));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: wzKeys.devices }),
  };
}

export function useSetDeviceProjectCreate() {
  const qc = useQueryClient();
  return useMutation(setDeviceProjectCreateMutation(qc));
}

export function useRevokeDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/v1/devices/${id}`, { schema: Ok }),
    onError: (error) => {
      if (isApiError(error, 401) || isApiError(error, 403) || isApiError(error, 404)) resetDeviceViews(qc);
    },
    onSuccess: () => {
      resetDeviceViews(qc);
      void qc.invalidateQueries({ queryKey: wzKeys.projects });
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  });
}

// ---- sessions ----

export function workSessionsOptions(qc: QueryClient) {
  return {
    queryKey: wzKeys.sessions,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      readList(qc, wzKeys.sessions, signal, () =>
        api.get("/api/v1/work-sessions", { schema: WorkSessionList, signal }),
      ),
  };
}

/** The settle a person just asked for and the API has not answered yet, per session (the last press wins). */
function usePendingSettles(): Map<string, { settled: boolean; at: string }> {
  const pending = useMutationState({
    filters: {
      status: "pending",
      predicate: ({ options: { mutationKey: key } }) => key?.[1] === "session" && key[3] === "settle",
    },
    select: ({ options, state }) => ({
      id: options.mutationKey?.[2] as string,
      settled: state.variables as boolean,
      at: new Date(state.submittedAt).toISOString(),
    }),
  });
  return new Map(pending.map(({ id, ...settle }) => [id, settle]));
}

/**
 * The session list. A pending settle or reopen is drawn over it, never written into it: the row moves at once, no
 * older list or frame can bring it back meanwhile, and a refusal leaves it exactly where it was.
 */
export function useWorkSessions() {
  const settles = usePendingSettles();
  return useQuery({
    ...workSessionsOptions(useQueryClient()),
    select: (d) =>
      d.sessions.map((session) => {
        const s = withoutCheckout(session);
        const settle = settles.get(s.id);
        return settle ? { ...s, settledAt: settle.settled ? settle.at : null, updatedAt: settle.at } : s;
      }),
  });
}

/** Only a detail GET can populate the decision. Shared snapshots and lists never carry it forward. */
export function withoutSessionDiff(session: WorkSession): WorkSession {
  return { ...session, branch: null, diffStat: null };
}

/** Keep the live conversation while the next viewer decision is in flight. */
export function withoutSessionRights(session: WorkSession): WorkSession {
  const { attention: _attention, ...safe } = withoutSessionDiff(withoutCheckout(session));
  return { ...safe, viewerCan: [], canRename: false, canArchive: false, pendingApprovals: 0 };
}

/** The row stays where it is, with nothing to act on. */
function withoutRowActions(session: WorkSession): WorkSession {
  return { ...withoutCheckout(session), viewerCan: [], canRename: false, canArchive: false };
}

function withdrawRowActions(qc: QueryClient) {
  const queryKey = wzKeys.sessions;
  void qc.cancelQueries({ queryKey, exact: true });
  qc.setQueryData<WorkSessionList>(
    queryKey,
    (old) => old && { ...old, sessions: old.sessions.map(withoutRowActions) },
  );
}

function clearSessionListRow(qc: QueryClient, id: string, mode: "refresh" | "removed" | "diff" | "offline") {
  const key = wzKeys.sessions;
  const query = qc.getQueryCache().find({ queryKey: key, exact: true });
  if (!query) return;
  void qc.cancelQueries({ queryKey: key, exact: true });
  qc.setQueryData<WorkSessionList>(
    key,
    (old) =>
      old && {
        ...old,
        sessions: old.sessions.flatMap((item) => {
          if (item.id !== id) return [item];
          if (mode === "removed") return [];
          if (mode === "offline") return [withoutRowActions(item)];
          if (mode !== "diff") return [withoutSessionRights(item)];
          return [
            {
              ...withoutSessionDiff(item),
              viewerCan: item.viewerCan?.filter((p) => p !== "work_session.diff_view"),
            },
          ];
        }),
      },
  );
  if (mode === "refresh" || mode === "diff") scheduleViewerRead(qc, query);
}

function withoutCheckout(session: WorkSession): WorkSession {
  if (!session.checkoutConflict) return session;
  const { checkoutConflict: _choice, ...plain } = session;
  return plain;
}

type SessionRead = TranscriptRead & {
  checkoutReader?: { viewer: string; owner: string };
  /** UI intent only. The matching detail must grant access before displaying any changes. */
  checkingChanges?: true;
  /** Only the connection failed: nothing says that this viewer lost any right. */
  interrupted?: true;
};

export function checkoutViewer(me: MeResponse | null) {
  const key = deviceKey(me);
  return key ? JSON.stringify(key) : null;
}

export function currentCheckoutViewer(qc: QueryClient) {
  const state = qc.getQueryState<MeResponse>(queryKeys.me);
  return checkoutViewer(state ? signedInMe(state) : null);
}

/** A session uses one generation per signed-in reader. A login can change twice
 * without a sign-out screen, so equality with the original account is not enough. */
export interface WorkSessionScope {
  id: string;
  viewer: string | null;
  generation: number;
  login: number;
  signal: AbortSignal;
  current(): boolean;
}

interface SessionAccess {
  viewer: string | null;
  generation: number;
  login: number;
  active: Map<string, { scope: WorkSessionScope; controller: AbortController }>;
}

const accessByClient = new WeakMap<QueryClient, SessionAccess>();

function retireScope(access: SessionAccess, id: string, reason: "refresh" | "removed" | "viewer") {
  const entry = access.active.get(id);
  if (!entry) return;
  access.active.delete(id);
  entry.controller.abort(reason);
}

function sessionAccess(qc: QueryClient) {
  const existing = accessByClient.get(qc);
  if (existing) return existing;
  const access: SessionAccess = {
    viewer: currentCheckoutViewer(qc),
    generation: 0,
    login: 0,
    active: new Map(),
  };
  accessByClient.set(qc, access);
  const cache = qc.getQueryCache();
  const failed = new WeakMap<Query, number>();
  // The listener has the same lifetime as this cache. No component needs a
  // second realtime subscription, and dormant details are covered as well.
  cache.subscribe((event) => {
    if (event.type !== "updated" && event.type !== "removed") return;
    const key = event.query.queryKey;
    // The query reports an error only after exhausting its retries. Preserve
    // the mounted conversation, but withdraw every decision and selection
    // before the next user action. A definitive refusal already removed data.
    if (key[0] === "wz" && key[1] === "session" && key.length === 3 && typeof key[2] === "string") {
      const id = key[2];
      if (event.type === "removed") retireScope(access, id, "refresh");
      else if (event.action.type === "error" && event.query.state.data && event.query.isActive()) {
        failed.set(event.query, access.login);
        resetSessionRights(qc, id, "refresh", "failed");
      } else if (
        event.action.type === "success" &&
        !event.action.manual &&
        failed.get(event.query) === access.login
      ) {
        // A retry can keep existing observers mounted. Read their withdrawn
        // controls only after this login has confirmed access again.
        failed.delete(event.query);
        for (const queryKey of [wzKeys.sessions, ...sessionDependents(id)]) {
          for (const query of cache.findAll({ queryKey })) scheduleViewerRead(qc, query);
        }
      }
      return;
    }
    if (key.length !== 1 || key[0] !== queryKeys.me[0]) return;
    const viewer = currentCheckoutViewer(qc);
    if (viewer === access.viewer) return;
    access.viewer = viewer;
    access.login++;
    for (const id of [...access.active.keys()]) retireScope(access, id, "viewer");
    pendingViewerReads.delete(qc);
    pendingNotices.delete(qc);
    deciding.delete(qc);
    useFirstPromptDraft.setState({ drafts: {} });
    if (viewer) clearHeldPrompts();
    clearSessionMutations(qc);
    for (const query of cache.getAll()) {
      const [area, kind] = query.queryKey;
      if (area !== "wz" && !(area === "work-memory" && kind === "session")) continue;
      query.reset();
      if (!query.getObserversCount()) cache.remove(query);
      else if (viewer && (kind === "sessions" || kind === "projects")) scheduleViewerRead(qc, query);
    }
  });
  return access;
}

export function workSessionScope(qc: QueryClient, id: string): WorkSessionScope {
  const access = sessionAccess(qc);
  const active = access.active.get(id);
  if (active) return active.scope;
  const controller = new AbortController();
  const { viewer } = access;
  const scope = {
    id,
    viewer,
    login: access.login,
    generation: ++access.generation,
    signal: controller.signal,
    current: () => !controller.signal.aborted && viewer === currentCheckoutViewer(qc),
  };
  access.active.set(id, { scope, controller });
  return scope;
}

/** Panel reads and transient controls can use the same cancellation signal as
 * the active view, including in the gap before the next React commit. */
export function useWorkSessionScope(id: string) {
  const qc = useQueryClient();
  const read = useCallback(() => workSessionScope(qc, id), [qc, id]);
  const { signal } = read();
  const subscribe = useCallback(
    (notify: () => void) => {
      signal.addEventListener("abort", notify, { once: true });
      return () => signal.removeEventListener("abort", notify);
    },
    [signal],
  );
  return useSyncExternalStore(subscribe, read, read);
}

// History never appears in the route, query keys, persistent state or background refreshes.
// A disabled observer displays only the result of explicit requests from this login.
const historyKey = (viewer: string | null, id?: string) =>
  [...wzKeys.history, viewer, id ?? "search"] as const;

function clearHistory(qc: QueryClient, id?: string) {
  for (const query of qc.getQueryCache().findAll({ queryKey: wzKeys.history })) {
    const target = query.queryKey[3];
    if (id && target !== "search" && target !== id) continue;
    query.reset();
    if (!query.getObserversCount()) qc.removeQueries({ queryKey: query.queryKey, exact: true });
  }
}

function requireHistoryViewer(qc: QueryClient, viewer: string | null, signal?: AbortSignal) {
  if (!viewer || signal?.aborted || viewer !== currentCheckoutViewer(qc))
    throw new Error("History unavailable");
}

export async function fetchWorkHistory(qc: QueryClient, q: string, more = false) {
  const viewer = currentCheckoutViewer(qc);
  requireHistoryViewer(qc, viewer);
  const queryKey = historyKey(viewer);
  const previous = more ? qc.getQueryData<WorkHistoryPage>(queryKey) : undefined;
  if (more && !previous?.nextCursor) throw new Error("History unavailable");
  if (!more) clearHistory(qc, "search");
  return qc.fetchQuery({
    queryKey,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    networkMode: "always",
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ q });
      if (previous?.nextCursor) params.set("cursor", previous.nextCursor);
      const page = await api.get(`/api/v1/work-sessions/history?${params}`, {
        schema: WorkHistoryPage,
        signal,
      });
      requireHistoryViewer(qc, viewer, signal);
      return previous ? { ...page, items: [...previous.items, ...page.items] } : page;
    },
  });
}

type HistoryStep = "before" | "after" | { match: string };

export async function fetchWorkTranscript(qc: QueryClient, id: string, step: HistoryStep) {
  const viewer = currentCheckoutViewer(qc);
  requireHistoryViewer(qc, viewer);
  const queryKey = historyKey(viewer, id);
  const previous = typeof step === "string" ? qc.getQueryData<WorkTranscriptPage>(queryKey) : undefined;
  const direction = typeof step === "string" ? step : "before";
  const cursor = typeof step === "string" ? previous?.[direction] : step.match;
  if (!cursor) throw new Error("History unavailable");
  if (!previous) clearHistory(qc);
  return qc.fetchQuery({
    queryKey,
    retry: false,
    // Opening a result starts its read before the session route mounts.
    gcTime: 30_000,
    staleTime: 0,
    networkMode: "always",
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ [direction]: cursor });
      const page = await api.get(`/api/v1/work-sessions/${id}/transcript?${params}`, {
        schema: WorkTranscriptPage,
        signal,
      });
      requireHistoryViewer(qc, viewer, signal);
      if (
        page.sessionId !== id ||
        !page.items.length ||
        (previous
          ? page.lastSeq !== previous.lastSeq || page.matchSeq !== null
          : page.matchSeq !== page.items.at(-1)?.seq)
      )
        throw new Error("History unavailable");
      const first = direction === "before" ? page : previous;
      const last = direction === "before" ? previous : page;
      const items = [...(first?.items ?? []), ...(last?.items ?? [])];
      if (items.some(({ seq }, index) => seq > page.lastSeq || (index > 0 && items[index - 1]!.seq >= seq)))
        throw new Error("History unavailable");
      return {
        ...page,
        items,
        matchSeq: previous?.matchSeq ?? page.matchSeq,
        before: first ? first.before : page.before,
        after: last ? last.after : page.after,
      };
    },
  });
}

function useHistoryResult<T>(id?: string) {
  const qc = useQueryClient();
  const viewer = checkoutViewer(signedInMe(useMe({ enabled: false })));
  const result = useQuery<T>({ queryKey: historyKey(viewer, id), queryFn: skipToken, gcTime: 0 });
  useEffect(
    () => () => {
      // A strict-mode remount or another observer can still own the same read.
      queueMicrotask(() => {
        const key = historyKey(viewer, id);
        const query = qc.getQueryCache().find({ queryKey: key, exact: true });
        if (query && !query.getObserversCount()) qc.removeQueries({ queryKey: key, exact: true });
      });
    },
    [qc, viewer, id],
  );
  return {
    qc,
    viewer,
    pending: result.isFetching,
    error: result.isError,
    // A page that never arrived does not take away the ones on screen. A refusal does.
    data: result.isError && !undelivered(result.error) ? undefined : result.data,
  };
}

export function useWorkHistory() {
  const { qc, ...result } = useHistoryResult<WorkHistoryPage>();
  return {
    ...result,
    search: (q: string, more = false) => void fetchWorkHistory(qc, q, more).catch(() => {}),
    clear: () => clearHistory(qc, "search"),
    open: (hit: WorkHistoryHit) => {
      if (
        !result.viewer ||
        currentCheckoutViewer(qc) !== result.viewer ||
        !qc.getQueryData<WorkHistoryPage>(historyKey(result.viewer))?.items.includes(hit)
      )
        return false;
      void fetchWorkTranscript(qc, hit.sessionId, { match: hit.cursor }).catch(() => {});
      return true;
    },
  };
}

export function useWorkTranscript(id: string) {
  const { qc, ...result } = useHistoryResult<WorkTranscriptPage>(id);
  return {
    ...result,
    load: (direction: "before" | "after") => void fetchWorkTranscript(qc, id, direction).catch(() => {}),
    close: () => clearHistory(qc, id),
  };
}

function pendingCheckout(session: WorkSession, id: string) {
  return (
    session.id === id &&
    session.status === "provisioning" &&
    session.id !== session.projectId &&
    session.deviceOnline &&
    !session.worktree &&
    !session.folderStatus &&
    !session.scratch
  );
}

export function authorizedCheckout(detail: SessionRead | undefined, id: string, viewer: string | null) {
  const session = detail?.session;
  if (
    !session ||
    !pendingCheckout(session, id) ||
    !viewer ||
    detail.checkoutReader?.viewer !== viewer ||
    detail.checkoutReader.owner !== session.createdBy ||
    detail.viewerState === "left_project" ||
    !detail.viewerCan?.includes("work_session.prompt")
  )
    return null;
  return WorkCheckoutConflict.safeParse(session.checkoutConflict).data ?? null;
}

function clearCheckout(qc: QueryClient, id: string) {
  const queryKey = wzKeys.session(id);
  const detail = qc.getQueryData<SessionRead>(queryKey);
  if (!detail?.session?.checkoutConflict) return;
  const { checkoutReader: _reader, ...rest } = detail;
  qc.setQueryData<SessionRead>(queryKey, { ...rest, session: withoutCheckout(detail.session) });
}

/** Invalidate only pending starts. Session updates can announce contention but never supply an offer. */
export function resetCheckoutViews(
  qc: QueryClient,
  id: string | undefined,
  mode: "refresh" | "clear",
  notice?: WorkSession,
) {
  const matches = id ? { queryKey: wzKeys.session(id), exact: true } : { queryKey: ["wz", "session"] };
  for (const query of qc.getQueryCache().findAll(matches)) {
    const key = query.queryKey;
    const sessionId = key[2];
    if (typeof sessionId !== "string" || key.length !== 3) continue;
    const detail = qc.getQueryData<SessionRead>(key);
    if (detail && detail.session?.status !== "provisioning" && !detail.session?.checkoutConflict) continue;
    // The same pending start can emit an update after its detail is already visible.
    // Keep the authorized panel mounted and disable its actions during the fresh read.
    if (
      mode === "refresh" &&
      notice &&
      pendingCheckout(notice, sessionId) &&
      notice.createdBy === detail?.session.createdBy &&
      notice.projectId === detail.session.projectId &&
      notice.deviceId === detail.session.deviceId &&
      query.isActive() &&
      authorizedCheckout(detail, sessionId, currentCheckoutViewer(qc))
    ) {
      void qc.invalidateQueries({ queryKey: key, exact: true });
      continue;
    }
    void qc.cancelQueries({ queryKey: key, exact: true });
    clearCheckout(qc, sessionId);
    void qc.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    if (mode === "refresh") scheduleViewerRead(qc, query);
  }
}

export function workSessionOptions(qc: QueryClient, id: string) {
  return {
    queryKey: wzKeys.session(id),
    // A gap in provisional bytes can require a reset even when the committed cut is unchanged.
    structuralSharing: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<SessionRead> => {
      const scope = workSessionScope(qc, id);
      const viewer = scope.viewer;
      try {
        const read = async (cursor?: string) => {
          const path = `/api/v1/work-sessions/${id}${cursor ? `?checkpointCursor=${encodeURIComponent(cursor)}` : ""}`;
          const page = await api.get(path, { schema: WorkSessionDetail, signal });
          if (signal.aborted || !scope.current() || page.session.id !== id)
            throw new Error("Session unavailable");
          return page;
        };
        const first = await read();
        let detail: TranscriptRead = first;
        let page = first.assistantPrefixes;
        if (page?.nextCursor) {
          // Each page moves strictly backward within the original cut. Never install a
          // partial read or mix the viewer decisions and events from different pages.
          const pages: WorkAssistantPrefix[][] = [];
          const seen = new Set<string>();
          while (page?.nextCursor) {
            const before = page.items[0]?.firstSeq;
            if (!before || seen.has(page.nextCursor)) throw new Error("Invalid checkpoint cursor");
            seen.add(page.nextCursor);
            const older = await read(page.nextCursor);
            page = older.assistantPrefixes;
            if (
              older.lastSeq !== first.lastSeq ||
              !page?.items.length ||
              page.items.some((row) => row.lastSeq >= before)
            )
              throw new Error("Invalid checkpoint page");
            pages.push(page.items);
          }
          detail = { ...first, earlierPrefixes: pages.reverse().flat() };
        }
        if (!detail.session.checkoutConflict) return detail;
        if (viewer && detail.session.createdBy === qc.getQueryData<MeResponse>(queryKeys.me)?.user.id) {
          const bound = { ...detail, checkoutReader: { viewer, owner: detail.session.createdBy } };
          if (authorizedCheckout(bound, id, viewer)) return bound;
        }
        return { ...detail, session: withoutCheckout(detail.session) };
      } catch (error) {
        if (
          !signal.aborted &&
          scope.current() &&
          (isApiError(error, 401) || isApiError(error, 403) || isApiError(error, 404))
        ) {
          resetSessionRights(qc, id, "removed", "refused");
          resetDeviceViews(qc, "sessions");
        }
        throw error;
      }
    },
  };
}

export function useWorkSession(id: string, opts: { enabled?: boolean } = {}) {
  const qc = useQueryClient();
  return useQuery({
    ...workSessionOptions(qc, id),
    enabled: opts.enabled ?? true,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: (query) => (query.state.data?.session.status === "provisioning" ? "always" : true),
    refetchOnWindowFocus: (query) => {
      const data = query.state.data;
      return data && !data.rightsPending && (data.session.status === "provisioning" || data.sessionUsage)
        ? "always"
        : false;
    },
  });
}

/** Wait for the current viewer's replacement if a newer frame cancels this
 * GET. A cached or invalidated snapshot alone cannot confirm a lost reply. */
async function refreshedSession(qc: QueryClient, id: string, current: () => boolean) {
  const queryKey = wzKeys.session(id);
  const query = qc.getQueryCache().find<SessionRead>({ queryKey, exact: true });
  if (!query) return "denied" as const;
  const before = query.state.dataUpdateCount;
  let read = qc.fetchQuery({ ...workSessionOptions(qc, id), retry: false, staleTime: 0 });
  for (;;) {
    try {
      await read;
    } catch (cause) {
      if (query.state.fetchStatus !== "fetching" || query.promise === read) throw cause;
    }
    if (!current() || qc.getQueryState(queryKey) !== query.state) return "denied" as const;
    if (query.state.fetchStatus !== "fetching" || !query.promise || query.promise === read) break;
    read = query.promise;
  }
  const { data: detail, status, error: readError, fetchStatus, dataUpdateCount, isInvalidated } = query.state;
  if (status === "error") throw readError;
  if (!detail || fetchStatus !== "idle" || isInvalidated || dataUpdateCount <= before)
    return "unknown" as const;
  return detail;
}

const deciding = new WeakMap<QueryClient, Set<string>>();
type CheckoutResult = "accepted" | "cancelled" | "waiting" | "denied" | "unknown" | "pending";

/** Creation, uploads and first prompt have already happened. Never repeat them to reconcile a lost reply. */
export async function decideCheckout(
  qc: QueryClient,
  id: string,
  input: WorkCheckoutDecision,
): Promise<CheckoutResult> {
  const scope = workSessionScope(qc, id);
  const viewer = scope.viewer;
  const queryKey = wzKeys.session(id);
  const cached = qc.getQueryState<SessionRead>(queryKey);
  const offer = authorizedCheckout(cached?.data, id, viewer);
  const decision = WorkCheckoutDecision.safeParse(input).data;
  if (
    !decision ||
    !offer ||
    cached?.isInvalidated ||
    cached?.status !== "success" ||
    cached.fetchStatus !== "idle" ||
    decision.attemptId !== offer.attemptId ||
    !offer.choices.some((c) => c === decision.choice)
  )
    return "denied";
  const active = deciding.get(qc) ?? new Set<string>();
  if (active.has(id)) return "pending";
  deciding.set(qc, active);
  active.add(id);
  const current = () => {
    const session = qc.getQueryData<SessionRead>(queryKey)?.session;
    return scope.current() && session?.id === id && session.createdBy === cached.data?.session.createdBy;
  };
  const refresh = () => void qc.invalidateQueries({ queryKey: wzKeys.sessions });
  try {
    let result: WorkSession;
    try {
      result = await api.post(`/api/v1/work-sessions/${id}/checkout`, {
        body: decision,
        schema: WorkSession,
        signal: scope.signal,
      });
    } catch (error) {
      if (!current()) return "denied";
      await qc.cancelQueries({ queryKey, exact: true });
      if (!current()) return "denied";
      clearCheckout(qc, id);
      refresh();
      if (isApiError(error, 401) || isApiError(error, 403) || isApiError(error, 404)) return "denied";
      // Another window can consume the same offer. Ask for this viewer's current state once.
      try {
        const detail = await refreshedSession(qc, id, current);
        if (typeof detail === "string") return detail;
        if (detail.session.createdBy !== qc.getQueryData<MeResponse>(queryKeys.me)?.user.id) return "denied";
        if (authorizedCheckout(detail, id, viewer)) return "waiting";
        result = detail.session;
      } catch (readError) {
        return isApiError(readError, 401) || isApiError(readError, 403) || isApiError(readError, 404)
          ? "denied"
          : "unknown";
      }
      return decision.choice === "cancel" && result.status === "completed" && !result.worktree
        ? "cancelled"
        : "accepted";
    }
    if (
      !current() ||
      result.id !== id ||
      result.createdBy !== qc.getQueryData<MeResponse>(queryKeys.me)?.user.id
    )
      return "denied";
    clearCheckout(qc, id);
    refresh();
    void qc.invalidateQueries({ queryKey, exact: true });
    return decision.choice === "cancel" && result.status === "completed" ? "cancelled" : "accepted";
  } finally {
    active.delete(id);
  }
}

export function useCreateWorkSession() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: async (body: CreateWorkSessionRequest) => {
      const viewer = currentCheckoutViewer(qc);
      if (!viewer) throw new Error("Sign in to start a session.");
      const result = await api.post("/api/v1/work-sessions", { body, schema: CreateWorkSessionResult });
      if (currentCheckoutViewer(qc) !== viewer) throw new Error("This workspace changed.");
      return result;
    },
    onSuccess: (result) => {
      if ("id" in result) return refreshAfterStart(qc);
    },
  });
}

export function refreshAfterStart(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: wzKeys.projects });
  void qc.invalidateQueries({ queryKey: wzKeys.preferences });
  return qc.invalidateQueries({ queryKey: wzKeys.sessions });
}

/**
 * The member's own Work Zone start preference (07.13.1.1.3 D-01, D-04; ADR-0050): what the New session dialog opens
 * on. Read fresh on every open (`staleTime: 0`) so another client's change counts; by default a failed read is not
 * retried (the dialog opens on Supervised, no error). Settings › Work Zone passes `settingsPreferencesRetry`.
 */
export function useWorkZonePreferences(
  enabled = true,
  opts: { retry?: false | ((failureCount: number, error: Error) => boolean) } = {},
) {
  return useQuery({
    enabled,
    queryKey: wzKeys.preferences,
    queryFn: ({ signal }) =>
      api.get("/api/v1/me/work-zone-preferences", { schema: WorkZoneUserPreferences, signal }),
    staleTime: 0,
    retry: opts.retry ?? false,
  });
}

/** Settings › Work Zone (review IN-04): a transient failure is retried twice; a refusal (403, 404) never. */
export function settingsPreferencesRetry(failureCount: number, error: unknown): boolean {
  if (isApiError(error, 403) || isApiError(error, 404)) return false;
  return failureCount < 2;
}

/** Saves one or both editable keys (D-05); the cache takes the saved row. */
export function useSaveWorkZonePreferences() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateWorkZoneUserPreferencesRequest) =>
      api.put("/api/v1/me/work-zone-preferences", { body, schema: WorkZoneUserPreferences }),
    onSuccess: (saved) => qc.setQueryData(wzKeys.preferences, saved),
  });
}

/** Queues a prompt; `attachmentIds` are the session composer's uploaded images (06.1), in tray order. */
export type ActiveTurn = { expectedActivePromptId: string; expectedAttemptId: string };
export function activeTurn(prompts: readonly WorkPrompt[]): ActiveTurn | undefined {
  const active = prompts.filter((p) => p.status === "running" && !p.steeredInto);
  const row = active[0];
  return active.length === 1 && row?.attemptId
    ? { expectedActivePromptId: row.id, expectedAttemptId: row.attemptId }
    : undefined;
}

export type PromptIntent = CreatePromptRequest & { operationId: string };
/** An uncertain response may be retried, but never against a successor turn or a newer revision. */
export function preparePrompt(
  input: Omit<CreatePromptRequest, "operationId">,
  previous?: PromptIntent,
): PromptIntent {
  if (
    previous &&
    previous.body === input.body &&
    (previous.requestedMode ?? "queue") === (input.requestedMode ?? "queue") &&
    previous.hostFileRefs?.checkoutGeneration === input.hostFileRefs?.checkoutGeneration &&
    JSON.stringify(previous.hostFileRefs?.handles) === JSON.stringify(input.hostFileRefs?.handles) &&
    JSON.stringify(previous.learningInput) === JSON.stringify(input.learningInput) &&
    JSON.stringify(previous.attachmentIds ?? []) === JSON.stringify(input.attachmentIds ?? [])
  )
    return previous;
  return { ...input, operationId: crypto.randomUUID() };
}

export type QueueOperation = {
  id: string;
  operationId: string;
  expectedVersion: number;
  expectedQueueRevision: number;
};
const promptKey = (id: string) => [...wzKeys.session(id), "prompt"] as const;

function clearSessionMutations(qc: QueryClient, id?: string) {
  const cache = qc.getMutationCache();
  for (const mutation of cache.getAll()) {
    const [area, kind, key, session] = mutation.options.mutationKey ?? [];
    if (area !== "wz") continue;
    if ((kind === "session" && (!id || key === id)) || (kind === "follow" && (!id || session === id)))
      cache.remove(mutation);
  }
}

/** A restored grant can start a new action but cannot accept a reply from the old one. */
function sessionAction<Input, Output>(
  qc: QueryClient,
  id: string,
  action: string,
  send: (input: Input, signal: AbortSignal) => Promise<Output>,
  apply: (result: Output) => void | Promise<void>,
) {
  const scope = workSessionScope(qc, id);
  return {
    mutationKey: [...wzKeys.session(id), action, scope.generation],
    gcTime: 0,
    networkMode: "always" as const,
    retry: false,
    mutationFn: async (input: Input) => {
      if (!scope.current() || qc.getQueryData<SessionRead>(wzKeys.session(id))?.rightsPending)
        throw new Error("Session unavailable");
      const result = await send(input, scope.signal);
      if (!scope.current()) throw new Error("Session unavailable");
      return result;
    },
    onSuccess: (result: Output) => {
      if (scope.current()) return apply(result);
    },
  };
}

// Retries reuse the intent object. Give each pending send its own cancellation target.
const claimedMutations = new WeakSet<object>();

function sessionMutation<Input, Output>(
  qc: QueryClient,
  sessionId: string,
  send: (input: Input, signal: AbortSignal) => Promise<Output>,
) {
  const scope = workSessionScope(qc, sessionId);
  const mutationKey = [...promptKey(sessionId), scope.generation];
  const refresh = () => {
    if (scope.current()) void qc.invalidateQueries({ queryKey: wzKeys.session(sessionId), exact: true });
  };
  return {
    mutationKey,
    // Never park a write for automatic delivery on reconnect. The caller owns the intent.
    networkMode: "always" as const,
    retry: false,
    gcTime: 0,
    mutationFn: async (input: Input) => {
      if (!scope.current() || qc.getQueryData<SessionRead>(wzKeys.session(sessionId))?.rightsPending)
        throw new Error("Session unavailable");
      const cache = qc.getMutationCache();
      const current = cache.find({
        mutationKey,
        status: "pending",
        predicate: (m) => m.state.variables === input && !claimedMutations.has(m),
      });
      if (!current) throw new Error("Session unavailable");
      claimedMutations.add(current);
      const controller = new AbortController();
      // Logout clears the mutation cache. A read revocation removes just this session's intents.
      const unsubscribe = cache.subscribe((event) => {
        if (event.type === "removed" && event.mutation === current) controller.abort();
      });
      try {
        const result = await send(input, AbortSignal.any([controller.signal, scope.signal]));
        if (controller.signal.aborted || !scope.current()) throw new Error("Session unavailable");
        return result;
      } finally {
        unsubscribe();
      }
    },
    onSuccess: refresh,
    onError: (error: unknown) => {
      if (isApiError(error, 409) || isApiError(error, 403) || isApiError(error, 404)) refresh();
    },
  };
}
/** A selection is bound to one live checkout, not just a URL or a project. */
export function promptFileCheckout(detail: SessionRead | undefined, session: WorkSession | undefined) {
  if (
    !session ||
    !detail ||
    detail.rightsPending ||
    detail.viewerState === "left_project" ||
    detail.session.id !== session.id ||
    detail.session.deviceId !== session.deviceId ||
    detail.session.projectId !== session.projectId ||
    session.status === "archived" ||
    !hostAvailable(session) ||
    !hostAvailable(detail.session) ||
    !detail.viewerCan?.includes("work_session.prompt") ||
    !detail.fileAccess?.sessionFiles ||
    !detail.fileAccess.promptFileRefs
  )
    return;
  return detail.fileAccess.checkoutGeneration;
}

export function queuePromptOptions(qc: QueryClient, sessionId: string) {
  return sessionMutation(qc, sessionId, async (body: PromptIntent, signal) => {
    if (body.hostFileRefs) {
      const detail = qc.getQueryData<SessionRead>(wzKeys.session(sessionId));
      if (
        !currentCheckoutViewer(qc) ||
        detail?.session.id !== sessionId ||
        promptFileCheckout(detail, detail.session) !== body.hostFileRefs.checkoutGeneration
      )
        throw new Error("Session unavailable");
    }
    return api.post(`/api/v1/work-sessions/${sessionId}/prompts`, { body, schema: WorkPrompt, signal });
  });
}

export function useQueuePrompt(sessionId: string) {
  return useMutation(queuePromptOptions(useQueryClient(), sessionId));
}

export function useUpdatePrompt(sessionId: string) {
  return useMutation(
    sessionMutation(
      useQueryClient(),
      sessionId,
      ({ id, ...body }: QueueOperation & UpdatePromptRequest, signal) =>
        api.patch(`/api/v1/work-sessions/${sessionId}/prompts/${id}`, { body, schema: Ok, signal }),
    ),
  );
}

/** Steer a queued row only at the revision that the viewer acted on. */
export function useSteerPrompt(sessionId: string) {
  return useMutation(
    sessionMutation(useQueryClient(), sessionId, ({ id, ...body }: QueueOperation, signal) =>
      api.post(`/api/v1/work-sessions/${sessionId}/prompts/${id}/steer`, {
        body,
        schema: WorkPrompt,
        signal,
      }),
    ),
  );
}

/** The turn on screen, or no turn: what waits to be sent. */
export type StopTarget = ActiveTurn | Record<string, never>;

export function interruptOptions(qc: QueryClient, sessionId: string) {
  return sessionMutation(qc, sessionId, (body: StopTarget, signal) =>
    api.post(`/api/v1/work-sessions/${sessionId}/interrupt`, { body, schema: Ok, signal }),
  );
}
/** ADR-0178: tries a waiting turn now instead of at the next check. */
export function useContinueSession(sessionId: string) {
  return useMutation(
    sessionMutation(useQueryClient(), sessionId, (_: void, signal) =>
      api.post(`/api/v1/work-sessions/${sessionId}/continue`, { schema: Ok, signal }),
    ),
  );
}
/** Stop while nothing runs: what waits is cancelled. */
export function useStopWaiting(sessionId: string) {
  return useMutation(
    sessionMutation(useQueryClient(), sessionId, (_: void, signal) =>
      api.post(`/api/v1/work-sessions/${sessionId}/interrupt`, { body: {}, schema: Ok, signal }),
    ),
  );
}
export function useInterrupt(sessionId: string) {
  return useMutation(interruptOptions(useQueryClient(), sessionId));
}

/** What the caller may pick in this session (catalog ∩ policy ∩ device ∩ grain), decided by the API (D-08). */
export function useSessionControls(sessionId: string) {
  return useQuery({
    queryKey: wzKeys.controls(sessionId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/work-sessions/${sessionId}/controls`, { schema: SessionControls, signal }),
    staleTime: 30_000,
  });
}

/**
 * What the caller may pick for a NEW session on `deviceId` with `runtime` (catalog ∩ policy ∩ device ∩ grain),
 * decided by the API (D-08, WZC-03). Disabled until both are known.
 */
export function useRuntimeControls(
  deviceId: string | null | undefined,
  runtime: RuntimeId,
  /** Someone else's folder: what the viewer may use there, which its own sharing may allow (ADR-0127). */
  sharedFolderId?: string,
) {
  return useQuery({
    enabled: !!deviceId,
    queryKey: wzKeys.runtimeControls(deviceId ?? "", runtime, sharedFolderId),
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/work-zone/controls?deviceId=${encodeURIComponent(deviceId ?? "")}&runtime=${encodeURIComponent(runtime)}${sharedFolderId ? `&projectId=${encodeURIComponent(sharedFolderId)}` : ""}`,
        { schema: RuntimeControls, signal },
      ),
    staleTime: 30_000,
  });
}

/** Change the session's settings; the device applies them before the next turn (D-07, D-14). */
export function useUpdateSessionSettings(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(
    sessionAction(
      qc,
      sessionId,
      "settings",
      (body: SessionSettingsPatch, signal) =>
        api.patch(`/api/v1/work-sessions/${sessionId}/settings`, { body, schema: WorkSession, signal }),
      () => {
        void qc.invalidateQueries({ queryKey: wzKeys.preferences });
        return qc.invalidateQueries({ queryKey: wzKeys.controls(sessionId) });
      },
    ),
  );
}

/** ADR-0158: continue the session on another agent of its device, or drop a waiting change by naming its own. */
export function useSwitchSessionRuntime(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(
    sessionAction(
      qc,
      sessionId,
      "runtime",
      (body: SwitchSessionRuntimeRequest, signal) =>
        api.put(`/api/v1/work-sessions/${sessionId}/runtime`, { body, schema: WorkSession, signal }),
      () => {
        void qc.invalidateQueries({ queryKey: wzKeys.session(sessionId), exact: true });
        return qc.invalidateQueries({ queryKey: wzKeys.controls(sessionId) });
      },
    ),
  );
}

/**
 * Run a `/command` typed in the composer (D-13, P-10): the API changes settings through the policy-checked path,
 * queues a passthrough command as a prompt, or refuses it with a notice. Never sent to the prompt queue raw.
 */
export function useSessionCommand(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(
    sessionAction(
      qc,
      sessionId,
      "command",
      (text: string, signal) =>
        api.post(`/api/v1/work-sessions/${sessionId}/commands`, {
          body: { text },
          schema: SessionCommandResult,
          signal,
        }),
      (result) => {
        if (result.kind !== "settings") return;
        void qc.invalidateQueries({ queryKey: wzKeys.controls(sessionId) });
        void qc.invalidateQueries({ queryKey: wzKeys.preferences });
      },
    ),
  );
}

export function approvalOptions(qc: QueryClient, sessionId: string) {
  return sessionMutation(qc, sessionId, ({ id, ...body }: ResolveApprovalRequest & { id: string }, signal) =>
    api.post(`/api/v1/work-sessions/${sessionId}/approvals/${id}`, { body, schema: WorkApproval, signal }),
  );
}

export function useResolveApproval(sessionId: string) {
  return useMutation(approvalOptions(useQueryClient(), sessionId));
}

export function archiveSessionOptions(qc: QueryClient, sessionId: string) {
  const scope = workSessionScope(qc, sessionId);
  const queryKey = wzKeys.session(sessionId);
  const sameLogin = () =>
    scope.login === sessionAccess(qc).login && scope.viewer === currentCheckoutViewer(qc);
  const watching = () => qc.getQueryCache().find({ queryKey, exact: true })?.isActive();

  return {
    // Archiving freezes files. Its access event can retire the request before the
    // response arrives. Keep only this observer through refreshes of the same login.
    mutationKey: [...queryKey, "archive", scope.login],
    gcTime: 0,
    networkMode: "always" as const,
    retry: false,
    mutationFn: async (_input: void) => {
      if (!scope.viewer || !scope.current() || qc.getQueryData<SessionRead>(queryKey)?.rightsPending)
        throw new Error("Session unavailable");
      try {
        await api.post(`/api/v1/work-sessions/${sessionId}/archive`, {
          body: {},
          schema: Ok,
          signal: scope.signal,
        });
        if (scope.current()) return "archived" as const;
      } catch (error) {
        if (scope.current()) throw error;
        if (error instanceof ApiRequestError && error.status > 0) throw new Error("Session unavailable");
      }

      // Never retry the write or trust a stale receipt. Join the replacement
      // detail read and report only the state the current viewer can confirm.
      if (
        scope.signal.reason !== "refresh" ||
        !sameLogin() ||
        !watching() ||
        qc.getQueryData<SessionRead>(queryKey)?.session.id !== sessionId
      )
        throw new Error("Session unavailable");
      // GET enforces read access separately from the optional actions in viewerCan.
      const reader = workSessionScope(qc, sessionId);
      const fresh = await refreshedSession(qc, sessionId, reader.current);
      if (
        typeof fresh === "string" ||
        !reader.current() ||
        !watching() ||
        fresh.rightsPending ||
        fresh.session.id !== sessionId ||
        fresh.session.status !== "archived"
      )
        throw new Error("Session unavailable");
      return "observed" as const;
    },
    onSuccess: () => {
      if (sameLogin()) void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  };
}

export function useArchiveSession(sessionId: string) {
  return useMutation(archiveSessionOptions(useQueryClient(), sessionId));
}

// ---- owner and title (07.13.1.1: Assign to me on servers, manual rename) ----

/**
 * What Assign to me would change for this viewer (`GET …/assign`, D-13, D-15): under the session's key, never kept
 * fresh (a queue or audience change since the last look must show), loaded only while the confirm dialog is open.
 */
export function assignPreviewOptions(sessionId: string, enabled: boolean) {
  return {
    queryKey: [...wzKeys.session(sessionId), "assign"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.get(`/api/v1/work-sessions/${sessionId}/assign`, { schema: AssignPreview, signal }),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  };
}

export function useAssignPreview(sessionId: string, enabled: boolean) {
  return useQuery(assignPreviewOptions(sessionId, enabled));
}

/**
 * Puts a session the API answered with into the session list (the newer copy wins, as with the `user:` frames). The
 * answer is the unshaped DTO (no `teamProject`, `teamProjectHidden` or `attention`), so the row keeps the per-viewer
 * fields it already has (07.13.1.1 WR-02): otherwise a team-project session would leave its group in the sidebar.
 */
function upsertListSession(qc: QueryClient, session: WorkSession): void {
  qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) => {
    const prev = old?.sessions.find((s) => s.id === session.id);
    const data = prev ? mergeSessionSnapshot(prev, session) : session;
    return applySessionFrame(old, { type: EventTypes.workSessionUpdated, data });
  });
}

/**
 * The take-over (`POST …/assign`, D-03, PD-02): the API decides and moves the owner. Its success refetches the session
 * detail (the per-viewer `viewerCan` and `assign` changed with the owner; a refetch rather than a cache write, so the
 * live view is re-seeded with every event since it loaded) and the list, which shows the new owner at once.
 */
export function assignSessionOptions(qc: QueryClient, sessionId: string) {
  return sessionAction<void, AssignWorkSessionResult>(
    qc,
    sessionId,
    "assign",
    (_, signal) =>
      api.post(`/api/v1/work-sessions/${sessionId}/assign`, {
        body: {},
        schema: AssignWorkSessionResult,
        signal,
      }),
    (result) => {
      upsertListSession(qc, result.session);
      void qc.invalidateQueries({ queryKey: wzKeys.session(sessionId), exact: true });
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  );
}

export function useAssignSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(assignSessionOptions(qc, sessionId));
}

/**
 * A person renames the session (`PATCH …/:id { title }`, D-06, D-14, PD-07): the API checks the title and the right
 * (`work_session.configure`) and stores it as typed. The answer goes into the list at once; every open view, the
 * renamer's included, takes the new title from its `ws:` stream. The view's REST snapshot is not rewritten: that would
 * re-seed the live view from the snapshot it loaded and drop the events received since.
 */
export function renameSessionOptions(qc: QueryClient, sessionId: string) {
  return sessionAction(
    qc,
    sessionId,
    "rename",
    (title: string, signal) =>
      api.patch(`/api/v1/work-sessions/${sessionId}`, { body: { title }, schema: WorkSession, signal }),
    (session) => upsertListSession(qc, session),
  );
}

export function useRenameSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(renameSessionOptions(qc, sessionId));
}

// ---- settle (07.13.1.1.2: the work is done; the session moves to Settled for every viewer) ----

/**
 * A person settles the session or moves it back to active (`POST …/settle` / `…/unsettle`, D-04, D-05): the API
 * decides with `work_session.configure` and answers the session. The row moves on the press (`useWorkSessions`); as with
 * a rename, the answer then goes into the list (the row keeps its per-viewer fields) and every open view takes `settledAt` from its `ws:` stream. Settling never stops a turn or archives.
 */
export function settleSessionOptions(qc: QueryClient, sessionId: string) {
  // Also replaces a read of the list that left before the change and would land after it.
  const refresh = () => qc.invalidateQueries({ queryKey: wzKeys.sessions });
  return {
    ...sessionAction(
      qc,
      sessionId,
      "settle",
      (settled: boolean, signal) =>
        api.post(`/api/v1/work-sessions/${sessionId}/${settled ? "settle" : "unsettle"}`, {
          body: {},
          schema: WorkSession,
          signal,
        }),
      (session) => {
        upsertListSession(qc, session);
        const read = refresh();
        const row = qc
          .getQueryData<WorkSessionList>(wzKeys.sessions)
          ?.sessions.find((s) => s.id === sessionId);
        // A newer copy disagrees with the answer: the row stays where the person put it until the list says who is right.
        if (row && !row.settledAt !== !session.settledAt) return read;
      },
    ),
    onError: () => void refresh(),
  };
}

/** `mutate(true)` settles, `mutate(false)` moves the session back to active. */
export function useSettleSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(settleSessionOptions(qc, sessionId));
}

/** The session prefix supports revocation. The suffix isolates the organization, user and particular sign-in. */
export function diffOptions(
  qc: QueryClient,
  sessionId: string,
  enabled: boolean,
  viewer = currentDeviceKey(qc),
) {
  const queryKey = [
    ...wzKeys.diff(sessionId),
    ...(viewer?.slice(wzKeys.devices.length) ?? ["unavailable"]),
  ] as const;
  return {
    queryKey,
    enabled: enabled && viewer !== null,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      // A failed refetch normally retains the previous result. A patch cannot survive a new authorization attempt.
      const query = qc.getQueryCache().find({ queryKey, exact: true });
      if (query?.state.data !== undefined)
        query.setState({ data: undefined, dataUpdatedAt: 0, status: "pending", error: null });
      const scope = workSessionScope(qc, sessionId);
      const current = () => !signal.aborted && scope.current() && sameDeviceViewer(qc, viewer);
      if (!current()) throw new Error("Changes unavailable");
      const diff = await api.get(`/api/v1/work-sessions/${sessionId}/diff`, {
        schema: WorkSessionDiff,
        signal,
      });
      if (!current()) throw new Error("Changes unavailable");
      return diff;
    },
    gcTime: 0,
    staleTime: 0,
    retry: false,
  };
}

/** A membership or policy event can leave the conversation readable. Cancel
 * the previous read synchronously, preserve the editor and get fresh rights
 * before a mounted panel can receive private output. A refused patch affects only its own grain. */
function clearGitDecisions(qc: QueryClient, mode: "clear" | "refresh" | "removed", id?: string) {
  resetDiffViews(qc, id, mode === "removed" ? "removed" : "clear");
  for (const query of qc.getQueryCache().findAll({ queryKey: id ? wzKeys.session(id) : ["wz", "session"] })) {
    const key = query.queryKey;
    if (key.length !== 3 || typeof key[2] !== "string") continue;
    const current = qc.getQueryData<SessionRead>(key);
    if (!current?.session || current.session.status === "provisioning" || current.session.checkoutConflict)
      continue;
    const match = { queryKey: key, exact: true };
    // An earlier access change may already have cleared every action. When a
    // late diff refusal cancels its replacement read, finish checking the other
    // rights. An offline session has no in-flight read to resume.
    const interrupted = current.rightsPending && query.state.fetchStatus === "fetching";
    void qc.cancelQueries(match);
    const retain = (permission: string) =>
      permission !== "work_session.diff_view" &&
      (id !== undefined || permission !== "work_session.terminal_view");
    qc.setQueryData<SessionRead>(key, {
      ...current,
      checkingChanges: mode === "refresh" ? true : undefined,
      viewerCan: current.viewerCan?.filter(retain),
      session: {
        ...withoutSessionDiff(current.session),
        viewerCan: current.session.viewerCan?.filter(retain),
      },
    });
    if (mode === "refresh") refreshAfterReplay(qc, match);
    else if (interrupted) scheduleViewerRead(qc, query);
  }
}

/** Drop both live and dormant patches immediately. Cancel before requesting any replacement. */
export function resetDiffViews(
  qc: QueryClient,
  sessionId?: string,
  action: "clear" | "refresh" | "removed" = "clear",
) {
  const queryKey = sessionId ? wzKeys.diff(sessionId) : ["wz", "diff"];
  for (const query of qc.getQueryCache().findAll({ queryKey })) {
    pendingViewerReads.get(qc)?.delete(query);
    query.reset();
    if (!query.getObserversCount()) {
      qc.removeQueries({ queryKey: query.queryKey, exact: true });
    } else if (action === "removed") {
      // Hide even an automatic summary while the stream's revocation is in flight.
      query.setState({
        status: "error",
        error: new ApiRequestError(404, "not_found", "Changes unavailable"),
      });
    } else if (action === "refresh") scheduleViewerRead(qc, query);
  }
}

export function useDiff(sessionId: string, enabled: boolean) {
  const qc = useQueryClient();
  const viewer = deviceKey(signedInMe(useMe({ enabled: false })));
  return useQuery(diffOptions(qc, sessionId, enabled, viewer));
}

/**
 * Applies a session frame from the member's own `user:` topic to the session list (Phase 07.9, D-08): the API sends a
 * session's DTO (`work_session.updated`) only to the people who may see it, and `work_session.removed { id }` to the
 * people an audience change removed. The browser applies what it was sent and never decides access: an archived
 * session leaves the list, an older copy never replaces a newer one (frames of two transactions may cross), and a
 * payload that does not parse (e.g. a redacted `{}`) is ignored. Pure, so the list sync is unit-tested.
 */
export function applySessionFrame(
  old: WorkSessionList | undefined,
  frame: { type: string; data: unknown },
): WorkSessionList | undefined {
  if (!old) return old;
  if (frame.type === EventTypes.workSessionRemoved) {
    const removed = WorkSessionRemovedEvent.safeParse(frame.data);
    if (!removed.success) return old;
    const sessions = old.sessions.filter((s) => s.id !== removed.data.id);
    return sessions.length === old.sessions.length ? old : { ...old, sessions };
  }
  if (frame.type !== EventTypes.workSessionUpdated) return old;
  const parsed = WorkSession.safeParse(frame.data);
  if (!parsed.success) return old;
  const next = withoutCheckout(parsed.data);
  const current = old.sessions.find((s) => s.id === next.id);
  if (current && current.updatedAt > next.updatedAt) return old;
  const others = old.sessions.filter((s) => s.id !== next.id);
  const sessions =
    next.status === "archived"
      ? others
      : [next, ...others].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { ...old, sessions };
}

/**
 * Merges a `ws:` `work_session.updated` snapshot into the session view's state (Phase 07.10, PD-03). The shared `ws:`
 * stream carries the viewer-neutral DTO, without the fields the API decides per viewer (the team project, whether it
 * is hidden, the viewer's attention), so those keep the values of the view's REST snapshot (or of a later shaped DTO):
 * the breadcrumb's project link and the "You left {project}" line survive every live update. A snapshot that carries
 * one of them wins: the team project and its `teamProjectHidden` flag travel as a pair (a shaped DTO omits the flag
 * when the project is named); `attention` on its own. Every other field always comes from `next`. Pure.
 */
export function mergeSessionSnapshot(prev: WorkSession, next: WorkSession): WorkSession {
  const out: WorkSession = { ...withoutSessionDiff(withoutCheckout(next)) };
  if (!("teamProject" in next) && !("teamProjectHidden" in next)) {
    if ("teamProject" in prev) out.teamProject = prev.teamProject;
    if ("teamProjectHidden" in prev) out.teamProjectHidden = prev.teamProjectHidden;
  }
  if (!("attention" in next) && "attention" in prev) out.attention = prev.attention;
  if (!("canRename" in next) && "canRename" in prev) out.canRename = prev.canRename;
  if (!("canArchive" in next) && "canArchive" in prev) out.canArchive = prev.canArchive;
  if (!("viewerCan" in next) && prev.viewerCan) out.viewerCan = prev.viewerCan;
  return out;
}

/** Org events after which the session list is fetched again: access may have changed for anyone (D-08, P-08). */
const SESSION_ACCESS_EVENTS: ReadonlySet<string> = new Set([
  EventTypes.deviceUpdated,
  EventTypes.unitsUpdated,
  EventTypes.permissionRulesUpdated,
  EventTypes.workProjectUpdated,
]);

/**
 * True when an org event may have changed which sessions this user reads, so the list is fetched again: a structural
 * access change for anyone, or a change to this user's own membership (`member.updated`: a role downgrade or a
 * deactivation; the server revokes live views with `cause: role`, the refetch drops the rows from the list). Another
 * member's change never touches this user's audience.
 */
export function sessionListStale(frame: { type: string; data: unknown }, userId: string | null): boolean {
  if (SESSION_ACCESS_EVENTS.has(frame.type)) return true;
  if (frame.type !== EventTypes.memberUpdated || userId === null) return false;
  const data = frame.data as { userId?: unknown } | null;
  return data?.userId === userId;
}

const pendingNotices = new WeakMap<QueryClient, Set<{ id: string; denialId: string }>>();

/** Closed views have no session subscription, but their detail otherwise stays fresh indefinitely. */
function discardClosedViews(qc: QueryClient, id?: string) {
  qc.removeQueries({
    queryKey: ["wz"],
    predicate: (query) => {
      const [, kind, session] = query.queryKey;
      return (
        query.getObserversCount() === 0 &&
        (!id || session === id) &&
        (kind === "session" || kind === "diff" || (kind === "controls" && session !== "runtime"))
      );
    },
  });
}

function sessionDependents(id: string) {
  return [wzKeys.controls(id), ["wz", "visibility", id], ["work-memory", "session", id]];
}

/** Drop dependent state before any replacement read. A late response cannot restore old actions. */
export function resetSessionRights(
  qc: QueryClient,
  id: string,
  mode: "refresh" | "removed",
  read: "normal" | "reconnected" | "offline" | "refused" | "failed" = "normal",
) {
  const rereads = read === "normal" || read === "reconnected";
  // The connection says nothing about this viewer's access: its row keeps its place in the sidebar, and an open
  // transcript stays. A refused read of the session clears both.
  const connection = read === "offline" || read === "reconnected" || read === "failed";
  retireScope(sessionAccess(qc), id, read === "refused" ? "viewer" : mode);
  if (!connection) clearHistory(qc, id);
  clearSessionMutations(qc, id);
  if (mode === "removed") {
    takeFirstPromptDraft(id);
    clearHeldPrompts(id);
  }
  const notices = pendingNotices.get(qc);
  if (notices) for (const item of notices) if (item.id === id) notices.delete(item);
  resetDiffViews(qc, id, mode === "removed" ? "removed" : "clear");
  clearSessionListRow(qc, id, connection ? "offline" : mode);
  for (const queryKey of [wzKeys.session(id), ...sessionDependents(id)]) {
    for (const query of qc.getQueryCache().findAll({ queryKey })) {
      pendingViewerReads.get(qc)?.delete(query);
      const key = query.queryKey;
      const isDetail = key[0] === "wz" && key[1] === "session" && key.length === 3;
      if (isDetail && read === "refused") {
        // Let the rejecting fetch report its actual error. Resetting here
        // would cancel that promise and replace the refusal with cancellation.
        query.setState({ data: undefined, dataUpdatedAt: 0 });
        continue;
      }
      if (mode === "refresh" && query.isActive() && isDetail) {
        const cached = qc.getQueryData<SessionRead>(key);
        if (cached?.session?.id === id) {
          // Read access survived. Keep the editor and its unsent draft mounted but revoke every
          // dependent decision before the next frame or the next user input can apply.
          if (read !== "failed") void qc.cancelQueries({ queryKey: key, exact: true });
          const {
            assign: _assign,
            checkoutReader: _offer,
            workspaceMcpStatus: _tools,
            following: _following,
            origin: _origin,
            sessionUsage: _usage,
            fileAccess: _fileAccess,
            ...rest
          } = cached;
          const pending: SessionRead = {
            ...rest,
            rightsPending: true,
            // An access change that is still unconfirmed outlives the connection.
            interrupted: connection && (!cached.rightsPending || cached.interrupted) ? true : undefined,
            checkingChanges: rereads ? true : undefined,
            earlierPrefixes: undefined,
            assistantPrefixes: undefined,
            events: cached.events?.filter(({ event }) => event.type !== "assistant.checkpoint") ?? [],
            promptActions: undefined,
            prompts: (cached.prompts ?? []).map(
              ({ attemptId: _attempt, hostFileRefs: _refs, ...prompt }) => ({
                ...prompt,
                attachments: [],
              }),
            ),
            viewerCan: [],
            approvals: [],
            session: withoutSessionRights(cached.session),
          };
          // Preserve the failure and its retry action until a new read succeeds.
          if (read === "failed") query.setState({ data: pending });
          else qc.setQueryData<SessionRead>(key, pending);
          if (rereads) scheduleViewerRead(qc, query);
          continue;
        }
      }
      query.reset();
      if (!query.getObserversCount()) qc.removeQueries({ queryKey: query.queryKey, exact: true });
      else if (mode === "refresh" && rereads) scheduleViewerRead(qc, query);
      else if (mode === "removed" && isDetail) {
        // The user topic can report removal while the first detail is still on the wire.
        // There is no session subscription yet to provide a revocation or a safe title.
        query.setState({
          status: "error",
          error: new ApiRequestError(404, "not_found", "Session not found"),
        });
      }
    }
  }
}

/** Private frames carry no replacement grants. Scope both the frame and any deferred notice to this login. */
export async function onWorkRightsFrame(
  qc: QueryClient,
  viewer: string | null,
  frame: TopicFrame,
  announce: (text: string) => void,
) {
  const me = qc.getQueryData<MeResponse>(queryKeys.me);
  if (!viewer || viewer !== currentCheckoutViewer(qc) || !me || frame.topic !== topic("user", me.user.id))
    return;
  if (frame.type === EventTypes.workSessionUpdated) {
    const session = WorkSession.safeParse(frame.data);
    if (session.success) {
      // The API sends a session only to the people who may read it, so an open transcript stays.
      discardClosedViews(qc, session.data.id);
      resetCheckoutViews(qc, session.data.id, "refresh", session.data);
    }
    return;
  }
  if (frame.type === EventTypes.workSessionRemoved) {
    const removed = WorkSessionRemovedEvent.safeParse(frame.data);
    if (removed.success) resetSessionRights(qc, removed.data.id, "removed");
    return;
  }
  if (frame.op !== "eph") return;
  if (frame.type === EventTypes.workSessionAccessChanged) {
    const event = WorkSessionAccessChanged.safeParse(frame.data);
    if (event.success) resetSessionRights(qc, event.data.sessionId, "refresh");
    return;
  }
  if (frame.type !== EventTypes.permissionDenied) return;
  const event = WorkPermissionDenied.safeParse(frame.data);
  if (!event.success) return;
  const { sessionId: id, denialId } = event.data;
  const notices = pendingNotices.get(qc);
  if (notices && [...notices].some((n) => n.id === id && n.denialId === denialId)) return;
  // A refused automatic diff read must never schedule itself again.
  if (event.data.action === "work_session.diff_view") {
    clearGitDecisions(qc, "removed", id);
    clearSessionListRow(qc, id, "diff");
  } else resetSessionRights(qc, id, "refresh");
  const pending = pendingNotices.get(qc) ?? new Set();
  pendingNotices.set(qc, pending);
  const item = { id, denialId };
  pending.add(item);
  const scope = workSessionScope(qc, id);
  const show = await needsWorkNotice(event.data);
  if (pending.delete(item) && show && scope.current()) announce(WORK_DENIED);
}

function resetOpenSessions(qc: QueryClient, read: "normal" | "reconnected" | "offline") {
  if (read === "normal") clearHistory(qc);
  discardClosedViews(qc);
  resetDiffViews(qc);
  for (const query of qc.getQueryCache().findAll({ queryKey: ["wz", "session"] })) {
    const id = query.queryKey[2];
    if (typeof id === "string" && query.queryKey.length === 3) resetSessionRights(qc, id, "refresh", read);
  }
}

/** Reads the open sessions again in place. `resetCheckoutViews` owns the ones still starting. */
function refreshOpenSessions(qc: QueryClient) {
  refreshAfterReplay(qc, {
    queryKey: ["wz", "session"],
    predicate: ({ queryKey, state }) => {
      const session = (state.data as SessionRead | undefined)?.session;
      return (
        queryKey.length === 3 && !!session && session.status !== "provisioning" && !session.checkoutConflict
      );
    },
  });
}

const firstWorkOrgDelivery = oncePerClient();

export function onWorkZoneOrgFrame(qc: QueryClient, userId: string | null, frame: TopicFrame) {
  const changed = sessionListStale(frame, userId);
  if ((!changed && frame.type !== EventTypes.projectUpdated) || !firstWorkOrgDelivery(qc, frame)) return;
  if (
    frame.type === EventTypes.projectUpdated ||
    frame.type === EventTypes.workProjectUpdated ||
    frame.type === EventTypes.deviceUpdated
  ) {
    refreshAfterReplay(qc, { queryKey: wzKeys.projects });
  }
  if (frame.type === EventTypes.deviceUpdated) {
    refreshAfterReplay(qc, { queryKey: ["wz", "device-runtime-updates"] });
  }
  if (changed) {
    discardClosedViews(qc);
    resetCheckoutViews(qc, undefined, "refresh");
    if (frame.type === EventTypes.deviceUpdated) {
      // Mostly a device going online or offline. A grant change also reaches the affected viewers on their own topic
      // (`work_session.access_changed` or `removed`), which withdraws their rights.
      refreshOpenSessions(qc);
      refreshWorkLists(qc);
    } else {
      clearHistory(qc);
      clearGitDecisions(qc, "refresh");
      refreshWorkLists(qc, true);
    }
  } else if (frame.type === EventTypes.projectUpdated) {
    refreshAfterReplay(qc, { queryKey: wzKeys.devices });
  }
}

export function workSessionConnectionLost(status: ConnectionStatus) {
  return status === "reconnecting" || status === "closed";
}

/** An interruption takes the actions away, never the content: the lists stay as they were until the next read. */
export function syncWorkSessionConnection(qc: QueryClient, status: ConnectionStatus, wasDown: boolean) {
  if (workSessionConnectionLost(status)) {
    resetOpenSessions(qc, "offline");
    withdrawRowActions(qc);
    return true;
  }
  if (status === "open" && wasDown) {
    resetOpenSessions(qc, "reconnected");
    refreshWorkLists(qc);
    return false;
  }
  return wasDown;
}

/**
 * Keep device, project and session lists live. The org stream carries ids only (devices, projects, units, rules,
 * team projects), so it only says when to refetch; the sessions themselves arrive on the member's own `user:` topic
 * (D-08). Ephemeral frames are not replayed, so a reconnect refetches the list.
 */
export function useWorkZoneOrgSync() {
  const me = signedInMe(useMe({ enabled: false }));
  const qc = useQueryClient();
  const viewer = checkoutViewer(me);
  useEffect(() => {
    sessionAccess(qc);
  }, [qc]);
  const orgId = me?.organization?.id ?? null;
  const userId = me?.user?.id ?? null;
  const refresh = (revoked: boolean) => {
    if (!viewer || viewer !== currentCheckoutViewer(qc)) return;
    resetOpenSessions(qc, revoked ? "normal" : "reconnected");
    if (!revoked) {
      clearHistory(qc, "search");
      withdrawRowActions(qc);
    }
    refreshWorkLists(qc, revoked);
    void qc.invalidateQueries({ queryKey: wzKeys.projects });
  };
  const resync = () => refresh(false);
  const onRevoked = () => refresh(true);
  useTopic(
    orgId ? topic("org", orgId) : null,
    (frame) => {
      if (viewer && viewer === currentCheckoutViewer(qc)) onWorkZoneOrgFrame(qc, userId, frame);
    },
    undefined,
    resync,
    { onRevoked },
  );
  useTopic(
    userId ? topic("user", userId) : null,
    (frame) => {
      if (!viewer || viewer !== currentCheckoutViewer(qc)) return;
      void onWorkRightsFrame(qc, viewer, frame, (text) => toast.error(text));
      if (frame.type !== EventTypes.workSessionUpdated && frame.type !== EventTypes.workSessionRemoved)
        return;
      resetDeviceViews(qc, "sessions");
      qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) => applySessionFrame(old, frame));
    },
    undefined,
    resync,
    { onRevoked },
  );
  const status = useRealtimeStatus();
  const wasDown = useRef(false);
  useEffect(() => {
    wasDown.current = syncWorkSessionConnection(qc, status, wasDown.current);
  }, [status, qc]);
}
