"use client";

import {
  EventTypes,
  Id,
  isKnownTimeZone,
  MutableNoticeKind,
  NOTICE_KINDS,
  Notice,
  NoticeClearAllResult,
  NoticeCount,
  NoticeCreatedEvent,
  type NoticeKind,
  NoticeList,
  type NoticeMuteRequest,
  NoticePreferences,
  type NoticePreferencesUpdate,
  type NoticeStateUpdate,
  NoticesClearedEvent,
  type NoticeTab,
  NoticeUpdatedEvent,
  topic,
  WorkAlertNotice,
} from "@ocw/contracts";
import {
  type InfiniteData,
  MutationObserver,
  type MutationOptions,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { meetingsPath, usagePath } from "@/components/agent/model";
import { ADVANCED_SETTINGS_HREF } from "./advanced-queries";
import { api, isApiError } from "./api";
import { backgroundViewer, currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";
import { safeRecoveryRow } from "./notice-recovery";
import { permalinkPath } from "./permalink";
import { useMe } from "./queries";
import { useTopic } from "./realtime";
import { deviceTimeZone } from "./time-zone";

/**
 * The person's notices on the web (07.24 D-05 … D-09, D-25; UI-SPEC § 1, § 6, R6). Everything reads the caller's own
 * `/me/notices*` routes (owner-only on the server, T-0724-33-I); realtime frames carry ids and states only, so a frame
 * never puts a title on screen: it refreshes the lists, which are fetched under the person's session. Actions are
 * optimistic (`useUpdateNotice`): the row moves at once and moves back, with a sentence, when the server says no.
 */

export const noticeViewer = backgroundViewer;
const partition = (viewer?: string) => (viewer ? (["notices", viewer] as const) : (["notices"] as const));
export const noticeKeys = {
  all: ["notices"] as const,
  tab: (tab: NoticeTab, viewer?: string) => [...partition(viewer), tab] as const,
  countFor: (viewer?: string) => [...partition(viewer), "count"] as const,
  count: ["notices", "count"] as const,
  one: (id: string, viewer?: string) => [...partition(viewer), "one", id] as const,
  /** The person's notice settings (`GET /me/notice-preferences`): outside `all`, so notice frames never refetch it. */
  preferences: ["notice-preferences"] as const,
};

type NoticePages = InfiniteData<NoticeList, string | null>;
const revisions = new WeakMap<QueryClient, number>();
/** A failed activation invalidates the whole projection, including digest copies and optimistic rollback snapshots. */
export function redactRecovery(qc: QueryClient, id: string, viewer?: string) {
  revisions.set(qc, (revisions.get(qc) ?? 0) + 1);
  const queryKey = partition(viewer);
  void qc.cancelQueries({ queryKey });
  for (const tab of ["open", "snoozed", "done"] as const) {
    qc.setQueryData<NoticePages>(noticeKeys.tab(tab, viewer), (data) =>
      data
        ? {
            ...data,
            pages: data.pages.map((p) => ({
              ...p,
              items: p.items.map((n) =>
                n.id === id || n.kind === "digest.daily" ? safeRecoveryRow(n, true) : n,
              ),
            })),
          }
        : data,
    );
  }
  qc.removeQueries({ queryKey: noticeKeys.one(id, viewer) });
  void qc.invalidateQueries({ queryKey });
}

/** 4xx answers are decisions, never retried; a network or server error is tried once more. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** One tab of the Notices page (`GET /me/notices?tab=&cursor=`), 50 a page, in the server's order. */
export function useNotices(tab: NoticeTab) {
  return useInfiniteQuery({
    queryKey: noticeKeys.tab(tab, useBackgroundViewer()),
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams({ tab });
      if (pageParam) p.set("cursor", pageParam);
      return api.get(`/api/v1/me/notices?${p.toString()}`, { schema: NoticeList, signal });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: noRetryOn4xx,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
}

/**
 * The Notices entry's count (`GET /me/notices/count`): open notices not seen yet, never the silent ones (D-08). Read
 * fresh whenever a surface showing it mounts (a phone drawer unmounts with its count), then kept live.
 */
export function useNoticeCount() {
  return useQuery({
    queryKey: noticeKeys.countFor(useBackgroundViewer()),
    queryFn: ({ signal }) => api.get("/api/v1/me/notices/count", { schema: NoticeCount, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
}

/** One of the caller's notices by id (`GET /me/notices/:id`): what a toast or a popup reads after a frame. */
export function fetchNotice(id: string, signal?: AbortSignal): Promise<Notice>;
export function fetchNotice(
  id: string,
  signal: AbortSignal | undefined,
  mode: "workAlert",
): Promise<WorkAlertNotice>;
export async function fetchNotice(
  id: string,
  signal?: AbortSignal,
  mode?: "workAlert",
): Promise<Notice | WorkAlertNotice> {
  const path = `/api/v1/me/notices/${encodeURIComponent(id)}`;
  if (mode === "workAlert") return api.get(`${path}?workAlert=1`, { schema: WorkAlertNotice, signal });
  return api.get(path, { schema: Notice, signal });
}

/**
 * `notice.created`, `notice.updated` and `notices.cleared` on the person's own `user:` topic (ids, kinds and states
 * only, D-09) refresh every notice list and the count. Frames that do not parse are ignored.
 */
export function useNoticeLiveUpdates() {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev") return;
    const ok =
      frame.type === EventTypes.noticeCreated
        ? NoticeCreatedEvent.safeParse(frame.data).success
        : frame.type === EventTypes.noticeUpdated
          ? NoticeUpdatedEvent.safeParse(frame.data).success
          : frame.type === EventTypes.noticesCleared
            ? NoticesClearedEvent.safeParse(frame.data).success
            : false;
    if (ok) void qc.invalidateQueries({ queryKey: noticeKeys.all });
  });
}

/**
 * Where a notice leads (UI-SPEC § 6.7), built only from the ids of its `NoticeLink`, never from its text
 * (T-0724-33-S): a chat → its page (an agent's chat in the Agent section, a channel at `/chat/<id>`, any other direct
 * conversation at `/chat/dm/<id>`, which forwards an agent chat), a message → its permalink, an automation → its
 * editor, a reminder or task of a personal agent → that agent's Scheduled page, a pool account → Settings › Account
 * pool; 07.26 (UI-SPEC § 7.6): a connector proposal → the admins' review on Settings › MCP servers › Proposals for
 * `connector.proposed`, else (rejected, expired, or no kind given) the member's My proposals on Settings ›
 * Connections, and a registered server → its row on Settings › Connections; 07.27 (UI-SPEC § 2, § 13): a skill → its
 * page (`?tab=versions` for a review decision) and a skill review → its review sheet in Approvals; none → null. `isChannel` tells a channel
 * from a direct conversation when the caller knows the person's channels (a task may run in either); without it, agent
 * and system notices lead to the Agent section and the rest to DMs.
 */
export function noticeHref(
  notice: Pick<Notice, "link" | "source" | "recovery"> & { id?: Notice["id"]; kind?: Notice["kind"] },
  isChannel?: (conversationId: string) => boolean,
): string | null {
  if (notice.recovery !== undefined) return null;
  const link = notice.link;
  if (!link) return null;
  switch (link.kind) {
    case "meeting":
      return meetingsPath(link.occurrenceId) + (notice.id ? "?notice=" + encodeURIComponent(notice.id) : "");
    case "usage":
      return usagePath;
    case "conversation":
    case "message": {
      const channel = isChannel?.(link.conversationId) === true;
      const agentChat = !channel && (notice.source === "agent" || notice.source === "system");
      const kind = channel ? "channel" : agentChat ? "agent_chat" : "dm";
      if (link.kind === "message") return permalinkPath({ id: link.conversationId, kind }, link.messageId);
      const id = encodeURIComponent(link.conversationId);
      return kind === "channel" ? `/chat/${id}` : kind === "agent_chat" ? `/agent/c/${id}` : `/chat/dm/${id}`;
    }
    case "automation":
      return `/bots/automations?edit=${encodeURIComponent(link.automationId)}`;
    case "follow_up":
      return `/agent/${encodeURIComponent(link.agentId)}/follow-ups/${encodeURIComponent(link.id)}`;
    case "scheduled":
      return `/agent/${encodeURIComponent(link.agentId)}/scheduled`;
    case "account_pool":
      return "/settings/account-pool";
    case "connector_proposal":
      return notice.kind === "connector.proposed"
        ? `/settings/mcp-servers?tab=proposals&proposal=${encodeURIComponent(link.proposalId)}`
        : "/settings/connections?proposals=1";
    case "advanced_connections":
      return ADVANCED_SETTINGS_HREF;
    case "connector":
      return `/settings/connections?connector=${encodeURIComponent(link.serverId)}`;
    case "skill": {
      const page = `/skills/${encodeURIComponent(link.skillId)}`;
      return notice.kind === "skill.review_decided" ? `${page}?tab=versions` : page;
    }
    case "approval":
      return `/approvals/${encodeURIComponent(link.approvalId)}`;
    case "messaging_thread":
      return `/messaging?thread=${encodeURIComponent(link.threadId)}`;
    case "messaging_queue":
      return "/messaging";
    case "work_approval":
    case "work_session":
      if (link.kind === "work_session" && notice.kind === "work_session.scratch_expiring")
        return `/work-zone/${encodeURIComponent(link.sessionId)}?convert=1`;
      return Id.safeParse(link.sessionId).success ? `/work-zone/${encodeURIComponent(link.sessionId)}` : null;
    case "skill_review":
      return `/agent/approvals?review=${encodeURIComponent(link.reviewId)}`;
    // ADR-0154: Settings › Devices lists the requests of the person's own devices, with Approve once and Decline.
    case "device_requests":
      return "/settings/devices";
    default:
      return null;
  }
}

// ---------------------------------------------------------------- optimistic state changes (D-07)

/** Whether the notice counts as new: open, never seen, and not swallowed by the daily summary (the count's rule). */
export function isUnseen(n: Pick<Notice, "state" | "seenAt" | "silent">): boolean {
  return n.state === "open" && n.seenAt === null && !n.silent;
}

/** The tab a notice is listed in (seen notices stay in Open, dimmed). */
export function tabOf(n: Pick<Notice, "state">): NoticeTab {
  return n.state === "snoozed" ? "snoozed" : n.state === "done" ? "done" : "open";
}

/** The notice as the server will answer after `update` (the PATCH semantics of `updateState`), at `now`. */
export function applyNoticeUpdate(n: Notice, update: NoticeStateUpdate, now: Date): Notice {
  const at = now.toISOString();
  switch (update.state) {
    case "seen":
      return { ...n, state: "seen", seenAt: n.seenAt ?? at, doneAt: null, snoozedUntil: null };
    case "done":
      return { ...n, state: "done", doneAt: n.doneAt ?? at, snoozedUntil: null };
    case "snoozed":
      return { ...n, state: "snoozed", snoozedUntil: update.snoozedUntil, doneAt: null };
    default:
      // Mark as new (already in Open) forgets the seen time; a move back from Snoozed or Done keeps it.
      return {
        ...n,
        state: "open",
        seenAt: n.state === "open" || n.state === "seen" ? null : n.seenAt,
        doneAt: null,
        snoozedUntil: null,
      };
  }
}

/** Each tab's order (the server's): Open newest first, Snoozed soonest back first, Done latest done first. */
function before(tab: NoticeTab, a: Notice, b: Notice): boolean {
  if (tab === "snoozed") return (a.snoozedUntil ?? "") < (b.snoozedUntil ?? "");
  if (tab === "done") return (a.doneAt ?? "") > (b.doneAt ?? "");
  return a.createdAt > b.createdAt;
}

/** `data` without the notice `id`. */
function without(data: NoticePages, id: string): NoticePages {
  return { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((x) => x.id !== id) })) };
}

/**
 * `data` with `notice` in its place: replaced where it is, else inserted where the tab's order puts it among the loaded
 * rows (after the last loaded row only when no page is left to load; otherwise the next page brings it).
 */
function placed(data: NoticePages, tab: NoticeTab, notice: Notice): NoticePages {
  if (data.pages.some((p) => p.items.some((x) => x.id === notice.id))) {
    return {
      ...data,
      pages: data.pages.map((p) => ({ ...p, items: p.items.map((x) => (x.id === notice.id ? notice : x)) })),
    };
  }
  const pages = data.pages.map((p) => ({ ...p, items: [...p.items] }));
  for (const page of pages) {
    const at = page.items.findIndex((x) => before(tab, notice, x));
    if (at !== -1) {
      page.items.splice(at, 0, notice);
      return { ...data, pages };
    }
  }
  const last = pages.at(-1);
  if (last && last.nextCursor === null) last.items.push(notice);
  return { ...data, pages };
}

/** The sentence a failed action shows (UI-SPEC § 6.2), chosen by what the person did. */
function failureText(from: Notice, update: NoticeStateUpdate): string {
  if (update.state === "done") return "Couldn't move the notice to Done. Try again.";
  if (update.state === "snoozed") return "Couldn't snooze the notice. Try again.";
  if (update.state === "open" && from.state !== "open" && from.state !== "seen") {
    return "Couldn't move the notice back to Open. Try again.";
  }
  return "Couldn't update the notice. Try again.";
}

/** The change that puts a notice back where it was before an action (Undo), or "open" when that moment has passed. */
export function restoreUpdate(previous: Notice, now: Date): NoticeStateUpdate {
  if (previous.state === "seen") return { state: "seen" };
  if (previous.state === "done") return { state: "done" };
  if (
    previous.state === "snoozed" &&
    previous.snoozedUntil &&
    Date.parse(previous.snoozedUntil) > now.getTime()
  ) {
    return { state: "snoozed", snoozedUntil: previous.snoozedUntil };
  }
  return { state: "open" };
}

export interface NoticeUpdateInput {
  notice: Notice;
  update: NoticeStateUpdate;
  /** An Undo: no "Moved to Done" or "Snoozed until" toast of its own. */
  undo?: boolean;
  /** A snooze's return in the person's words ("11 Dec, 09:00"), for its "Snoozed until {when}" toast. */
  when?: string;
}

type Snapshot = ReadonlyArray<readonly [readonly unknown[], unknown]>;

/** Moves `notice` in every cached tab and the count as `next` says (the optimistic half of an action). */
function moveInCache(qc: QueryClient, notice: Notice, next: Notice, viewer?: string): void {
  const from = tabOf(notice);
  const to = tabOf(next);
  for (const tab of ["open", "snoozed", "done"] as const) {
    qc.setQueryData<NoticePages>(noticeKeys.tab(tab, viewer), (data) => {
      if (!data) return data;
      if (tab === to) return placed(data, tab, next);
      if (tab === from) return without(data, notice.id);
      return data;
    });
  }
  const delta = Number(isUnseen(next)) - Number(isUnseen(notice));
  if (delta !== 0) {
    qc.setQueryData<NoticeCount>(noticeKeys.countFor(viewer), (c) =>
      c ? { unseen: Math.max(0, c.unseen + delta) } : c,
    );
  }
}

/**
 * `PATCH /me/notices/:id` for Seen, Done, Snooze, Mark as new, Unsnooze and Move back to Open (D-07; UI-SPEC § 6.2,
 * § 6.3), optimistic: the row moves between the cached tabs and the count follows before the server answers; a failure
 * restores every cached list and the count and toasts the action's sentence (offline: the offline sentence,
 * `noticeErrorText`). Done toasts "Moved to Done" and a snooze "Snoozed until {when}", each with Undo, which puts the
 * notice back as it was. Every outcome refreshes the lists. The options
 * live outside the hook so an Undo still runs after its row (and the component that asked) has left the page.
 */
export function noticeMutationOptions(
  qc: QueryClient,
): MutationOptions<Notice, unknown, NoticeUpdateInput, { snapshot: Snapshot; revision: number }> {
  const viewer = currentBackgroundViewer(qc);
  const options: MutationOptions<
    Notice,
    unknown,
    NoticeUpdateInput,
    { snapshot: Snapshot; revision: number }
  > = {
    mutationFn: ({ notice, update }) => {
      const body: NoticeStateUpdate = update;
      return api.patch(`/api/v1/me/notices/${encodeURIComponent(notice.id)}`, { body, schema: Notice });
    },
    onMutate: async ({ notice, update }) => {
      await qc.cancelQueries({ queryKey: partition(viewer) });
      const snapshot = qc.getQueriesData({ queryKey: partition(viewer) }) as Snapshot;
      moveInCache(qc, notice, applyNoticeUpdate(notice, update, new Date()), viewer);
      return { snapshot, revision: revisions.get(qc) ?? 0 };
    },
    onError: (err, { notice, update }, context) => {
      if (currentBackgroundViewer(qc) !== viewer) return;
      if (context?.revision === (revisions.get(qc) ?? 0))
        for (const [key, data] of context.snapshot) qc.setQueryData(key, data);
      toast.error(noticeErrorText(err, failureText(notice, update)));
    },
    onSuccess: (saved, { notice, update, undo, when }) => {
      if (undo || currentBackgroundViewer(qc) !== viewer) return;
      const message =
        update.state === "done"
          ? "Moved to Done"
          : update.state === "snoozed" && when
            ? `Snoozed until ${when}`
            : null;
      if (!message) return;
      toast(message, {
        action: {
          label: "Undo",
          onClick: () => {
            if (currentBackgroundViewer(qc) !== viewer) return;
            const input: NoticeUpdateInput = {
              notice: saved,
              update: restoreUpdate(notice, new Date()),
              undo: true,
            };
            // Its own failure is already told by onError.
            new MutationObserver(qc, options).mutate(input).catch(() => undefined);
          },
        },
      });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: partition(viewer) }),
  };
  return options;
}

/** The notice actions' mutation (`noticeMutationOptions`): `mutate({ notice, update })`. */
export function useUpdateNotice() {
  const qc = useQueryClient();
  return useMutation(noticeMutationOptions(qc));
}

/** One snooze: the notice and the instant it comes back, with that instant in the person's words for the toast. */
export interface SnoozeInput {
  notice: Notice;
  until: Date;
  when: string;
}

/**
 * Snooze (D-07; UI-SPEC § 6.3): `PATCH /me/notices/:id { state: "snoozed", snoozedUntil }`, optimistic like every notice
 * action (the row leaves its tab for Snoozed at once, the count follows), "Snoozed until {when}" with Undo, and on
 * failure the row comes back with "Couldn't snooze the notice. Try again." (or the offline sentence). The server checks
 * the same bounds (after now, within `snoozeMaxDays`) and brings the notice back itself (`notice.unsnooze`).
 */
export function useSnoozeNotice() {
  const update = useUpdateNotice();
  const { mutate } = update;
  const snooze = useCallback(
    ({ notice, until, when }: SnoozeInput) =>
      mutate({ notice, update: { state: "snoozed", snoozedUntil: until.toISOString() }, when }),
    [mutate],
  );
  return { snooze, isPending: update.isPending };
}

// ---------------------------------------------------------------- clear all (D-07; UI-SPEC § 6.5)

/**
 * Clear all (D-07; UI-SPEC § 6.5): `POST /me/notices/clear-all` moves every open and seen notice to Done (snoozed ones
 * stay). Optimistic: Open empties and the count drops to 0 before the server answers; a failure puts every cached list
 * and the count back and toasts "Couldn't clear your notices. Try again." (or the offline sentence). Success toasts
 * the number the server moved ("Moved 3 notices to Done"), never the number this page had loaded. Every outcome
 * refreshes the lists.
 */
export function useClearAllNotices() {
  const qc = useQueryClient();
  const viewer = useBackgroundViewer();
  return useMutation<NoticeClearAllResult, unknown, void, { snapshot: Snapshot; revision: number }>({
    mutationFn: () => api.post("/api/v1/me/notices/clear-all", { schema: NoticeClearAllResult }),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: partition(viewer) });
      const snapshot = qc.getQueriesData({ queryKey: partition(viewer) }) as Snapshot;
      qc.setQueryData<NoticePages>(noticeKeys.tab("open", viewer), (data) =>
        data ? { pages: [{ items: [], nextCursor: null }], pageParams: [null] } : data,
      );
      qc.setQueryData<NoticeCount>(noticeKeys.countFor(viewer), (c) => (c ? { unseen: 0 } : c));
      return { snapshot, revision: revisions.get(qc) ?? 0 };
    },
    onError: (err, _vars, context) => {
      if (currentBackgroundViewer(qc) !== viewer) return;
      if (context?.revision === (revisions.get(qc) ?? 0))
        for (const [key, data] of context.snapshot) qc.setQueryData(key, data);
      toast.error(noticeErrorText(err, "Couldn't clear your notices. Try again."));
    },
    onSuccess: ({ count }) => {
      toast(count === 1 ? "Moved 1 notice to Done" : `Moved ${count} notices to Done`);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: partition(viewer) }),
  });
}

// ---------------------------------------------------------------- mute (D-07; UI-SPEC § 6.4)

/** `mutedKinds` of the cached settings with `kind` added or removed (only a mutable kind is ever listed). */
function withMuted(prefs: NoticePreferences, kind: NoticeKind, muted: boolean): NoticePreferences {
  const rest = prefs.mutedKinds.filter((k) => k !== kind);
  const parsed = MutableNoticeKind.safeParse(kind);
  return { ...prefs, mutedKinds: muted && parsed.success ? [...rest, parsed.data] : rest };
}

/**
 * Mute a kind (D-07; UI-SPEC § 6.4): `POST /me/notice-mutes { kind }` (204). Optimistic on the cached notice settings
 * when they are loaded; "You won't get “{label}” notices." with Undo (`unmuteNoticeKind`); on failure the settings come
 * back and "Couldn't mute “{label}” notices. Try again." (or the offline sentence). Notices already here stay. The label
 * is `NOTICE_KINDS[kind].label`, never composed. The server refuses a kind that can't be muted (409
 * `notice_kind_not_mutable`) whatever the menu shows.
 */
export function useMuteNoticeKind() {
  const qc = useQueryClient();
  return useMutation<unknown, unknown, NoticeKind, { before: NoticePreferences | undefined }>({
    mutationFn: (kind) => {
      const body: NoticeMuteRequest = { kind };
      return api.post("/api/v1/me/notice-mutes", { body });
    },
    onMutate: async (kind) => {
      await qc.cancelQueries({ queryKey: noticeKeys.preferences });
      const before = qc.getQueryData<NoticePreferences>(noticeKeys.preferences);
      if (before) qc.setQueryData(noticeKeys.preferences, withMuted(before, kind, true));
      return { before };
    },
    onError: (err, kind, context) => {
      if (context?.before) qc.setQueryData(noticeKeys.preferences, context.before);
      const label = NOTICE_KINDS[kind].label;
      toast.error(noticeErrorText(err, `Couldn't mute “${label}” notices. Try again.`));
    },
    onSuccess: (_saved, kind) => {
      toast(`You won't get “${NOTICE_KINDS[kind].label}” notices.`, {
        action: {
          label: "Undo",
          // Its failure is told by unmuteNoticeKind itself.
          onClick: () => void unmuteNoticeKind(qc, kind).catch(() => undefined),
        },
      });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: noticeKeys.preferences }),
  });
}

/**
 * Unmute a kind (Mute's Undo; the settings sheet's Unmute wraps it): `DELETE /me/notice-mutes/:kind` (204), optimistic
 * on the cached settings. A failure puts them back, toasts "Couldn't unmute “{label}”. Try again." (or the offline
 * sentence) and rejects, so a caller can keep its own row; success toasts nothing here.
 */
export async function unmuteNoticeKind(qc: QueryClient, kind: NoticeKind): Promise<void> {
  await qc.cancelQueries({ queryKey: noticeKeys.preferences });
  const before = qc.getQueryData<NoticePreferences>(noticeKeys.preferences);
  if (before) qc.setQueryData(noticeKeys.preferences, withMuted(before, kind, false));
  try {
    await api.del(`/api/v1/me/notice-mutes/${encodeURIComponent(kind)}`);
  } catch (err) {
    if (before) qc.setQueryData(noticeKeys.preferences, before);
    toast.error(noticeErrorText(err, `Couldn't unmute “${NOTICE_KINDS[kind].label}”. Try again.`));
    throw err;
  } finally {
    void qc.invalidateQueries({ queryKey: noticeKeys.preferences });
  }
}

// ---------------------------------------------------------------- notice settings (D-08; UI-SPEC § 6.6)

/**
 * The person's notice settings (`GET /me/notice-preferences`): the daily summary's switch and time, the muted kinds and
 * the zone the summary runs in. Read fresh each time the settings sheet opens (its content mounts with it).
 */
export function useNoticePreferences() {
  return useQuery({
    queryKey: noticeKeys.preferences,
    queryFn: ({ signal }) => api.get("/api/v1/me/notice-preferences", { schema: NoticePreferences, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
    refetchOnMount: "always",
  });
}

/** The toast after a saved settings change (UI-SPEC § 6.6): the summary's switch, else its new time. */
function preferencesSavedText(update: NoticePreferencesUpdate): string {
  if (update.digestEnabled !== undefined)
    return update.digestEnabled ? "Daily summary on" : "Daily summary off";
  return `Daily summary at ${update.digestTime}`;
}

/**
 * Save one settings change at once (D-08; UI-SPEC § 6.6, no Save button): `PUT /me/notice-preferences` with the
 * switch or the time, optimistic on the cached settings. The answer (the whole settings) replaces the cache and toasts
 * "Daily summary on" / "Daily summary off" / "Daily summary at {09:00}"; a failure puts the settings back and toasts
 * "Couldn't save your notice settings." (or the offline sentence). Mutes have their own routes.
 */
export function useUpdateNoticePreferences() {
  const qc = useQueryClient();
  return useMutation<
    NoticePreferences,
    unknown,
    NoticePreferencesUpdate,
    { before: NoticePreferences | undefined }
  >({
    mutationFn: (update) => {
      const body: NoticePreferencesUpdate = update;
      return api.put("/api/v1/me/notice-preferences", { body, schema: NoticePreferences });
    },
    onMutate: async (update) => {
      await qc.cancelQueries({ queryKey: noticeKeys.preferences });
      const before = qc.getQueryData<NoticePreferences>(noticeKeys.preferences);
      if (before) qc.setQueryData<NoticePreferences>(noticeKeys.preferences, { ...before, ...update });
      return { before };
    },
    onError: (err, _update, context) => {
      if (context?.before) qc.setQueryData(noticeKeys.preferences, context.before);
      toast.error(noticeErrorText(err, "Couldn't save your notice settings."));
      void qc.invalidateQueries({ queryKey: noticeKeys.preferences });
    },
    onSuccess: (saved, update) => {
      qc.setQueryData(noticeKeys.preferences, saved);
      toast(preferencesSavedText(update));
    },
  });
}

/**
 * The settings sheet's Unmute (D-07, D-08; UI-SPEC § 6.6): `unmuteNoticeKind` (optimistic: the row leaves at once; a
 * failure brings it back with "Couldn't unmute “{label}”. Try again.") and, once the server agrees, "Unmuted “{label}”.".
 */
export function useUnmuteNoticeKind() {
  const qc = useQueryClient();
  return useMutation<void, unknown, NoticeKind | readonly NoticeKind[]>({
    // One settings row may stand for several kinds of the same label (07.26: Connector decisions): each is unmuted in
    // turn, the first failure stops and is told, and the row's label is toasted once.
    mutationFn: async (kinds) => {
      for (const kind of typeof kinds === "string" ? [kinds] : kinds) await unmuteNoticeKind(qc, kind);
    },
    onSuccess: (_saved, kinds) => {
      const first = typeof kinds === "string" ? kinds : kinds[0];
      if (first) toast(`Unmuted “${NOTICE_KINDS[first].label}”.`);
    },
  });
}

/**
 * The person's zone for notice times (D-18; UI-SPEC § 10.3): the stored zone when this browser knows it, else the
 * browser's, else UTC; and the browser's own zone, so a time of day can say whose clock it is.
 */
export function useNoticeZone(): { timeZone: string; browserZone: string | undefined } {
  const me = useMe({ enabled: false });
  const browserZone = deviceTimeZone() ?? undefined;
  const stored = me.data?.timeZone;
  const timeZone = stored && isKnownTimeZone(stored) ? stored : (browserZone ?? "UTC");
  return { timeZone, browserZone };
}

/** The toast after a failed notice action: the offline sentence when the browser can't reach the server. */
export function noticeErrorText(err: unknown, fallback: string): string {
  if (isApiError(err) && err.isNetwork) return "You're offline. Try again when you're back online.";
  return fallback;
}
