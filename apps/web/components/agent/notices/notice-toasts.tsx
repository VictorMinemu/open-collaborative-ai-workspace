"use client";

import {
  BACKGROUND_ATTENTION,
  type ChannelList,
  EventTypes,
  type Notice,
  NoticeCreatedEvent,
  NoticeUpdatedEvent,
  topic,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { currentBackgroundViewer, useBackgroundViewer } from "@/lib/background-viewer";
import { chatKeys, useChannels } from "@/lib/chat-queries";
import { windowChatId } from "@/lib/chat-window";
import { fetchNotice, isUnseen, noticeHref, useUpdateNotice } from "@/lib/notice-queries";
import { isQuestionShown, onQuestionShown } from "@/lib/open-questions";
import { focusedConversationOf, STALE_MS } from "@/lib/os-notifications";
import { useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import { noticesPath } from "../model";

/**
 * Toasts for new notices (07.24 D-08; UI-SPEC § 9.1, B2 "quiet by default"): a person learns of a new notice where she
 * is, once. One toast per arrival (title, for agent and reminder notices the body's first line, Open); three or more
 * within 5 s become one "{n} new notices"; nothing on the Notices page (the row arrives live there), for silent notices
 * (the daily summary gathers them), in a chat window (`?window=1`, one surface notifies) or over the conversation the
 * notice leads to, nor for an approval whose question this page already shows. A notice back from its snooze (`notice.updated` with `returned`) is announced like a new one. Frames
 * carry ids only (D-25): the toast reads the notice under the person's session before it shows a word.
 */

/** Three or more arrivals within this window toast as one. */
export const NOTICE_BURST_WINDOW_MS = 5_000;
export const NOTICE_BURST_MIN = 3;
/** A reminder exists to interrupt: its toast stays longer. */
export const REMINDER_TOAST_MS = 10_000;
/** The one burst toast (a later arrival in the same burst updates it in place). */
export const NOTICE_BURST_TOAST_ID = "notice-toast-burst";
const DESCRIPTION_MAX = 80;

const toastIdOf = (noticeId: string) => `notice-toast-${noticeId}`;

/** A notice read after its frame, with the moment its frame arrived. */
export interface NoticeArrival {
  notice: Notice;
  at: number;
}

export type NoticeToastStep =
  | { kind: "none" }
  | {
      kind: "single";
      id: string;
      noticeId: string;
      title: string;
      description: string | undefined;
      href: string;
      duration: number | undefined;
    }
  | { kind: "burst"; id: typeof NOTICE_BURST_TOAST_ID; title: string; href: string; replaces: string[] };

/** The body's first line, at most 80 characters ("…" included); only agent notes and reminders have one to show. */
function descriptionOf(n: Notice): string | undefined {
  if (n.source !== "agent" && n.source !== "reminder") return undefined;
  const line = n.body?.split("\n", 1)[0]?.trim();
  if (!line) return undefined;
  const chars = Array.from(line);
  if (chars.length <= DESCRIPTION_MAX) return line;
  const cut = chars.slice(0, DESCRIPTION_MAX - 1).join("");
  return `${cut.trimEnd()}…`;
}

/** The conversation a notice leads to, if any. */
function conversationOf(n: Notice): string | null {
  return n.link?.kind === "conversation" || n.link?.kind === "message" ? n.link.conversationId : null;
}

/** The approval a notice asks for, if any. */
const approvalOf = (n: Notice): string | null => (n.link?.kind === "approval" ? n.link.approvalId : null);

/** The page now shows the question itself: its toast, if it came first, goes. */
export function dismissAnswerable(arrivals: readonly NoticeArrival[], approvalId: string): void {
  for (const { notice } of arrivals)
    if (approvalOf(notice) === approvalId) toast.dismiss(toastIdOf(notice.id));
}

/**
 * What the newest of `notices` (the arrivals of the last moments, oldest first) shows: nothing, its own toast, or the
 * burst toast that replaces the singles of the arrivals within the last 5 s. A notice already seen, done or snoozed by
 * the time it was read, a silent one, one whose conversation is in front, any notice on the Notices page and anything
 * in a chat window stay quiet, and quiet arrivals never count towards a burst.
 */
export function noticeToastPlan(i: {
  notices: readonly NoticeArrival[];
  pathname: string;
  windowMode: boolean;
  now: number;
  isChannel?: (conversationId: string) => boolean;
}): NoticeToastStep {
  const none = { kind: "none" } as const;
  const latest = i.notices.at(-1);
  if (!latest || i.windowMode) return none;
  if (i.pathname === noticesPath || i.pathname.startsWith(`${noticesPath}/`)) return none;
  const focused = focusedConversationOf(i.pathname);
  const onPage = (n: Notice) => {
    const approvalId = approvalOf(n);
    return approvalId !== null && isQuestionShown(approvalId);
  };
  const toastable = (n: Notice) =>
    isUnseen(n) && (focused === null || conversationOf(n) !== focused) && !onPage(n);
  if (!toastable(latest.notice)) return none;

  const recent = i.notices.filter((a) => i.now - a.at <= NOTICE_BURST_WINDOW_MS && toastable(a.notice));
  if (recent.length >= NOTICE_BURST_MIN) {
    return {
      kind: "burst",
      id: NOTICE_BURST_TOAST_ID,
      title: `${recent.length} new notices`,
      href: noticesPath,
      replaces: recent.filter((a) => a !== latest).map((a) => toastIdOf(a.notice.id)),
    };
  }
  const n = latest.notice;
  return {
    kind: "single",
    id: toastIdOf(n.id),
    noticeId: n.id,
    title: n.recovery !== undefined ? BACKGROUND_ATTENTION : n.title,
    description: n.recovery !== undefined ? undefined : descriptionOf(n),
    href: noticeHref(n, i.isChannel) ?? noticesPath,
    duration: n.kind === "reminder" ? REMINDER_TOAST_MS : undefined,
  };
}

export interface NoticeToastContext {
  current?: () => boolean;
  /** The `user:` stream's seq at the snapshot this tab started from: anything at or before it is history. */
  cursor: number;
  /** Frames already handled (`topic:seq`, the durable event's identity: a replay never repeats a toast). */
  seen: Set<string>;
  /** The recent arrivals (pruned here to the burst window). */
  arrivals: NoticeArrival[];
  now(): number;
  where(): { pathname: string; windowMode: boolean; isChannel: (conversationId: string) => boolean };
  /** Follows a toast's Open: to `href`, marking `notice` seen (null for the burst toast). */
  open(notice: Notice | null, href: string): void;
}

/** The notice id a frame announces: a new notice, or one back from its snooze; null for every other frame. */
function announcedId(frame: TopicFrame): string | null {
  if (frame.op !== "ev") return null;
  if (frame.type === EventTypes.noticeCreated) {
    const ev = NoticeCreatedEvent.safeParse(frame.data);
    return ev.success && !ev.data.silent ? ev.data.noticeId : null;
  }
  if (frame.type === EventTypes.noticeUpdated) {
    const ev = NoticeUpdatedEvent.safeParse(frame.data);
    return ev.success && ev.data.returned === true ? ev.data.noticeId : null;
  }
  return null;
}

/**
 * One `user:` frame. Silent notices, ordinary state changes and history (at or before the cursor) are dropped before any
 * read; the notice is then read by id (`GET /me/notices/:id`, the person's own), and a new one created more than
 * `STALE_MS` ago (a replay after a long disconnection) stays quiet.
 */
export async function onNoticeToastFrame(frame: TopicFrame, c: NoticeToastContext): Promise<void> {
  if (frame.op === "ev" && frame.type === EventTypes.noticeUpdated && frame.seq > c.cursor) {
    const update = NoticeUpdatedEvent.safeParse(frame.data);
    if (update.success && update.data.state === "done") {
      const id = update.data.noticeId;
      c.seen.add(`closed:${id}`);
      const index = c.arrivals.findIndex((a) => a.notice.id === id);
      if (index >= 0) c.arrivals.splice(index, 1);
      toast.dismiss(toastIdOf(id));
    }
  }
  const noticeId = announcedId(frame);
  if (noticeId === null || frame.op !== "ev" || frame.seq <= c.cursor) return;
  const key = `${frame.topic}:${frame.seq}`;
  if (c.seen.has(key)) return;
  c.seen.add(key);
  const at = c.now();
  let notice: Notice;
  try {
    notice = await fetchNotice(noticeId);
  } catch {
    return;
  }
  if (c.current && !c.current()) return;
  if (notice.kind === "approval.waiting" && (c.seen.has(`closed:${noticeId}`) || notice.state === "done"))
    return;
  const now = c.now();
  if (frame.type === EventTypes.noticeCreated && now - Date.parse(notice.createdAt) > STALE_MS) return;

  const kept = c.arrivals.filter((a) => now - a.at <= NOTICE_BURST_WINDOW_MS);
  kept.push({ notice, at });
  c.arrivals.splice(0, c.arrivals.length, ...kept);
  const step = noticeToastPlan({ notices: c.arrivals, now, ...c.where() });
  if (step.kind === "single") {
    toast(step.title, {
      id: step.id,
      description: step.description,
      duration: step.duration,
      action: { label: "Open", onClick: () => c.open(notice, step.href) },
    });
  } else if (step.kind === "burst") {
    for (const id of step.replaces) toast.dismiss(id);
    toast(step.title, {
      id: step.id,
      action: { label: "Open", onClick: () => c.open(null, step.href) },
    });
  }
}

/** Whether this page is a chat window (`?window=1` on an agent chat, 07.23 Pitfall 7). */
function windowModeNow(): boolean {
  if (typeof window === "undefined") return false;
  const { pathname, search } = window.location;
  return windowChatId(pathname, new URLSearchParams(search).get("window")) !== null;
}

/**
 * Mounted once by the app shell beside `OsNotifier`; renders nothing (the toasts are the UI). It listens on the
 * person's own `user:` topic from the channel snapshot's cursor (the one `OsNotifier` uses), so a reload never
 * announces history again. Open follows the notice's link and marks it seen when it still is new.
 */
export function NoticeToasts(): null {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  const channels = useChannels();
  const [cursor, setCursor] = useState<number | null>(null);
  if (cursor === null && channels.data) setCursor(channels.data.userSeq ?? 0);
  const update = useUpdateNotice();
  const pathRef = useRef(pathname);
  pathRef.current = pathname;
  const viewer = useBackgroundViewer();
  const { seen, arrivals } = useMemo(
    () => ({ viewer, seen: new Set<string>(), arrivals: [] as NoticeArrival[] }),
    [viewer],
  );
  const current = () => currentBackgroundViewer(qc) === viewer;
  useEffect(() => onQuestionShown((approvalId) => dismissAnswerable(arrivals, approvalId)), [arrivals]);

  const open = (notice: Notice | null, href: string) => {
    if (!current()) return;
    router.push(href);
    if (!notice) return;
    // Read it again: it may have been seen, snoozed or finished since the toast showed (never revive a done notice).
    fetchNotice(notice.id)
      .then((fresh) => {
        if (current() && isUnseen(fresh)) update.mutate({ notice: fresh, update: { state: "seen" } });
      })
      .catch(() => undefined);
  };

  useTopic(userId && cursor !== null ? topic("user", userId) : null, (frame) => {
    if (cursor === null) return;
    void onNoticeToastFrame(frame, {
      cursor,
      seen,
      arrivals,
      current,
      now: Date.now,
      where: () => ({
        pathname: pathRef.current,
        windowMode: windowModeNow(),
        isChannel: (id) =>
          qc.getQueryData<ChannelList>(chatKeys.channels)?.channels.some((ch) => ch.id === id) === true,
      }),
      open,
    });
  });
  return null;
}
