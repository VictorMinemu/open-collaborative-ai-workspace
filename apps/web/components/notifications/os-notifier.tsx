"use client";

import {
  decideNotify,
  EphemeralTypes,
  EventTypes,
  INSTALLED_WORKSPACE_ORIGIN,
  type MeResponse,
  MessageNotifyEvent,
  type Notice,
  NoticeCreatedEvent,
  type NoticePreferences,
  NoticesClearedEvent,
  NoticeUpdatedEvent,
  NotificationCreatedEvent,
  type NotificationPrefsUpdatedEvent,
  type NotificationReadEvent,
  WorkSession,
  WorkSessionAccessChanged,
  WorkSessionDetail,
  WorkSessionRemovedEvent,
  type WorkspaceBridge,
  WorkspaceHistory,
  workspaceViewerKey,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { hasApprovalPush } from "@/lib/approval-push";
import { badgeRowOf, useChannels } from "@/lib/chat-queries";
import { getRuntimeConfig } from "@/lib/config";
import { fetchNotice, noticeHref, noticeKeys } from "@/lib/notice-queries";
import {
  applyNotificationCreated,
  applyNotificationPrefsUpdated,
  applyNotificationRead,
  dndActive,
  notifKeys,
  prefsOf,
  unreadOf,
  useNotificationPrefs,
  useNotifications,
} from "@/lib/notification-queries";
import {
  dismissApprovalPopup,
  dismissOsPopup,
  focusedConversationOf,
  noticePopupOf,
  notificationPath,
  notificationPermission,
  osNotificationTitle,
  POPUP_NOTICE_KINDS,
  STALE_MS,
  shouldPopup,
  showOsNotification,
  titleWithCount,
  workAlertOf,
} from "@/lib/os-notifications";
import { permalinkPath } from "@/lib/permalink";
import { queryKeys, signedInMe, useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";

// Only the primary preload has the installed route subscription. The detached bridge
// has initial() instead. Neither an isDesktop flag nor a route parameter proves ownership.
function primaryWorkspace(qc: QueryClient) {
  const { apiUrl, workspace } = getRuntimeConfig();
  const viewer = workspace?.viewer;
  const state = qc.getQueryState<MeResponse>(queryKeys.me);
  const me = state && signedInMe(state);
  if (
    apiUrl !== INSTALLED_WORKSPACE_ORIGIN ||
    window.location?.href !== `${INSTALLED_WORKSPACE_ORIGIN}/login` ||
    !window.ocwDesktop?.isDesktop ||
    !window.ocwRoutes?.subscribe ||
    window.ocwRoutes.initial ||
    !viewer ||
    !me ||
    viewer.organizationId !== me.organization.id ||
    viewer.userId !== me.user.id ||
    viewer.sessionId !== me.sessionId
  )
    return null;
  return { workspace, viewer, account: [apiUrl, viewer.organizationId, viewer.userId].join("/") };
}

type Primary = NonNullable<ReturnType<typeof primaryWorkspace>>;
type WorkAlert = NonNullable<ReturnType<typeof workAlertOf>>;
type Pending = {
  qc: QueryClient;
  workspace: WorkspaceBridge;
  changed: Set<string>;
  refresh: Set<string>;
  retire(): void;
};
interface OpenAlert {
  qc: QueryClient;
  active: Primary;
  id: string;
  kind: Notice["kind"];
  alert: WorkAlert;
  expires: number;
  activating: boolean;
  navigate(path: string): void;
  close(): void;
}
interface Deliveries {
  pending: Map<string, Pending>;
  completed: Map<string, number>;
  open: Map<string, OpenAlert>;
}

// The primary renderer owns these bounded maps across shell remounts and reconnects.
const windows = new WeakMap<Window, Deliveries>();
function deliveries() {
  let state = windows.get(window);
  if (!state) {
    state = { pending: new Map(), completed: new Map(), open: new Map() };
    windows.set(window, state);
  }
  return state;
}

/** Claim only an authorized event, immediately before invoking the OS. Failure releases the claim. */
function showOnce(owner: Primary, event: WorkAlert["event"], sourceId: string, show: () => boolean) {
  const { completed } = deliveries();
  const now = Date.now();
  for (const [key, until] of completed) if (until <= now) completed.delete(key);
  const key = [owner.account, event, sourceId.toLowerCase()].join("/");
  if (completed.has(key) || completed.size >= 2048) return;
  completed.set(key, now + STALE_MS);
  if (!show()) completed.delete(key);
}

function eligible(qc: QueryClient, active: Primary, kind: Notice["kind"], expires: number) {
  if (
    primaryWorkspace(qc)?.workspace !== active.workspace ||
    !(Date.now() < expires) ||
    notificationPermission() !== "granted" ||
    !qc.getQueryData(notifKeys.prefs)
  )
    return false;
  const prefs = prefsOf(qc);
  const notices = qc.getQueryData<NoticePreferences>(noticeKeys.preferences);
  if (kind === "work_session.follow" && (notices?.digestEnabled || notices?.mutedKinds.includes(kind)))
    return false;
  return prefs.desktopEnabled && !dndActive(prefs);
}

// Keep a denial sticky for the lifetime of one read, even if the same account
// or preferences are restored before that read resolves.
function watchEligibility(
  qc: QueryClient,
  active: Primary,
  kind: Notice["kind"],
  expires: number,
  retire: () => void,
) {
  return qc.getQueryCache().subscribe(({ query }) => {
    const key = query.queryKey[0];
    if (
      (key === queryKeys.me[0] || key === notifKeys.prefs[0] || key === noticeKeys.preferences[0]) &&
      !eligible(qc, active, kind, expires)
    )
      retire();
  });
}

function present(
  qc: QueryClient,
  active: Primary,
  id: string,
  kind: Notice["kind"],
  alert: WorkAlert,
  expires: number,
  navigate: OpenAlert["navigate"],
) {
  const { open } = deliveries();
  const cleanup = () => {
    if (open.get(id) !== entry) return;
    open.delete(id);
    clearTimeout(timer);
    unsubscribe();
  };
  const entry: OpenAlert = {
    qc,
    active,
    id,
    kind,
    alert,
    expires,
    activating: false,
    navigate,
    close() {
      if (open.get(id) !== entry) return;
      cleanup();
      dismissOsPopup(id);
    },
  };
  const timer = setTimeout(entry.close, Math.max(0, expires - Date.now()));
  const unsubscribe = watchEligibility(qc, active, kind, expires, entry.close);
  open.set(id, entry);
  const shown = showOsNotification({
    id,
    title: alert.title,
    body: alert.body,
    tracked: true,
    authorizeFocus: true,
    onClose: () => {
      if (!entry.activating) cleanup();
    },
    onClick: () => void activate(id),
  });
  if (!shown) cleanup();
  return shown;
}

async function currentNotice(item: Pick<OpenAlert, "qc" | "active" | "kind" | "expires" | "id" | "alert">) {
  const { qc, active, kind, expires, id, alert } = item;
  if (!eligible(qc, active, kind, expires)) return null;
  const { notice, workApproval } = await fetchNotice(id, undefined, "workAlert");
  const next = workAlertOf(notice, active.viewer.userId, workApproval);
  if (
    !next ||
    notice.id !== id ||
    notice.kind !== kind ||
    next.sessionId !== alert.sessionId ||
    next.sourceId !== alert.sourceId ||
    next.event !== alert.event ||
    Date.parse(notice.createdAt) + STALE_MS !== expires ||
    !eligible(qc, active, kind, expires)
  )
    return null;
  return notice;
}

/** The OS callback carries only the notice ID. Keep its invalidation handlers live until
 * both owner reads and the session read have settled, including a late reply after logout. */
async function activate(id: string) {
  const { open } = deliveries();
  const item = open.get(id);
  if (!item || item.activating) return;
  item.activating = true;
  const { alert, active, qc, kind, expires } = item;
  const current = () => open.get(id) === item && eligible(qc, active, kind, expires);
  try {
    const notice = await currentNotice(item);
    if (!notice || !current()) return;
    const detail = await api.get(`/api/v1/work-sessions/${encodeURIComponent(alert.sessionId)}`, {
      schema: WorkSessionDetail,
    });
    // A successful detail read is the server's read decision. A follower may have no control grants.
    if (
      !current() ||
      detail.session.id !== alert.sessionId ||
      (kind === "work_session.follow" && !detail.following)
    )
      return;
    if (
      alert.event === "waiting_approval" &&
      !detail.approvals.some(
        (request) =>
          request.id === alert.sourceId &&
          request.workSessionId === alert.sessionId &&
          request.status === "pending" &&
          (kind !== "approval.waiting" || request.canDecide === true),
      )
    )
      return;
    // Resolve the same source again in case it expired or was answered during the detail read.
    const final = await currentNotice(item);
    const path = final && noticeHref(final);
    if (!path || !current()) return;
    window.focus();
    item.navigate(path);
  } catch {
    // A stale click reveals no destination and never makes a decision.
  } finally {
    item.close();
  }
}

function refreshOpen(qc: QueryClient, sessionId?: string) {
  // An approval may finish before its first lookup returns. We cannot know the
  // session until the response arrives, so defer a bounded exact-source recheck.
  const owner = primaryWorkspace(qc);
  if (!owner) return;
  const { pending, open } = deliveries();
  for (const read of pending.values()) {
    if (read.workspace !== owner.workspace) continue;
    read.refresh.add(sessionId && read.refresh.size < 64 ? sessionId : "*");
  }
  for (const item of open.values()) {
    if (
      item.qc !== qc ||
      (sessionId && (item.alert.sessionId !== sessionId || item.alert.event !== "waiting_approval"))
    )
      continue;
    void currentNotice(item).then((notice) => {
      if (!notice) item.close();
    }, item.close);
  }
}

function invalidateWork(qc: QueryClient, filter: { id?: string; sessionId?: string } = {}) {
  const { pending, open } = deliveries();
  const owner = primaryWorkspace(qc);
  if (!owner) return;
  for (const [key, read] of pending) {
    if (read.workspace !== owner.workspace) continue;
    if (filter.sessionId && read.changed.size < 64) read.changed.add(filter.sessionId);
    else if (!filter.id || key === `${owner.account}/${filter.id}`) read.retire();
  }
  for (const item of open.values())
    if (
      item.active.workspace === owner.workspace &&
      (!filter.id || item.id === filter.id) &&
      (!filter.sessionId || filter.sessionId === item.alert.sessionId)
    )
      item.close();
}

async function onWorkNotice(
  qc: QueryClient,
  ev: NoticeCreatedEvent,
  topic: string,
  path: { current: string | null },
  navigate: OpenAlert["navigate"],
): Promise<Notice | undefined> {
  const active = primaryWorkspace(qc);
  if (!active || topic !== `user:${active.viewer.userId}`) return;
  const { pending } = deliveries();
  const id = ev.noticeId;
  const key = `${active.account}/${id}`;
  if (pending.size >= 64 || pending.get(key)?.workspace === active.workspace) return;
  pending.get(key)?.retire();
  const read: Pending = {
    qc,
    workspace: active.workspace,
    changed: new Set(),
    refresh: new Set(),
    retire() {
      if (pending.get(key) !== read) return;
      pending.delete(key);
      unsubscribe();
    },
  };
  // The authoritative expiry arrives with the private notice.
  const unsubscribe = watchEligibility(qc, active, ev.kind, Infinity, read.retire);
  pending.set(key, read);
  const current = () => pending.get(key) === read && primaryWorkspace(qc)?.workspace === active.workspace;
  try {
    // Direct approvals can also be unrelated to Work Zone. Classify the private link first.
    if (ev.kind === "approval.waiting") {
      const item = await fetchNotice(id);
      if (!current() || item.id !== id || item.kind !== ev.kind) return;
      if (item.link?.kind !== "work_approval") return item;
    }
    const { notice, workApproval } = await fetchNotice(id, undefined, "workAlert");
    if (!current() || notice.id !== id || notice.kind !== ev.kind) return;
    const alert = workAlertOf(notice, active.viewer.userId, workApproval);
    const expires = Date.parse(notice.createdAt) + STALE_MS;
    if (!alert || read.changed.has(alert.sessionId) || !eligible(qc, active, notice.kind, expires)) return;
    const changed = () =>
      read.refresh.has("*") || (alert.event === "waiting_approval" && read.refresh.has(alert.sessionId));
    if (changed()) {
      read.refresh.clear();
      const fresh = await currentNotice({ qc, active, kind: notice.kind, id, alert, expires });
      if (!fresh || !current() || changed() || read.changed.has(alert.sessionId)) return;
    }
    const latest = WorkspaceHistory.safeParse(window.history?.state).data;
    const route = latest?.viewer === workspaceViewerKey(active.viewer) ? latest.href : path.current;
    if (
      !shouldPopup({
        popup: true,
        isDesktop: true,
        prefs: prefsOf(qc),
        conversationId: alert.sessionId,
        focusedConversationId: route?.match(/^\/work-zone\/([^/?#]+)/)?.[1] ?? null,
        visible: document.visibilityState === "visible",
      })
    )
      return;
    showOnce(active, alert.event, alert.sourceId, () =>
      present(qc, active, id, notice.kind, alert, expires, navigate),
    );
  } catch {
    // A stale or refused lookup discloses nothing and never reserves its source.
  } finally {
    read.retire();
  }
}

/**
 * The app-wide listener of OS notifications (CHAT-10, D-02), mounted once in the AppShell so it runs on every page
 * while the web app or the desktop app is open. It shares the tab's one `user:<me>` subscription with the chat
 * sidebar (same snapshot cursor, so neither skips the other's frames) and keeps the inbox cache live everywhere.
 * The server decided `popup` (DND, mute, level); here only the desktop/web toggle and "already in front" apply
 * (`shouldPopup`). Each pop-up is tagged with its notification id and shown once per tab (Pitfall 12). Level "all"
 * channels arrive as ephemeral `message.notify` (tag = message id). Two notice kinds pop up from `notice.created`
 * (07.24 D-30, R13): an agent opening a chat and a reminder (tag = notice id). It also keeps the tab title count and the
 * desktop app's dock/taskbar badge.
 */
export function OsNotifier(): null {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  // The prefs are needed before the first pop-up; the channel snapshot gives the stream cursor the sidebar uses.
  useNotificationPrefs();
  const channels = useChannels();
  const [cursor, setCursor] = useState<number | null>(null);
  if (cursor === null && channels.data) setCursor(channels.data.userSeq ?? 0);
  const dismissed = useRef(new Set<string>());
  const shown = useRef(new Set<string>());
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  const visibleNow = () => document.visibilityState === "visible";
  const isDesktop = () => !!window.ocwDesktop?.isDesktop;

  const onFrame = (frame: TopicFrame) => {
    if (!userId || frame.topic !== `user:${userId}`) return;
    if (frame.type === EventTypes.workSessionUpdated) {
      const current = WorkSession.safeParse(frame.data).data;
      if (current) refreshOpen(qc, current.id);
      return;
    }
    if (frame.type === EventTypes.workSessionRemoved || frame.type === EventTypes.workSessionAccessChanged) {
      const sessionId =
        frame.type === EventTypes.workSessionRemoved
          ? WorkSessionRemovedEvent.safeParse(frame.data).data?.id
          : WorkSessionAccessChanged.safeParse(frame.data).data?.sessionId;
      if (sessionId) invalidateWork(qc, { sessionId });
      return;
    }
    if (
      frame.op === "ev" &&
      frame.type === EventTypes.noticesCleared &&
      NoticesClearedEvent.safeParse(frame.data).success
    ) {
      invalidateWork(qc);
      return;
    }
    if (frame.op === "eph" && frame.type === EphemeralTypes.messageNotify) {
      onMessageNotify(frame.data);
      return;
    }
    if (frame.op !== "ev") return;
    if (frame.type === EventTypes.notificationPrefsUpdated) {
      applyNotificationPrefsUpdated(qc, frame.data as NotificationPrefsUpdatedEvent);
      return;
    }
    if (frame.type === EventTypes.notificationRead) {
      applyNotificationRead(qc, frame.data as NotificationReadEvent);
      return;
    }
    if (frame.type === EventTypes.noticeUpdated) {
      const update = NoticeUpdatedEvent.safeParse(frame.data);
      if (update.success && update.data.state !== "open") invalidateWork(qc, { id: update.data.noticeId });
      if (update.success && update.data.state === "done") {
        shown.current.add(update.data.noticeId);
        dismissed.current.add(update.data.noticeId);
        dismissApprovalPopup(update.data.noticeId);
      }
      return;
    }
    if (frame.type === EventTypes.noticeCreated) {
      void onNoticeCreated(frame.data, frame.seq, frame.topic);
      return;
    }
    if (frame.type !== EventTypes.notificationCreated) return;
    const ev = NotificationCreatedEvent.safeParse(frame.data).data;
    if (!ev) return;
    const n = ev.notification;
    applyNotificationCreated(qc, ev);
    if (shown.current.has(n.id)) return;
    shown.current.add(n.id);
    if (Date.now() - Date.parse(n.createdAt) > STALE_MS) return;
    const pop = shouldPopup({
      popup: ev.popup,
      isDesktop: isDesktop(),
      prefs: prefsOf(qc),
      focusedConversationId: focusedConversationOf(pathRef.current),
      conversationId: n.conversation.id,
      visible: visibleNow(),
    });
    if (!pop) return;
    const show = () =>
      showOsNotification({
        id: n.id,
        title: osNotificationTitle(n.actor, n.conversation, n.kind),
        body: n.snippet,
        onClick: () => router.push(notificationPath(n)),
      });
    const primary = n.kind === "mention" ? primaryWorkspace(qc) : null;
    if (primary) showOnce(primary, "mention", n.messageId, show);
    else show();
  };

  /**
   * `message.notify` (ephemeral, level "all"): the server already decided with the prefs it had; this tab decides
   * again with what it holds now (a DND or level change from another device may be newer), then applies its toggle.
   */
  const onMessageNotify = (data: unknown) => {
    const parsed = MessageNotifyEvent.safeParse(data);
    if (!parsed.success) return;
    const ev = parsed.data;
    if (shown.current.has(ev.messageId)) return;
    shown.current.add(ev.messageId);
    const prefs = prefsOf(qc);
    const row = badgeRowOf(qc, ev.conversation.id);
    const { popup } = decideNotify({
      event: "message",
      conversationKind: "channel",
      level: row?.notifyLevel ?? "default",
      defaultLevel: prefs.defaultLevel,
      muted: row?.muted ?? false,
      dndActive: dndActive(prefs),
      actorKind: ev.actor.kind,
    });
    const pop = shouldPopup({
      popup,
      isDesktop: isDesktop(),
      prefs,
      focusedConversationId: focusedConversationOf(pathRef.current),
      conversationId: ev.conversation.id,
      visible: visibleNow(),
    });
    if (!pop) return;
    showOsNotification({
      id: ev.messageId,
      title: osNotificationTitle(ev.actor, ev.conversation),
      body: ev.snippet,
      onClick: () => router.push(permalinkPath({ id: ev.conversation.id, kind: "channel" }, ev.messageId)),
    });
  };

  /**
   * Approved notice kinds include reminders, agent-opened chats and waiting approvals (ADR-0067).
   * The frame carries ids only, so the notice is read by id under the person's session. History before
   * this tab's snapshot and notices older than `STALE_MS` stay quiet. The server decided nothing about the pop-up: Do
   * not disturb applies here, with the toggle, the conversation in front and visibility (`shouldPopup`).
   */
  const onNoticeCreated = async (data: unknown, seq: number, topic: string) => {
    const parsed = NoticeCreatedEvent.safeParse(data);
    if (!parsed.success) return;
    const ev = parsed.data;
    if (ev.silent || !POPUP_NOTICE_KINDS.has(ev.kind)) return;
    if (cursor !== null && seq <= cursor) return;
    if (shown.current.has(ev.noticeId)) return;
    let notice: Notice;
    if (ev.kind === "work_session.follow" || (ev.kind === "approval.waiting" && primaryWorkspace(qc))) {
      const ordinary = await onWorkNotice(qc, ev, topic, pathRef, (path) => router.push(path));
      if (!ordinary || shown.current.has(ev.noticeId)) return;
      notice = ordinary;
      shown.current.add(ev.noticeId);
    } else {
      shown.current.add(ev.noticeId);
      try {
        notice = await fetchNotice(ev.noticeId);
      } catch {
        return;
      }
    }
    if (
      notice.id !== ev.noticeId ||
      notice.kind !== ev.kind ||
      Date.now() - Date.parse(notice.createdAt) > STALE_MS
    )
      return;
    if (notice.kind === "approval.waiting" && !isDesktop() && (await hasApprovalPush())) return;
    if (dismissed.current.has(notice.id)) return;
    const pop = noticePopupOf(notice);
    if (!pop) return;
    const prefs = prefsOf(qc);
    const show = shouldPopup({
      popup: !dndActive(prefs),
      isDesktop: isDesktop(),
      prefs,
      focusedConversationId: focusedConversationOf(pathRef.current),
      conversationId: pop.conversationId,
      visible: visibleNow(),
    });
    if (!show) return;
    showOsNotification({
      id: notice.id,
      title: pop.title,
      ...(notice.kind === "approval.waiting" ? { tracked: true } : {}),
      body: pop.body,
      onClick: () => router.push(pop.path ?? "/agent/notices"),
    });
  };

  useTopic(
    userId && cursor !== null ? `user:${userId}` : null,
    onFrame,
    cursor ?? undefined,
    () => refreshOpen(qc),
    { onRevoked: () => invalidateWork(qc) },
  );

  // The tab title shows the unread Mentions count, "(2) …" (Next sets titles on navigation: re-apply after it).
  const mentions = useNotifications("mentions");
  const count = unreadOf(mentions.data);
  useEffect(() => {
    const apply = () => {
      const next = titleWithCount(document.title, count);
      if (next !== document.title) document.title = next;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    // The desktop app mirrors it on the dock/taskbar badge (one validated IPC channel; older builds lack it).
    void window.ocwDesktop?.setBadgeCount?.(count).catch(() => {});
    return () => observer.disconnect();
  }, [count]);
  // A renderer can be detached before the sign-out query is cleared. Keep
  // completed occurrence IDs across remounts, but retire this client's handlers.
  useEffect(
    () => () => {
      const { pending, open } = deliveries();
      for (const read of pending.values()) if (read.qc === qc) read.retire();
      for (const item of open.values()) if (item.qc === qc) item.close();
    },
    [qc],
  );
  // Signing out unmounts the shell: leave a clean title and badge behind.
  useEffect(
    () => () => {
      document.title = titleWithCount(document.title, 0);
      void window.ocwDesktop?.setBadgeCount?.(0).catch(() => {});
    },
    [],
  );

  return null;
}
