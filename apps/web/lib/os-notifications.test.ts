import { DEFAULT_NOTIFICATION_PREFS, type Notice } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissOsPopup,
  dndPresetUntil,
  focusedConversationOf,
  formatDndUntil,
  noticePopupOf,
  notificationPath,
  notificationPermission,
  osNotificationTitle,
  requestNotificationPermission,
  shouldPopup,
  showOsNotification,
  titleWithCount,
  workAlertOf,
} from "./os-notifications";

const conv = "6f1c1a52-2b8e-4a36-9a43-0d2d4f1b7e01";
const other = "0b7f2f5e-8f3e-4f0a-b0a5-5b8d1d0c9a11";

const base = {
  popup: true,
  isDesktop: false,
  prefs: DEFAULT_NOTIFICATION_PREFS,
  focusedConversationId: other,
  conversationId: conv,
  visible: true,
};

describe("shouldPopup (the client applies only its own toggle and focus; the server decided popup)", () => {
  it("never pops what the server said not to", () => {
    expect(shouldPopup({ ...base, popup: false })).toBe(false);
    expect(shouldPopup(base)).toBe(true);
  });

  it("the web toggle applies in a browser, the desktop toggle inside the desktop app", () => {
    const webOff = { ...DEFAULT_NOTIFICATION_PREFS, webEnabled: false };
    const desktopOff = { ...DEFAULT_NOTIFICATION_PREFS, desktopEnabled: false };
    expect(shouldPopup({ ...base, prefs: webOff })).toBe(false);
    expect(shouldPopup({ ...base, prefs: webOff, isDesktop: true })).toBe(true);
    expect(shouldPopup({ ...base, prefs: desktopOff, isDesktop: true })).toBe(false);
    expect(shouldPopup({ ...base, prefs: desktopOff })).toBe(true);
  });

  it("no pop-up for the conversation already in front of the member", () => {
    expect(shouldPopup({ ...base, focusedConversationId: conv })).toBe(false);
    // In front but the tab is hidden: it pops.
    expect(shouldPopup({ ...base, focusedConversationId: conv, visible: false })).toBe(true);
    expect(shouldPopup({ ...base, focusedConversationId: null })).toBe(true);
  });
});

describe("shouldPopup for a notice without a conversation (07.24-36: a reminder)", () => {
  it("null never equals the conversation in front, so the other gates decide", () => {
    expect(shouldPopup({ ...base, conversationId: null, focusedConversationId: conv })).toBe(true);
    expect(shouldPopup({ ...base, conversationId: null, focusedConversationId: null })).toBe(true);
    expect(shouldPopup({ ...base, conversationId: null, popup: false })).toBe(false);
    const webOff = { ...DEFAULT_NOTIFICATION_PREFS, webEnabled: false };
    expect(shouldPopup({ ...base, conversationId: null, prefs: webOff })).toBe(false);
  });
});

describe("noticePopupOf (07.24 D-30, UI-SPEC § 9.3, R13)", () => {
  const notice = (over: Partial<Notice>): Notice => ({
    id: "7a1e2b3c-4d5e-4f60-8a71-000000000001",
    kind: "system.agent_chat_opened",
    source: "system",
    agentId: other,
    title: "Nova opened «Q1 launch plan»",
    body: null,
    link: { kind: "conversation", conversationId: conv },
    state: "open",
    silent: false,
    snoozedUntil: null,
    seenAt: null,
    doneAt: null,
    createdAt: "2026-12-10T11:00:00.000Z",
    ...over,
  });

  it("uses fixed task text only for an authorized occurrence linked to a session", () => {
    const target = notice({
      kind: "work_session.follow",
      agentId: null,
      link: { kind: "work_session", sessionId: conv },
      follow: { event: "task_completed", sourceId: conv, recipientId: other },
      title: "Private session",
      body: "Hidden task description",
    });
    expect(workAlertOf(target, other)).toEqual({
      sessionId: conv,
      sourceId: conv,
      event: "task_completed",
      title: "Task completed",
      body: "A task finished in Work Zone.",
    });
    expect(noticePopupOf(target)).toBeNull();
    expect(workAlertOf(target, conv)).toBeNull();
    expect(workAlertOf({ ...target, link: null }, other)).toBeNull();
    expect(workAlertOf({ ...target, follow: undefined }, other)).toBeNull();
    expect(workAlertOf({ ...target, silent: true }, other)).toBeNull();
    expect(workAlertOf({ ...target, state: "seen" }, other)).toBeNull();
  });

  it("a waiting approval has no content on the lock screen and never pops after it is done", () => {
    const approval = notice({
      kind: "approval.waiting",
      body: "Private",
      title: "Private",
      link: { kind: "approval", approvalId: conv },
    });
    expect(noticePopupOf(approval)).toEqual({
      title: "Your approval is needed",
      body: undefined,
      path: "/agent/approvals",
      conversationId: null,
    });
    expect(noticePopupOf({ ...approval, state: "done" })).toBeNull();
  });
  it("an agent-opened chat pops its server-composed title, no body, and opens the chat", () => {
    expect(noticePopupOf(notice({}))).toEqual({
      title: "Nova opened «Q1 launch plan»",
      body: undefined,
      path: `/agent/c/${conv}`,
      conversationId: conv,
    });
  });

  it("a reminder pops its title and the note's first 120 characters, with no conversation", () => {
    const note = "x".repeat(300);
    expect(
      noticePopupOf(
        notice({
          kind: "reminder",
          source: "reminder",
          agentId: null,
          title: "Reminder «Call the accountant»",
          body: note,
          link: null,
        }),
      ),
    ).toEqual({
      title: "Reminder «Call the accountant»",
      body: note.slice(0, 120),
      path: undefined,
      conversationId: null,
    });
  });

  it("any other kind, or a silent notice, never pops up", () => {
    expect(noticePopupOf(notice({ silent: true }))).toBeNull();
    expect(
      noticePopupOf(notice({ kind: "agent.notice", source: "agent", title: "Note from Nova", body: "Hi" })),
    ).toBeNull();
    expect(
      noticePopupOf(
        notice({ kind: "task.finished", source: "task", title: "Nova finished «Draft»", link: null }),
      ),
    ).toBeNull();
  });
});

describe("focusedConversationOf", () => {
  it("reads channel and DM routes, nothing else", () => {
    expect(focusedConversationOf(`/chat/${conv}`)).toBe(conv);
    expect(focusedConversationOf(`/chat/dm/${conv}`)).toBe(conv);
    expect(focusedConversationOf("/chat/mentions")).toBeNull();
    // 07.23: an agent chat is in front at /agent/c/<id> and /agent/<botId>/c/<id> (no pop-up for the chat being read).
    expect(focusedConversationOf(`/agent/c/${conv}`)).toBe(conv);
    expect(focusedConversationOf(`/agent/${other}/c/${conv}`)).toBe(conv);
    expect(focusedConversationOf(`/agent/${other}`)).toBeNull();
    expect(focusedConversationOf(`/agent/${other}/new`)).toBeNull();
    expect(focusedConversationOf("/settings/notifications")).toBeNull();
  });
});

describe("titleWithCount", () => {
  it("prefixes (N) and replaces an older prefix; 0 clears it", () => {
    expect(titleWithCount("Tandem", 2)).toBe("(2) Tandem");
    expect(titleWithCount("(2) Tandem", 3)).toBe("(3) Tandem");
    expect(titleWithCount("(3) Tandem", 0)).toBe("Tandem");
    expect(titleWithCount("Tandem", 250)).toBe("(99+) Tandem");
  });
});

describe("osNotificationTitle", () => {
  const actor = { kind: "user" as const, id: other, displayName: "Ada Lovelace" };
  it("names the actor, and the conversation unless it is a DM", () => {
    expect(osNotificationTitle(actor, { kind: "channel", label: "#design" })).toBe("Ada Lovelace in #design");
    expect(osNotificationTitle(actor, { kind: "dm", label: "Ada Lovelace" })).toBe("Ada Lovelace");
    expect(osNotificationTitle(actor, { kind: "group", label: "Ada, Sam and Bo" })).toBe(
      "Ada Lovelace in Ada, Sam and Bo",
    );
  });

  // 07.23 (D-13, U-6, UI-SPEC § 5.7): the agent names itself and the chat it opened.
  const nova = { kind: "agent" as const, id: other, displayName: "Nova" };
  const agentChat = { kind: "agent_chat", label: "Q1 launch plan" };
  it("says which agent opened which chat", () => {
    expect(osNotificationTitle(nova, agentChat, "agent_chat_opened")).toBe("Nova opened «Q1 launch plan»");
  });

  it("titles any other message of an agent chat like a DM: the agent alone", () => {
    expect(osNotificationTitle(nova, agentChat, "dm")).toBe("Nova");
    expect(osNotificationTitle(nova, agentChat)).toBe("Nova");
  });

  it("leaves the other kinds as they were", () => {
    expect(osNotificationTitle(actor, { kind: "channel", label: "#design" }, "mention")).toBe(
      "Ada Lovelace in #design",
    );
    expect(osNotificationTitle(actor, { kind: "dm", label: "Ada Lovelace" }, "dm")).toBe("Ada Lovelace");
  });
});

describe("notificationPath (where a notification opens)", () => {
  const msg = "1d2c3b4a-5e6f-4a70-8b91-a2b3c4d5e6f7";
  const root = "2e3d4c5b-6f70-4a81-9ca2-b3c4d5e6f708";
  const n = (kind: string, conversationKind: string, threadRootId: string | null = null) => ({
    kind,
    conversation: { id: conv, kind: conversationKind },
    messageId: msg,
    threadRootId,
  });

  it("opens a chat the agent opened at /agent/c/<id>", () => {
    expect(notificationPath(n("agent_chat_opened", "agent_chat"))).toBe(`/agent/c/${conv}`);
  });

  it("opens any other agent chat notification at its message", () => {
    expect(notificationPath(n("dm", "agent_chat"))).toBe(`/agent/c/${conv}?m=${msg}`);
    expect(notificationPath(n("mention", "agent_chat"))).toBe(`/agent/c/${conv}?m=${msg}`);
  });

  it("keeps the permalinks of channels, threads, DMs and groups, and an AI chat's page", () => {
    expect(notificationPath(n("mention", "channel"))).toBe(`/chat/${conv}?m=${msg}`);
    expect(notificationPath(n("thread_reply", "channel", root))).toBe(
      `/chat/${conv}?thread=${root}&m=${msg}`,
    );
    expect(notificationPath(n("dm", "dm"))).toBe(`/chat/dm/${conv}?m=${msg}`);
    expect(notificationPath(n("group_dm", "group"))).toBe(`/chat/dm/${conv}?m=${msg}`);
    expect(notificationPath(n("ai_chat_shared", "ai_chat"))).toBe(`/chat/ai/${conv}`);
  });
});

describe("Web Notifications API (D-02: no service worker, permission on a click only)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports unsupported without the API", async () => {
    vi.stubGlobal("window", {});
    expect(notificationPermission()).toBe("unsupported");
    expect(await requestNotificationPermission()).toBe("denied");
    showOsNotification({ id: "x", title: "t", body: "b", onClick: () => {} });
  });

  it("shows with tag = id only when granted; click focuses and navigates", async () => {
    const made: Array<{ title: string; opts: NotificationOptions; self: Record<string, unknown> }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "default";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, opts: NotificationOptions) {
        made.push({ title, opts, self: this as unknown as Record<string, unknown> });
      }
    }
    const focus = vi.fn();
    vi.stubGlobal("window", { Notification: FakeNotification, focus });

    expect(notificationPermission()).toBe("default");
    showOsNotification({ id: "n1", title: "t", body: "b", onClick: () => {} });
    expect(made).toHaveLength(0);

    expect(await requestNotificationPermission()).toBe("granted");
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    FakeNotification.permission = "granted";
    const onClick = vi.fn();
    showOsNotification({ id: "n1", title: "Ada in #design", body: "hi", onClick });
    expect(made).toHaveLength(1);
    expect(made[0]?.title).toBe("Ada in #design");
    expect(made[0]?.opts).toMatchObject({ body: "hi", tag: "n1" });
    const clicked = made[0]?.self.onclick as () => void;
    clicked();
    expect(focus).toHaveBeenCalled();
    expect(onClick).toHaveBeenCalled();
  });

  it("ignores a delayed OS click after dismissal or another delivery with the same tag", () => {
    const shown: Popup[] = [];
    class Popup {
      static permission = "granted";
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn(() => this.onclose?.());
      constructor() {
        shown.push(this);
      }
    }
    const focus = vi.fn();
    vi.stubGlobal("window", { Notification: Popup, focus });
    const onClick = vi.fn();
    const onClose = vi.fn();
    const event = {
      id: "work",
      title: "Device offline",
      tracked: true,
      authorizeFocus: true,
      onClick,
      onClose,
    };
    expect(showOsNotification(event)).toBe(true);
    const old = shown[0]!.onclick!;
    dismissOsPopup("work");
    expect(shown[0]!.close).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(showOsNotification(event)).toBe(true);
    old();
    expect(onClick).not.toHaveBeenCalled();
    const current = shown[1]!.onclick!;
    current();
    current();
    expect(onClick).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(focus).not.toHaveBeenCalled();
  });

  it("never throws when the platform refuses the constructor (Android Chrome needs a service worker)", () => {
    class Throwing {
      static permission = "granted";
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    }
    vi.stubGlobal("window", { Notification: Throwing, focus: () => {} });
    expect(() => showOsNotification({ id: "n", title: "t", body: "b", onClick: () => {} })).not.toThrow();
  });
});

describe("do-not-disturb presets", () => {
  // Monday 6 October 2026, 15:20 local time.
  const now = new Date(2026, 9, 6, 15, 20, 0);

  it("30 minutes, 1 hour, 2 hours and tomorrow 09:00 (local)", () => {
    expect(new Date(dndPresetUntil("30m", now)).getTime() - now.getTime()).toBe(30 * 60_000);
    expect(new Date(dndPresetUntil("1h", now)).getTime() - now.getTime()).toBe(3_600_000);
    expect(new Date(dndPresetUntil("2h", now)).getTime() - now.getTime()).toBe(7_200_000);
    const t = new Date(dndPresetUntil("tomorrow", now));
    expect([t.getDate(), t.getHours(), t.getMinutes()]).toEqual([7, 9, 0]);
  });

  it("describes the end: a time today, tomorrow, or a date", () => {
    expect(formatDndUntil(new Date(2026, 9, 6, 16, 5).toISOString(), now)).toBe("16:05");
    expect(formatDndUntil(new Date(2026, 9, 7, 9, 0).toISOString(), now)).toBe("tomorrow 09:00");
    expect(formatDndUntil(new Date(2026, 9, 12, 9, 0).toISOString(), now)).toMatch(/12.*09:00/);
  });
});
