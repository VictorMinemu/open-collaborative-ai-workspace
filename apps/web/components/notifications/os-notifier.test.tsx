import {
  DEFAULT_NOTIFICATION_PREFS,
  EventTypes,
  INSTALLED_WORKSPACE_ORIGIN,
  type MeResponse,
  type Notice,
  type NotificationPrefs,
  type WorkAlertNotice,
  WorkSessionDetail,
  type WorkSessionFollowEvent,
  type WorkspaceBridge,
  workspaceViewerKey,
} from "@ocw/contracts";
import type { TopicFrame, TopicListener } from "@ocw/realtime-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { api } from "@/lib/api";
import { chatKeys } from "@/lib/chat-queries";
import * as config from "@/lib/config";
import { noticeHref, noticeKeys } from "@/lib/notice-queries";
import { notifKeys } from "@/lib/notification-queries";
import { queryKeys } from "@/lib/queries";
import { OsNotifier } from "./os-notifier";

const nav = vi.hoisted(() => ({ push: vi.fn(), pathname: "/chat" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
const live = vi.hoisted(() => ({
  listener: null as TopicListener | null,
  resync: undefined as (() => void) | undefined,
  revoked: undefined as (() => void) | undefined,
}));
vi.mock("@/lib/realtime", () => ({
  useTopic: (
    topic: string | null,
    listener: TopicListener,
    _cursor?: number,
    resync?: () => void,
    options?: { onRevoked?: () => void },
  ) => {
    if (topic) {
      live.listener = listener;
      live.resync = resync;
      live.revoked = options?.onRevoked;
    }
  },
}));

/**
 * The notice branch of `OsNotifier` (07.24 D-30, UI-SPEC § 9.3, R13): an agent opening a chat and a reminder pop up
 * from `notice.created`, read by id first (frames carry ids only); other kinds and silent notices are dropped before
 * any read; Do not disturb, the toggle and the conversation in front still gate it.
 */

const NOW = Date.parse("2026-12-10T11:00:00.000Z");
const ME = "7a1e2b3c-4d5e-4f60-8a71-000000000900";
const CHAT = "5d1c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
const NOTICE = "7a1e2b3c-4d5e-4f60-8a71-000000000001";
const TOPIC = `user:${ME}`;

const opened: Notice = {
  id: NOTICE,
  kind: "system.agent_chat_opened",
  source: "system",
  agentId: "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f",
  title: "Nova opened «Q1 launch plan»",
  body: null,
  link: { kind: "conversation", conversationId: CHAT },
  state: "open",
  silent: false,
  snoozedUntil: null,
  seenAt: null,
  doneAt: null,
  createdAt: new Date(NOW - 2000).toISOString(),
};
const reminder: Notice = {
  ...opened,
  kind: "reminder",
  source: "reminder",
  agentId: null,
  title: "Reminder «Call the accountant»",
  body: "Ask about the Q4 invoices.",
  link: null,
};

const frame = (seq: number, data: Record<string, unknown>): TopicFrame => ({
  op: "ev",
  topic: TOPIC,
  seq,
  type: EventTypes.noticeCreated,
  data: { noticeId: NOTICE, silent: false, ...data },
});

const made: Array<{ title: string; opts: NotificationOptions; self: FakeNotification }> = [];
class FakeNotification {
  static permission: NotificationPermission = "granted";
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn(() => this.onclose?.());
  constructor(title: string, opts: NotificationOptions) {
    made.push({ title, opts, self: this });
  }
}

function mount(prefs: Partial<NotificationPrefs> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.me, { user: { id: ME } } as unknown as MeResponse);
  qc.setQueryData(chatKeys.channels, { channels: [], userSeq: 10 });
  qc.setQueryData(notifKeys.prefs, { ...DEFAULT_NOTIFICATION_PREFS, ...prefs });
  renderNotifier(qc);
  return qc;
}

function renderNotifier(qc: QueryClient) {
  renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OsNotifier />
    </QueryClientProvider>,
  );
}

const getMock = vi.mocked(api.get);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("window", { Notification: FakeNotification, focus: vi.fn() });
  vi.stubGlobal("document", { visibilityState: "visible" });
  made.length = 0;
  live.listener = null;
});
afterEach(() => {
  for (const item of made) item.self.onclose?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  FakeNotification.permission = "granted";
  vi.unstubAllGlobals();
  getMock.mockReset();
  nav.push.mockReset();
  nav.pathname = "/chat";
});

describe("OsNotifier and notices", () => {
  it("closes the desktop alert when a different device answers and ignores a late notice read", async () => {
    getMock.mockResolvedValue({
      ...opened,
      kind: "approval.waiting",
      title: "Hidden",
      link: { kind: "approval", approvalId: CHAT },
    } as never);
    mount();
    const event = frame(11, { kind: "approval.waiting" });
    live.listener?.(event);
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect(made[0]?.title).toBe("Your approval is needed");
    live.listener?.({
      ...frame(12, {}),
      type: EventTypes.noticeUpdated,
      data: { noticeId: NOTICE, state: "done" },
    });
    expect((made[0]?.self as FakeNotification | undefined)?.close).toHaveBeenCalledOnce();
    live.listener?.(event);
    await Promise.resolve();
    expect(made).toHaveLength(1);
  });
  it("an agent-opened chat pops its title with no body, once, and opens the chat", async () => {
    getMock.mockResolvedValue(opened as never);
    mount();
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock.mock.calls[0]?.[0]).toBe(`/api/v1/me/notices/${NOTICE}`);
    expect(made[0]?.title).toBe("Nova opened «Q1 launch plan»");
    expect(made[0]?.opts).toMatchObject({ body: undefined, tag: NOTICE });
    made[0]?.self.onclick?.();
    expect(nav.push).toHaveBeenCalledWith(`/agent/c/${CHAT}`);
  });

  it("a reminder pops its note and opens the Notices page, even with its agent's chat in front", async () => {
    getMock.mockResolvedValue(reminder as never);
    nav.pathname = `/agent/c/${CHAT}`;
    mount();
    live.listener?.(frame(11, { kind: "reminder" }));
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect(made[0]?.title).toBe("Reminder «Call the accountant»");
    expect(made[0]?.opts.body).toBe("Ask about the Q4 invoices.");
    made[0]?.self.onclick?.();
    expect(nav.push).toHaveBeenCalledWith("/agent/notices");
  });

  it("other kinds, silent notices and history before the snapshot are dropped before any read", async () => {
    mount();
    live.listener?.(frame(11, { kind: "agent.notice" }));
    live.listener?.(frame(12, { kind: "reminder", silent: true }));
    live.listener?.(frame(9, { kind: "reminder" }));
    live.listener?.({ ...frame(13, { kind: "reminder" }), type: EventTypes.noticeUpdated });
    await Promise.resolve();
    expect(getMock).not.toHaveBeenCalled();
    expect(made).toHaveLength(0);
  });

  it("no pop-up under Do not disturb, with the web toggle off, over the chat in front, or for a stale notice", async () => {
    getMock.mockResolvedValue(opened as never);
    const settle = async () => {
      await vi.waitFor(() => expect(getMock).toHaveBeenCalled());
      await Promise.resolve();
      await Promise.resolve();
      getMock.mockClear();
    };
    mount({ dndUntil: new Date(NOW + 3_600_000).toISOString() });
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    await settle();
    mount({ webEnabled: false });
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    await settle();
    nav.pathname = `/agent/c/${CHAT}`;
    mount();
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    await settle();
    nav.pathname = "/chat";
    getMock.mockResolvedValue({ ...opened, createdAt: new Date(NOW - 11 * 60_000).toISOString() } as never);
    mount();
    live.listener?.(frame(11, { kind: "system.agent_chat_opened" }));
    await settle();
    expect(made).toHaveLength(0);
  });
});

const ORG = "7a1e2b3c-4d5e-4f60-8a71-000000000902";
const LOGIN = "7a1e2b3c-4d5e-4f60-8a71-000000000903";
const SECOND = "7a1e2b3c-4d5e-4f60-8a71-000000000904";
const SOURCE = "7a1e2b3c-4d5e-4f60-8a71-000000000905";
const OTHER = "7a1e2b3c-4d5e-4f60-8a71-000000000906";

function followed(id = NOTICE, sourceId = SOURCE, recipientId = ME): Notice {
  return {
    ...opened,
    id,
    kind: "work_session.follow",
    agentId: null,
    title: "A session you follow has an update",
    link: { kind: "work_session", sessionId: CHAT },
    follow: { event: "task_completed", sourceId, recipientId },
  };
}

function workNotice(
  id = NOTICE,
  sourceId = SOURCE,
  recipientId = ME,
  event: WorkSessionFollowEvent = "task_completed",
): WorkAlertNotice {
  return { notice: { ...followed(id, sourceId, recipientId), follow: { recipientId, sourceId, event } } };
}

function directApproval(id = SECOND, approvalId = SOURCE): WorkAlertNotice {
  return {
    notice: {
      ...opened,
      id,
      kind: "approval.waiting",
      agentId: null,
      title: "Your approval is needed",
      link: { kind: "work_approval", sessionId: CHAT },
    },
    workApproval: { recipientId: ME, approvalId },
  };
}

function installed(qc: QueryClient, userId = ME, sessionId = LOGIN) {
  const workspace: WorkspaceBridge = {
    viewer: { sessionId, userId, organizationId: ORG },
    request: vi.fn(),
    subscribe: vi.fn(),
    socket: vi.fn(),
  };
  const origin = INSTALLED_WORKSPACE_ORIGIN;
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue({ apiUrl: origin, wsUrl: `${origin}/ws`, workspace });
  Object.assign(window, {
    location: { href: `${origin}/login` },
    ocwDesktop: { isDesktop: true },
    ocwRoutes: { subscribe: vi.fn() },
    ocwWorkspace: workspace,
  });
  qc.setQueryData(queryKeys.me, { user: { id: userId }, organization: { id: ORG }, sessionId });
  renderNotifier(qc);
  return workspace;
}

function send(id = NOTICE, userId = ME, kind: Notice["kind"] = "work_session.follow") {
  live.listener?.({ ...frame(11, { kind, noticeId: id }), topic: `user:${userId}` });
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("Work Zone desktop alerts", () => {
  it.each(["interrupted identity", "brief DND", "muted and restored"] as const)(
    "retires the old read across %s and lets the next delivery through",
    async (reason) => {
      const qc = mount();
      installed(qc);
      const held = Promise.withResolvers<WorkAlertNotice>();
      getMock.mockReturnValueOnce(held.promise);
      send();
      expect(getMock).toHaveBeenCalledOnce();
      if (reason === "interrupted identity") {
        const viewer = qc.getQueryData(queryKeys.me);
        qc.removeQueries({ queryKey: queryKeys.me, exact: true });
        qc.setQueryData(queryKeys.me, viewer);
      } else if (reason === "brief DND") {
        qc.setQueryData(notifKeys.prefs, {
          ...DEFAULT_NOTIFICATION_PREFS,
          dndUntil: new Date(NOW + 60_000).toISOString(),
        });
        qc.setQueryData(notifKeys.prefs, DEFAULT_NOTIFICATION_PREFS);
      } else {
        qc.setQueryData(noticeKeys.preferences, {
          mutedKinds: ["work_session.follow"],
          digestEnabled: false,
        });
        qc.setQueryData(noticeKeys.preferences, { mutedKinds: [], digestEnabled: false });
      }
      held.resolve(workNotice());
      await settle();
      expect(made).toHaveLength(0);
      getMock.mockResolvedValueOnce(workNotice(SECOND));
      send(SECOND);
      await settle();
      expect(made).toHaveLength(1);
      expect(made[0]?.opts.tag).toBe(SECOND);
    },
  );

  it("claims one authorized occurrence across reversed reads, reconnects and notifier remounts", async () => {
    const qc = mount();
    installed(qc);
    const first = Promise.withResolvers<WorkAlertNotice>();
    const second = Promise.withResolvers<WorkAlertNotice>();
    getMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    send();
    renderNotifier(qc);
    send();
    send(SECOND);
    expect(getMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/v1/me/notices/${NOTICE}?workAlert=1`,
      `/api/v1/me/notices/${SECOND}?workAlert=1`,
    ]);
    second.resolve(workNotice(SECOND));
    await settle();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      title: "Task completed",
      opts: { tag: SECOND, body: "A task finished in Work Zone." },
    });
    first.resolve(workNotice());
    await settle();
    renderNotifier(qc);
    getMock.mockResolvedValue(workNotice());
    send();
    await settle();
    expect(made).toHaveLength(1);
    getMock.mockResolvedValue(workNotice(OTHER, OTHER));
    send(OTHER);
    await settle();
    expect(made).toHaveLength(2);
  });

  it("does not read followed notices for the browser, detached window, wrong topic, or a desktop flag alone", async () => {
    const qc = mount();
    send();
    Object.assign(window, {
      ocwDesktop: { isDesktop: true },
      location: { href: "https://workspace.invalid/?main=1" },
    });
    send();
    installed(qc);
    send(NOTICE, OTHER);
    Object.assign(window, { ocwRoutes: { initial: vi.fn() } });
    send();
    await settle();
    expect(getMock).not.toHaveBeenCalled();
    expect(made).toHaveLength(0);
  });

  it("lets an authorized sibling or retry win after a refusal or a mismatched record", async () => {
    const qc = mount();
    installed(qc);
    getMock
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(workNotice(NOTICE, SOURCE, OTHER))
      .mockResolvedValueOnce(workNotice(SECOND))
      .mockResolvedValueOnce(workNotice());
    for (let attempt = 0; attempt < 3; attempt++) {
      send();
      await settle();
      expect(made).toHaveLength(0);
    }
    send();
    await settle();
    expect(getMock).toHaveBeenCalledTimes(4);
    expect(made).toHaveLength(1);
  });

  it("separates authorized accounts and drops work that outlived a login", async () => {
    const qc = mount();
    installed(qc);
    getMock.mockResolvedValueOnce(workNotice());
    send();
    await settle();
    expect(made).toHaveLength(1);
    const stale = Promise.withResolvers<WorkAlertNotice>();
    getMock.mockReturnValueOnce(stale.promise);
    send(SECOND);
    installed(qc, OTHER, OTHER);
    stale.resolve(workNotice(SECOND, SECOND));
    await settle();
    expect(made).toHaveLength(1);
    getMock.mockResolvedValueOnce(workNotice(NOTICE, SOURCE, OTHER));
    send(NOTICE, OTHER);
    await settle();
    expect(made).toHaveLength(2);
  });
});

describe("Live delivery decisions", () => {
  it.each([
    ["task_completed", "Task completed", "A task finished in Work Zone."],
    ["task_failed", "Task failed", "A task could not finish in Work Zone."],
    ["waiting_approval", "Approval required", "A Work Zone session needs a decision."],
    ["mention", "You were mentioned", "Someone mentioned you in Work Zone."],
    ["device_disconnected", "Device offline", "A Work Zone device disconnected."],
  ] as const)("shows fixed copy once for %s", async (event, title, body) => {
    installed(mount());
    getMock
      .mockResolvedValueOnce(workNotice(NOTICE, SOURCE, ME, event))
      .mockResolvedValueOnce(workNotice(SECOND, SOURCE, ME, event));
    send();
    send(SECOND);
    await settle();
    expect(made.map((item) => [item.title, item.opts.body])).toEqual([[title, body]]);
  });

  it("suppresses a prompt completion, legacy payload, and unrelated session lifecycle events", async () => {
    installed(mount());
    getMock
      .mockResolvedValueOnce(workNotice(NOTICE, SOURCE, ME, "prompt_completed"))
      .mockResolvedValueOnce(followed(SECOND));
    send();
    send(SECOND);
    for (const type of [
      "queue.idle",
      "session.settled",
      "prompt.interrupted",
      "prompt.steered",
      "prompt.completed",
    ]) {
      live.listener?.({ ...frame(12, {}), type });
    }
    await settle();
    expect(made).toHaveLength(0);
  });

  it.each([true, false])(
    "shares a claim between an approval and a follower (direct first %s)",
    async (directFirst) => {
      installed(mount());
      const direct = directApproval();
      const held = Promise.withResolvers<WorkAlertNotice>();
      const follow = workNotice(NOTICE, SOURCE, ME, "waiting_approval");
      getMock.mockImplementation(async (path) => {
        if (path.endsWith(SECOND)) return direct.notice;
        if (path.includes(SECOND)) return directFirst ? direct : held.promise;
        return directFirst ? held.promise : follow;
      });
      send();
      send(SECOND, ME, "approval.waiting");
      await settle();
      expect(made.map((item) => item.opts.tag)).toEqual([directFirst ? SECOND : NOTICE]);
      held.resolve(directFirst ? follow : direct);
      await settle();
      expect(made.map((item) => item.title)).toEqual(["Approval required"]);
    },
  );

  it("keeps work approvals off the web and detached views without muting other approvals", async () => {
    const qc = mount();
    getMock.mockResolvedValue(directApproval().notice);
    send(SECOND, ME, "approval.waiting");
    await settle();
    installed(qc);
    Object.assign(window, { ocwRoutes: { initial: vi.fn() } });
    send(SECOND, ME, "approval.waiting");
    await settle();
    expect(made).toHaveLength(0);
    getMock.mockResolvedValue({
      ...directApproval(NOTICE).notice,
      link: { kind: "approval", approvalId: CHAT },
    });
    send(NOTICE, ME, "approval.waiting");
    await settle();
    expect(made.map((item) => item.title)).toEqual(["Your approval is needed"]);
  });

  it.each([
    "DND",
    "toggle",
    "mute",
    "digest",
    "permission",
    "focus",
    "age",
    "role",
    "logout",
    "removal",
    "access change",
    "snooze",
    "done",
    "cleared",
    "silent",
    "wrong recipient",
    "wrong tenant",
    "wrong login",
    "wrong link",
    "missing preferences",
  ] as const)("rechecks %s while a notice is in flight", async (reason) => {
    const qc = mount();
    installed(qc);
    const pending = Promise.withResolvers<WorkAlertNotice>();
    getMock.mockReturnValueOnce(pending.promise);
    send();
    expect(getMock).toHaveBeenCalledOnce();
    const result = workNotice();
    switch (reason) {
      case "DND":
        qc.setQueryData(notifKeys.prefs, {
          ...DEFAULT_NOTIFICATION_PREFS,
          dndUntil: new Date(NOW + 60_000).toISOString(),
        });
        break;
      case "toggle":
        qc.setQueryData(notifKeys.prefs, { ...DEFAULT_NOTIFICATION_PREFS, desktopEnabled: false });
        break;
      case "mute":
      case "digest":
        qc.setQueryData(noticeKeys.preferences, {
          mutedKinds: reason === "mute" ? ["work_session.follow"] : [],
          digestEnabled: reason === "digest",
        });
        break;
      case "permission":
        FakeNotification.permission = "denied";
        break;
      case "focus":
        nav.pathname = `/work-zone/${CHAT}`;
        Object.assign(window, {
          history: {
            state: {
              version: 1,
              viewer: workspaceViewerKey({ sessionId: LOGIN, userId: ME, organizationId: ORG }),
              href: nav.pathname,
            },
          },
        });
        renderNotifier(qc);
        break;
      case "age":
        vi.setSystemTime(NOW + 600_000);
        break;
      case "role":
        Object.assign(window, { ocwRoutes: { initial: vi.fn() } });
        break;
      case "logout":
        qc.clear();
        break;
      case "access change":
        live.listener?.({
          op: "eph",
          type: EventTypes.workSessionAccessChanged,
          topic: TOPIC,
          data: { sessionId: CHAT },
        });
        break;
      case "removal":
        live.listener?.({ op: "eph", type: EventTypes.workSessionRemoved, topic: TOPIC, data: { id: CHAT } });
        break;
      case "snooze":
      case "done":
        live.listener?.({
          ...frame(12, {}),
          type: EventTypes.noticeUpdated,
          data: { noticeId: NOTICE, state: reason === "done" ? "done" : "snoozed" },
        });
        break;
      case "cleared":
        live.listener?.({ ...frame(12, {}), type: EventTypes.noticesCleared, data: { count: 1 } });
        break;
      case "silent":
        result.notice.silent = true;
        break;
      case "wrong recipient":
        result.notice.follow!.recipientId = OTHER;
        break;
      case "wrong tenant":
        qc.setQueryData(queryKeys.me, { user: { id: ME }, organization: { id: OTHER }, sessionId: LOGIN });
        break;
      case "wrong login":
        qc.setQueryData(queryKeys.me, { user: { id: ME }, organization: { id: ORG }, sessionId: OTHER });
        break;
      case "wrong link":
        result.notice.link = { kind: "conversation", conversationId: CHAT };
        break;
      case "missing preferences":
        qc.removeQueries({ queryKey: notifKeys.prefs });
        break;
    }
    pending.resolve(result);
    await settle();
    expect(made).toHaveLength(0);
  });

  it.each(["logout", "mute", "removal", "access change", "done", "snooze", "expiry"] as const)(
    "closes an open alert on %s",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(NOW);
      const qc = mount();
      installed(qc);
      getMock.mockResolvedValue(workNotice());
      send();
      await settle();
      expect(made).toHaveLength(1);
      switch (reason) {
        case "logout":
          qc.clear();
          break;
        case "mute":
          qc.setQueryData(noticeKeys.preferences, {
            mutedKinds: ["work_session.follow"],
            digestEnabled: false,
          });
          break;
        case "removal":
          live.listener?.({
            op: "eph",
            type: EventTypes.workSessionRemoved,
            topic: TOPIC,
            data: { id: CHAT },
          });
          break;
        case "access change":
          live.listener?.({
            op: "eph",
            type: EventTypes.workSessionAccessChanged,
            topic: TOPIC,
            data: { sessionId: CHAT },
          });
          break;
        case "snooze":
        case "done":
          live.listener?.({
            ...frame(12, {}),
            type: EventTypes.noticeUpdated,
            data: { noticeId: NOTICE, state: reason === "done" ? "done" : "snoozed" },
          });
          break;
        case "expiry":
          await vi.advanceTimersByTimeAsync(600_000);
          break;
      }
      expect(made[0]?.self.close).toHaveBeenCalledOnce();
    },
  );
});

function directMention(messageId: string, id = OTHER, popup = true) {
  live.listener?.({
    ...frame(16, {}),
    type: EventTypes.notificationCreated,
    data: {
      popup,
      notification: {
        id,
        kind: "mention",
        messageId,
        threadRootId: null,
        actor: { kind: "user", id: OTHER, displayName: "Synthetic sender" },
        conversation: {
          kind: "channel",
          id: ORG,
          name: "news",
          label: "#news",
          visibility: "public",
          archived: false,
        },
        snippet: "Chat mention",
        createdAt: new Date(NOW).toISOString(),
        readAt: null,
      },
    },
  });
}

it.each([true, false])(
  "coalesces direct mentions by exact occurrence and keeps other chat alerts (direct first %s)",
  async (directFirst) => {
    const qc = mount();
    installed(qc);
    const held = Promise.withResolvers<WorkAlertNotice>();
    getMock.mockReturnValueOnce(held.promise);
    send();
    if (directFirst) directMention(SOURCE);
    held.resolve(workNotice(NOTICE, SOURCE, ME, "mention"));
    await settle();
    if (!directFirst) directMention(SOURCE);
    directMention(SECOND, LOGIN);
    expect(made.map((item) => item.opts.tag)).toEqual([directFirst ? OTHER : NOTICE, LOGIN]);
    expect(made.at(-1)?.opts.body).toBe("Chat mention");
  },
);

it("never lets a suppressed direct mention reserve another alert", async () => {
  installed(mount());
  directMention(SOURCE, OTHER, false);
  getMock.mockResolvedValue(workNotice(NOTICE, SOURCE, ME, "mention"));
  send();
  await settle();
  expect(made.map((item) => item.opts.tag)).toEqual([NOTICE]);
});

it("rechecks a pending approval on resync and closes only the resolved alert", async () => {
  installed(mount());
  getMock
    .mockResolvedValueOnce(workNotice(NOTICE, SOURCE, ME, "waiting_approval"))
    .mockResolvedValueOnce(workNotice(SECOND, SECOND))
    .mockRejectedValueOnce(new Error("resolved"))
    .mockResolvedValueOnce(workNotice(SECOND, SECOND));
  send();
  send(SECOND);
  await settle();
  expect(made).toHaveLength(2);
  live.resync?.();
  await settle();
  expect(made[0]?.self.close).toHaveBeenCalledOnce();
  expect(made[1]?.self.close).not.toHaveBeenCalled();
  live.revoked?.();
  expect(made[1]?.self.close).toHaveBeenCalledOnce();
});

it.each(["answered", "still pending", "resync", "unrelated", "different session"] as const)(
  "handles %s during the initial lookup without stale or unrelated decisions",
  async (change) => {
    installed(mount());
    const held = Promise.withResolvers<WorkAlertNotice>();
    const source = workNotice(NOTICE, SOURCE, ME, change === "unrelated" ? "mention" : "waiting_approval");
    getMock.mockReturnValueOnce(held.promise);
    if (change === "still pending") getMock.mockResolvedValueOnce(source);
    else getMock.mockRejectedValueOnce(new Error("withdrawn"));
    send();
    if (change === "resync") live.resync?.();
    else
      live.listener?.({
        op: "eph",
        type: EventTypes.workSessionUpdated,
        topic: TOPIC,
        data: {
          ...freshDetail().session,
          id: change === "different session" ? SECOND : CHAT,
          pendingApprovals: change === "still pending" ? 1 : 0,
        },
      });
    held.resolve(source);
    await settle();
    const unchanged = change === "different session" || change === "unrelated";
    expect(getMock).toHaveBeenCalledTimes(unchanged ? 1 : 2);
    expect(made).toHaveLength(unchanged || change === "still pending" ? 1 : 0);
  },
);

it("retires the current account's pending work on a lost subscription", async () => {
  installed(mount());
  const held = Promise.withResolvers<WorkAlertNotice>();
  getMock.mockReturnValueOnce(held.promise);
  send();
  live.revoked?.();
  held.resolve(workNotice());
  await settle();
  expect(made).toHaveLength(0);
});

function freshDetail() {
  const at = new Date(NOW).toISOString();
  return WorkSessionDetail.parse({
    session: {
      id: CHAT,
      conversationId: OTHER,
      projectId: ORG,
      projectName: "Private project",
      deviceId: OTHER,
      deviceName: "Private host",
      deviceOnline: true,
      runtime: "claude-code",
      model: null,
      permissionMode: "default",
      worktree: false,
      branch: null,
      status: "idle",
      title: "Private task",
      titleSource: "user",
      createdBy: ME,
      createdByName: "Synthetic owner",
      queuedCount: 0,
      pendingApprovals: 0,
      lastError: null,
      settings: { requested: {}, effective: null, pending: false },
      fullAccess: false,
      runningSince: null,
      diffStat: null,
      createdAt: at,
      updatedAt: at,
    },
    following: true,
    viewerCan: [],
    prompts: [],
    events: [],
    lastSeq: 0,
    approvals: [
      {
        id: SOURCE,
        workSessionId: CHAT,
        status: "pending",
        request: { tool: "a tool", summary: "Synthetic", paths: [] },
        canDecide: false,
        decidedBy: null,
        decidedByName: null,
        decision: null,
        comment: null,
        createdAt: at,
        decidedAt: null,
      },
    ],
  });
}

async function displayAlert(input = workNotice()) {
  const qc = mount();
  installed(qc);
  if (input.workApproval) getMock.mockResolvedValueOnce(input.notice);
  getMock.mockResolvedValueOnce(input);
  send(input.notice.id, ME, input.notice.kind);
  await settle();
  expect(made).toHaveLength(1);
  getMock.mockClear();
  return { qc, popup: made[0]!.self, input };
}

describe("Work Zone activation", () => {
  it("keeps the scratch conversion action off ordinary session links", () => {
    expect(noticeHref(followed())).toBe(`/work-zone/${CHAT}`);
    expect(
      noticeHref({ ...followed(), link: { kind: "work_session", sessionId: "x?convert=1" } }),
    ).toBeNull();
  });
  it.each(["permission", "switch", "DND", "snoozed", "unfollow", "expiry"] as const)(
    "rejects %s during the final activation check and accepts a new event",
    async (cause) => {
      const { qc, popup, input } = await displayAlert();
      const last = Promise.withResolvers<WorkAlertNotice>();
      getMock
        .mockResolvedValueOnce(input)
        .mockResolvedValueOnce(freshDetail())
        .mockReturnValueOnce(last.promise);
      popup.onclick?.();
      await settle();
      expect(getMock).toHaveBeenCalledTimes(3);
      if (cause === "permission") FakeNotification.permission = "denied";
      if (cause === "switch") installed(qc, OTHER, OTHER);
      if (cause === "DND") {
        qc.setQueryData(notifKeys.prefs, {
          ...DEFAULT_NOTIFICATION_PREFS,
          dndUntil: new Date(NOW + 60_000).toISOString(),
        });
      }
      if (cause === "expiry") vi.setSystemTime(NOW + 600_000);
      if (cause === "snoozed" || cause === "unfollow")
        live.listener?.({
          ...frame(12, {}),
          type: EventTypes.noticeUpdated,
          data: { noticeId: input.notice.id, state: cause === "snoozed" ? "snoozed" : "done" },
        });
      last.resolve(input);
      await settle();
      expect(nav.push).not.toHaveBeenCalled();
      expect(window.focus).not.toHaveBeenCalled();
      expect(popup.close).toHaveBeenCalledOnce();
      FakeNotification.permission = "granted";
      qc.setQueryData(notifKeys.prefs, DEFAULT_NOTIFICATION_PREFS);
      const user = cause === "switch" ? OTHER : ME;
      const next = workNotice(SECOND, OTHER, user);
      next.notice.createdAt = new Date(Date.now()).toISOString();
      getMock.mockResolvedValueOnce(next);
      send(SECOND, user);
      await settle();
      expect(made.map((item) => item.opts.tag)).toEqual([NOTICE, SECOND]);
    },
  );

  it.each(["follower", "waiting follower", "approver"] as const)(
    "opens only the current read-only route for the %s",
    async (role) => {
      const { popup, input } = await displayAlert(
        role === "approver"
          ? directApproval()
          : workNotice(NOTICE, SOURCE, ME, role === "follower" ? "mention" : "waiting_approval"),
      );
      const detail = freshDetail();
      if (role === "approver") {
        detail.approvals[0]!.canDecide = true;
        detail.following = false;
      }
      getMock.mockResolvedValueOnce(input).mockResolvedValueOnce(detail).mockResolvedValueOnce(input);
      const click = popup.onclick;
      click?.();
      click?.();
      expect(window.focus).not.toHaveBeenCalled();
      await settle();
      expect(getMock.mock.calls.map(([path]) => path)).toEqual([
        `/api/v1/me/notices/${input.notice.id}?workAlert=1`,
        `/api/v1/work-sessions/${CHAT}`,
        `/api/v1/me/notices/${input.notice.id}?workAlert=1`,
      ]);
      expect(nav.push).toHaveBeenCalledExactlyOnceWith(`/work-zone/${CHAT}`);
      expect(window.focus).toHaveBeenCalledOnce();
      expect(popup.close).toHaveBeenCalledOnce();
      expect(api.post).not.toHaveBeenCalled();
      expect(api.patch).not.toHaveBeenCalled();
    },
  );

  it.each([
    "same login revoked",
    "account",
    "other workspace",
    "other tenant",
    "stale click",
    "lost follower",
    "resolved",
    "wrong approval",
    "lost approver",
    "wrong session",
    "malformed",
    "new occurrence",
    "wrong reader",
    "changed after detail",
    "missing record",
    "removed during detail",
  ] as const)("cannot focus or redirect after %s", async (reason) => {
    const { qc, popup, input } = await displayAlert(
      reason === "lost approver" ? directApproval() : workNotice(NOTICE, SOURCE, ME, "waiting_approval"),
    );
    const fresh = structuredClone(input);
    const detail = freshDetail();
    switch (reason) {
      case "resolved":
        detail.approvals[0]!.status = "approved";
        break;
      case "wrong approval":
        detail.approvals[0]!.id = OTHER;
        break;
      case "wrong session":
        detail.session.id = OTHER;
        break;
      case "malformed":
        fresh.notice.link = { kind: "work_session", sessionId: "https://remote.invalid/" };
        break;
      case "new occurrence":
        fresh.notice.follow!.sourceId = OTHER;
        break;
      case "wrong reader":
        fresh.notice.follow!.recipientId = OTHER;
        break;
      case "lost follower":
        detail.following = false;
        break;
      case "stale click":
        vi.setSystemTime(NOW + 600_000);
        break;
    }
    const first = Promise.withResolvers<WorkAlertNotice>();
    const held = Promise.withResolvers<WorkSessionDetail>();
    getMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(held.promise);
    if (reason === "changed after detail") getMock.mockRejectedValueOnce(new Error("withdrawn"));
    else getMock.mockResolvedValueOnce(fresh);
    popup.onclick?.();
    if (reason === "same login revoked") qc.clear();
    if (reason === "account") installed(qc, OTHER, OTHER);
    if (reason === "other tenant")
      qc.setQueryData(queryKeys.me, { user: { id: ME }, organization: { id: OTHER }, sessionId: LOGIN });
    if (reason === "missing record") first.reject(new Error("missing"));
    else first.resolve(fresh);
    await settle();
    if (reason === "other workspace") installed(qc, ME, OTHER);
    if (reason === "removed during detail")
      live.listener?.({ op: "eph", type: EventTypes.workSessionRemoved, topic: TOPIC, data: { id: CHAT } });
    held.resolve(detail);
    await settle();
    expect(nav.push).not.toHaveBeenCalled();
    expect(window.focus).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(getMock.mock.calls.some(([path]) => path.includes("remote.invalid"))).toBe(false);
    expect(api.post).not.toHaveBeenCalled();
  });
});
