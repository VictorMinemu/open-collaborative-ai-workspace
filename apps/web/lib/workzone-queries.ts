"use client";

import {
  AssignPreview,
  AssignWorkSessionResult,
  CreateEnrollmentResponse,
  type CreatePromptRequest,
  type CreateWorkSessionRequest,
  DeviceList,
  EventTypes,
  normalizeUserCode,
  Ok,
  PairingRequestView,
  ProjectList,
  type ResolveApprovalRequest,
  RuntimeControls,
  type RuntimeId,
  SessionCommandResult,
  SessionControls,
  type SessionSettingsPatch,
  topic,
  type UpdateDeviceRequest,
  type UpdatePromptRequest,
  type UpdateWorkZoneUserPreferencesRequest,
  WorkApproval,
  WorkPrompt,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDiff,
  WorkSessionList,
  WorkSessionRemovedEvent,
  WorkZoneUserPreferences,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { api, isApiError } from "./api";
import { useMe } from "./queries";
import { useRealtimeStatus, useTopic } from "./realtime";

export const wzKeys = {
  devices: ["wz", "devices"] as const,
  projects: ["wz", "projects"] as const,
  sessions: ["wz", "sessions"] as const,
  session: (id: string) => ["wz", "session", id] as const,
  diff: (id: string) => ["wz", "diff", id] as const,
  controls: (id: string) => ["wz", "controls", id] as const,
  runtimeControls: (deviceId: string, runtime: RuntimeId) =>
    ["wz", "controls", "runtime", deviceId, runtime] as const,
  /** The member's own start preference (07.13.1.1.3, ADR-0050). */
  preferences: ["wz", "preferences"] as const,
};

// ---- devices & projects ----

export function useDevices() {
  return useQuery({
    queryKey: wzKeys.devices,
    queryFn: ({ signal }) => api.get("/api/v1/devices", { schema: DeviceList, signal }),
    select: (d) => d.devices,
  });
}

export function useProjects() {
  return useQuery({
    queryKey: wzKeys.projects,
    queryFn: ({ signal }) => api.get("/api/v1/projects", { schema: ProjectList, signal }),
    select: (d) => d.projects,
  });
}

export function useCreateEnrollment() {
  return useMutation({
    mutationFn: () => api.post("/api/v1/devices/enrollments", { body: {}, schema: CreateEnrollmentResponse }),
  });
}

// ---- terminal pairing (07.12, D-03): the owner looks up, approves or denies what a server asked for ----

/**
 * The pending request behind a user code (`POST /devices/pairings/lookup`, `device.pair`). Keyed by the canonical code;
 * off for anything that is not a well-formed code. Never retried or refetched on its own: the three routes share a
 * budget of 10 calls a minute per member, and a decided request answers 404.
 */
export function usePairingLookup(userCode: string | null, enabled = true) {
  const canonical = userCode ? normalizeUserCode(userCode) : null;
  return useQuery({
    queryKey: ["wz", "pairing", canonical] as const,
    queryFn: ({ signal }) =>
      api.post("/api/v1/devices/pairings/lookup", {
        body: { userCode: canonical },
        schema: PairingRequestView,
        signal,
      }),
    enabled: enabled && canonical !== null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Approves a pending pairing under the name the owner chose; the server picks up its token on its next poll. */
export function useApprovePairing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { userCode: string; name: string }) =>
      api.post("/api/v1/devices/pairings/approve", { body, schema: Ok }),
    onSuccess: () => qc.invalidateQueries({ queryKey: wzKeys.devices }),
  });
}

/** Denies a pending pairing; the polling server gets `access_denied`. */
export function useDenyPairing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { userCode: string }) =>
      api.post("/api/v1/devices/pairings/deny", { body, schema: Ok }),
    onSuccess: () => qc.invalidateQueries({ queryKey: wzKeys.devices }),
  });
}

export function useUpdateDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateDeviceRequest & { id: string }) =>
      api.patch(`/api/v1/devices/${id}`, { body, schema: Ok }),
    onSuccess: () => qc.invalidateQueries({ queryKey: wzKeys.devices }),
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
      await qc.cancelQueries({ queryKey: wzKeys.devices });
      const previous = qc.getQueryData<DeviceList>(wzKeys.devices);
      if (previous) {
        qc.setQueryData<DeviceList>(wzKeys.devices, {
          ...previous,
          devices: previous.devices.map((d) =>
            d.id === id && d.projectCreate ? { ...d, projectCreate: { ...d.projectCreate, enabled } } : d,
          ),
        });
      }
      return { previous };
    },
    onError: (
      _err: unknown,
      _vars: SetDeviceProjectCreateVariables,
      ctx: { previous: DeviceList | undefined } | undefined,
    ) => {
      if (ctx?.previous) qc.setQueryData(wzKeys.devices, ctx.previous);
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
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: wzKeys.devices });
      void qc.invalidateQueries({ queryKey: wzKeys.projects });
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  });
}

// ---- sessions ----

export function useWorkSessions() {
  return useQuery({
    queryKey: wzKeys.sessions,
    queryFn: ({ signal }) => api.get("/api/v1/work-sessions", { schema: WorkSessionList, signal }),
    select: (d) => d.sessions,
  });
}

export function useWorkSession(id: string, opts: { enabled?: boolean } = {}) {
  return useQuery({
    enabled: opts.enabled ?? true,
    queryKey: wzKeys.session(id),
    queryFn: ({ signal }) => api.get(`/api/v1/work-sessions/${id}`, { schema: WorkSessionDetail, signal }),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export function useCreateWorkSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateWorkSessionRequest) =>
      api.post("/api/v1/work-sessions", { body, schema: WorkSession }),
    onSuccess: () => {
      // The API may have recorded the start mode as the person's last used one (07.13.1.1.3 D-03).
      void qc.invalidateQueries({ queryKey: wzKeys.preferences });
      return qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  });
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
export function useQueuePrompt(sessionId: string) {
  return useMutation({
    mutationFn: ({ body, attachmentIds }: CreatePromptRequest) =>
      api.post(`/api/v1/work-sessions/${sessionId}/prompts`, {
        body: attachmentIds?.length ? { body, attachmentIds } : { body },
        schema: WorkPrompt,
      }),
  });
}

export function useUpdatePrompt(sessionId: string) {
  return useMutation({
    mutationFn: ({ id, ...body }: UpdatePromptRequest & { id: string }) =>
      api.patch(`/api/v1/work-sessions/${sessionId}/prompts/${id}`, { body, schema: Ok }),
  });
}

/**
 * 07.13.1.1.4 (D-01, D-08, ADR-0051): steers a queued prompt into the running turn. 200 = the prompt, `dispatched` with
 * `steeredInto`; 409 = one of the `SteerRefusal` codes with its fixed sentence (the prompt stays queued). The live
 * stream carries the change to every viewer.
 */
export function useSteerPrompt(sessionId: string) {
  return useMutation({
    mutationFn: (id: string) =>
      api.post(`/api/v1/work-sessions/${sessionId}/prompts/${id}/steer`, { body: {}, schema: WorkPrompt }),
  });
}

export function useInterrupt(sessionId: string) {
  return useMutation({
    mutationFn: () => api.post(`/api/v1/work-sessions/${sessionId}/interrupt`, { body: {}, schema: Ok }),
  });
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
export function useRuntimeControls(deviceId: string | null | undefined, runtime: RuntimeId) {
  return useQuery({
    enabled: !!deviceId,
    queryKey: wzKeys.runtimeControls(deviceId ?? "", runtime),
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/work-zone/controls?deviceId=${encodeURIComponent(deviceId ?? "")}&runtime=${encodeURIComponent(runtime)}`,
        { schema: RuntimeControls, signal },
      ),
    staleTime: 30_000,
  });
}

/** Change the session's settings; the device applies them before the next turn (D-07, D-14). */
export function useUpdateSessionSettings(sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SessionSettingsPatch) =>
      api.patch(`/api/v1/work-sessions/${sessionId}/settings`, { body, schema: WorkSession }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: wzKeys.preferences });
      return qc.invalidateQueries({ queryKey: wzKeys.controls(sessionId) });
    },
  });
}

/**
 * Run a `/command` typed in the composer (D-13, P-10): the API changes settings through the policy-checked path,
 * queues a passthrough command as a prompt, or refuses it with a notice. Never sent to the prompt queue raw.
 */
export function useSessionCommand(sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (text: string) =>
      api.post(`/api/v1/work-sessions/${sessionId}/commands`, {
        body: { text },
        schema: SessionCommandResult,
      }),
    onSuccess: (result) => {
      if (result.kind !== "settings") return;
      void qc.invalidateQueries({ queryKey: wzKeys.controls(sessionId) });
      void qc.invalidateQueries({ queryKey: wzKeys.preferences });
    },
  });
}

export function useResolveApproval(sessionId: string) {
  return useMutation({
    mutationFn: ({ id, ...body }: ResolveApprovalRequest & { id: string }) =>
      api.post(`/api/v1/work-sessions/${sessionId}/approvals/${id}`, { body, schema: WorkApproval }),
  });
}

export function useArchiveSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post(`/api/v1/work-sessions/${sessionId}/archive`, { body: {}, schema: Ok }),
    onSuccess: () => qc.invalidateQueries({ queryKey: wzKeys.sessions }),
  });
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
  return {
    mutationFn: () =>
      api.post(`/api/v1/work-sessions/${sessionId}/assign`, { body: {}, schema: AssignWorkSessionResult }),
    onSuccess: (result: AssignWorkSessionResult) => {
      upsertListSession(qc, result.session);
      void qc.invalidateQueries({ queryKey: wzKeys.session(sessionId), exact: true });
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    },
  };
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
  return {
    mutationFn: (title: string) =>
      api.patch(`/api/v1/work-sessions/${sessionId}`, { body: { title }, schema: WorkSession }),
    onSuccess: (session: WorkSession) => upsertListSession(qc, session),
  };
}

export function useRenameSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(renameSessionOptions(qc, sessionId));
}

// ---- settle (07.13.1.1.2: the work is done; the session moves to Settled for every viewer) ----

/**
 * A person settles the session or moves it back to active (`POST …/settle` / `…/unsettle`, D-04, D-05): the API
 * decides with `work_session.configure` and answers the session. As with a rename, the answer goes into the list at
 * once (the row keeps its per-viewer fields, so it moves between its group and Settled without waiting for the `user:`
 * frame) and every open view takes `settledAt` from its `ws:` stream. Settling never stops a turn or archives.
 */
export function settleSessionOptions(qc: QueryClient, sessionId: string) {
  return {
    /** `true` settles, `false` moves the session back to active. */
    mutationFn: (settled: boolean) =>
      api.post(`/api/v1/work-sessions/${sessionId}/${settled ? "settle" : "unsettle"}`, {
        body: {},
        schema: WorkSession,
      }),
    onSuccess: (session: WorkSession) => upsertListSession(qc, session),
  };
}

/** `mutate(true)` settles, `mutate(false)` moves the session back to active. */
export function useSettleSession(sessionId: string) {
  const qc = useQueryClient();
  return useMutation(settleSessionOptions(qc, sessionId));
}

export function useDiff(sessionId: string, enabled: boolean) {
  return useQuery({
    queryKey: wzKeys.diff(sessionId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/work-sessions/${sessionId}/diff`, { schema: WorkSessionDiff, signal }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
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
  const next = parsed.data;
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
  const out: WorkSession = { ...next };
  if (!("teamProject" in next) && !("teamProjectHidden" in next)) {
    if ("teamProject" in prev) out.teamProject = prev.teamProject;
    if ("teamProjectHidden" in prev) out.teamProjectHidden = prev.teamProjectHidden;
  }
  if (!("attention" in next) && "attention" in prev) out.attention = prev.attention;
  if (!("canRename" in next) && "canRename" in prev) out.canRename = prev.canRename;
  if (!("canArchive" in next) && "canArchive" in prev) out.canArchive = prev.canArchive;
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

/**
 * Keep device, project and session lists live. The org stream carries ids only (devices, projects, units, rules,
 * team projects), so it only says when to refetch; the sessions themselves arrive on the member's own `user:` topic
 * (D-08). Ephemeral frames are not replayed, so a reconnect refetches the list.
 */
export function useWorkZoneOrgSync() {
  const me = useMe({ enabled: false });
  const qc = useQueryClient();
  const orgId = me.data?.organization.id ?? null;
  const userId = me.data?.user.id ?? null;
  useTopic(orgId ? topic("org", orgId) : null, (frame) => {
    if (frame.type === EventTypes.projectUpdated || frame.type === EventTypes.workProjectUpdated) {
      void qc.invalidateQueries({ queryKey: wzKeys.projects });
      void qc.invalidateQueries({ queryKey: wzKeys.devices });
    }
    if (frame.type === EventTypes.deviceUpdated) {
      void qc.invalidateQueries({ queryKey: wzKeys.devices });
      void qc.invalidateQueries({ queryKey: wzKeys.projects });
      // 07.11: an open runtime-update history follows the device's runs (only active queries refetch).
      void qc.invalidateQueries({ queryKey: ["wz", "device-runtime-updates"] });
    }
    if (sessionListStale(frame, userId)) void qc.invalidateQueries({ queryKey: wzKeys.sessions });
  });
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.type !== EventTypes.workSessionUpdated && frame.type !== EventTypes.workSessionRemoved) return;
    qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) => applySessionFrame(old, frame));
  });
  const status = useRealtimeStatus();
  const wasDown = useRef(false);
  useEffect(() => {
    if (status === "reconnecting") wasDown.current = true;
    if (status === "open" && wasDown.current) {
      wasDown.current = false;
      void qc.invalidateQueries({ queryKey: wzKeys.sessions });
    }
  }, [status, qc]);
}
