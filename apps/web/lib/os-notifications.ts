import { type MessageAuthor, type Notice, type NotificationPrefs, UNREAD_CAP } from "@ocw/contracts";
import { permalinkPath } from "./permalink";

/**
 * OS notifications while the web app or the desktop app runs (CHAT-10, D-02): the Web Notifications API, which the
 * Electron renderer supports too, so there is one code path. No service worker, no push subscription: a closed tab
 * gets nothing (closed-tab Web Push is deferred, P-12). Permission is asked only from a click handler, never on
 * load. Each pop-up's `tag` is the notification id, so the same browser replaces instead of stacking (Pitfall 12).
 */

export type OsPermission = "granted" | "denied" | "default" | "unsupported";

/** A frame replayed after a long disconnection is history, not news: no pop-up or toast for anything older than this. */
export const STALE_MS = 10 * 60_000;

function api(): typeof Notification | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { Notification?: typeof Notification }).Notification;
}

/** The browser's permission for this origin, or "unsupported" (no API, or during SSR). */
export function notificationPermission(): OsPermission {
  return api()?.permission ?? "unsupported";
}

/** Asks for permission. Call ONLY from a click handler (a user gesture). */
export async function requestNotificationPermission(): Promise<NotificationPermission> {
  const N = api();
  if (!N) return "denied";
  return N.requestPermission();
}

/**
 * Whether this tab shows a pop-up. The server decided `popup` (DND, mute, level); the client applies only its own
 * toggle (desktop inside the desktop app, web otherwise) and skips the conversation already in front of the member.
 * A pop-up without a conversation (`null`, a reminder) is never "already in front".
 */
export function shouldPopup(i: {
  popup: boolean;
  isDesktop: boolean;
  prefs: NotificationPrefs;
  focusedConversationId: string | null;
  conversationId: string | null;
  visible: boolean;
}): boolean {
  if (!i.popup) return false;
  if (!(i.isDesktop ? i.prefs.desktopEnabled : i.prefs.webEnabled)) return false;
  if (i.visible && i.conversationId !== null && i.focusedConversationId === i.conversationId) return false;
  return true;
}

/** The notice kinds that pop up (07.24 D-30, UI-SPEC § 9.3): an agent opening a chat, and a reminder coming due. */
export const POPUP_NOTICE_KINDS: ReadonlySet<Notice["kind"]> = new Set([
  "system.agent_chat_opened",
  "reminder",
]);

const REMINDER_POPUP_BODY_MAX = 120;

export interface NoticePopup {
  title: string;
  body: string | undefined;
  /** Where clicking it leads; none for a reminder (the notifier opens the Notices page). */
  path: string | undefined;
  /** The conversation it is about, for the "already in front" gate; null for a reminder. */
  conversationId: string | null;
}

/**
 * The OS pop-up of a notice, or null when it has none (07.24 D-30, R13). The title is the server-composed notice title,
 * never re-composed here: "Nova opened «Q1 launch plan»" with no body, opening the chat; "Reminder «{name}»" with the
 * note's first 120 characters (the person's own note). Silent notices and every other kind never pop up.
 */
export function noticePopupOf(notice: Notice): NoticePopup | null {
  if (notice.silent || !POPUP_NOTICE_KINDS.has(notice.kind)) return null;
  if (notice.kind === "reminder") {
    const body = notice.body ? Array.from(notice.body).slice(0, REMINDER_POPUP_BODY_MAX).join("") : undefined;
    return { title: notice.title, body, path: undefined, conversationId: null };
  }
  const link = notice.link;
  if (link?.kind !== "conversation" && link?.kind !== "message") {
    return { title: notice.title, body: undefined, path: undefined, conversationId: null };
  }
  const chat = { id: link.conversationId, kind: "agent_chat" } as const;
  const path =
    link.kind === "message"
      ? permalinkPath(chat, link.messageId)
      : `/agent/c/${encodeURIComponent(link.conversationId)}`;
  return { title: notice.title, body: undefined, path, conversationId: link.conversationId };
}

/** Shows one pop-up (a no-op without permission or the API). Clicking it focuses the app and runs `onClick`. */
export function showOsNotification(i: {
  id: string;
  title: string;
  body?: string | undefined;
  onClick(): void;
}): void {
  const N = api();
  if (N?.permission !== "granted") return;
  try {
    const n = new (N as typeof Notification)(i.title, { body: i.body, tag: i.id, silent: false });
    n.onclick = () => {
      window.focus();
      i.onClick();
      n.close?.();
    };
  } catch {
    // Some platforms (Android Chrome) only show notifications through a service worker, which D-02 rules out.
  }
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CHAT_ROUTE = new RegExp(`^/chat/(?:dm/)?(${UUID})(?:/|$)`, "i");
/** 07.23 (D-01): an agent chat at `/agent/c/<id>` or `/agent/<botId>/c/<id>`. */
const AGENT_CHAT_ROUTE = new RegExp(`^/agent/(?:${UUID}/)?c/(${UUID})(?:/|$)`, "i");

/** The conversation a chat route shows (a channel, DM or group, or an agent chat), or null. */
export function focusedConversationOf(pathname: string | null): string | null {
  return pathname?.match(CHAT_ROUTE)?.[1] ?? pathname?.match(AGENT_CHAT_ROUTE)?.[1] ?? null;
}

const PREFIX = /^\(\d+\+?\)\s/;

/** `(N) title` (99+ at the cap); 0 removes the prefix. */
export function titleWithCount(title: string, n: number): string {
  const bare = title.replace(PREFIX, "");
  if (n <= 0) return bare;
  return `(${n >= UNREAD_CAP ? "99+" : n}) ${bare}`;
}

/**
 * "Ada Lovelace in #design"; a DM is just the person (its label already names them). An agent chat (07.23) reads like
 * a DM, the agent alone, except the first message of a chat the agent opened: "Nova opened «Q1 launch plan»" (D-13,
 * U-6: the agent's name, so a person with two agents knows which one). `kind` is the notification's kind.
 */
export function osNotificationTitle(
  actor: Pick<MessageAuthor, "displayName">,
  conversation: { kind: string; label: string },
  kind?: string,
): string {
  if (kind === "agent_chat_opened") return `${actor.displayName} opened «${conversation.label}»`;
  if (conversation.kind === "dm" || conversation.kind === "agent_chat") return actor.displayName;
  return `${actor.displayName} in ${conversation.label}`;
}

/**
 * Where a notification opens (the OS pop-up's click and the inbox row): a chat the agent opened at `/agent/c/<id>`
 * (UI-SPEC § 5.7), any other agent chat notification at its message there, an AI chat at its page (06-08), anything
 * else at the message's permalink.
 */
export function notificationPath(n: {
  kind: string;
  conversation: { id: string; kind: string };
  messageId: string;
  threadRootId: string | null;
}): string {
  const c = n.conversation;
  if (c.kind === "agent_chat" && n.kind === "agent_chat_opened")
    return `/agent/c/${encodeURIComponent(c.id)}`;
  if (c.kind === "ai_chat") return `/chat/ai/${c.id}`;
  const kind = c.kind === "channel" || c.kind === "group" || c.kind === "agent_chat" ? c.kind : "dm";
  return permalinkPath({ id: c.id, kind }, n.messageId, n.threadRootId);
}

// ---------------------------------------------------------------- do not disturb (CHAT-10)

export type DndPreset = "30m" | "1h" | "2h" | "tomorrow";

export const DND_PRESETS: ReadonlyArray<{ id: DndPreset; label: string }> = [
  { id: "30m", label: "30 minutes" },
  { id: "1h", label: "1 hour" },
  { id: "2h", label: "2 hours" },
  { id: "tomorrow", label: "Until tomorrow, 09:00" },
];

/** When a preset ends, as an ISO instant ("tomorrow" is 09:00 tomorrow in the member's local time). */
export function dndPresetUntil(preset: DndPreset, now = new Date()): string {
  const minutes = { "30m": 30, "1h": 60, "2h": 120 } as const;
  if (preset !== "tomorrow") return new Date(now.getTime() + minutes[preset] * 60_000).toISOString();
  const t = new Date(now);
  t.setDate(t.getDate() + 1);
  t.setHours(9, 0, 0, 0);
  return t.toISOString();
}

const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "16:05", "tomorrow 09:00" or "Mon 12 Oct, 09:00" (local time). */
export function formatDndUntil(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (sameDay(d, now)) return hhmm(d);
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(d, tomorrow)) return `tomorrow ${hhmm(d)}`;
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return `${day}, ${hhmm(d)}`;
}
