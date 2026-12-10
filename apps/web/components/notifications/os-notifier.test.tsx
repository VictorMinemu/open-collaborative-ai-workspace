import {
  DEFAULT_NOTIFICATION_PREFS,
  EventTypes,
  type MeResponse,
  type Notice,
  type NotificationPrefs,
} from "@ocw/contracts";
import type { TopicFrame, TopicListener } from "@ocw/realtime-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { chatKeys } from "@/lib/chat-queries";
import { notifKeys } from "@/lib/notification-queries";
import { queryKeys } from "@/lib/queries";
import { OsNotifier } from "./os-notifier";

const nav = vi.hoisted(() => ({ push: vi.fn(), pathname: "/chat" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
const live = vi.hoisted(() => ({ listener: null as TopicListener | null }));
vi.mock("@/lib/realtime", () => ({
  useTopic: (topic: string | null, listener: TopicListener) => {
    if (topic) live.listener = listener;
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

const made: Array<{ title: string; opts: NotificationOptions; self: { onclick: (() => void) | null } }> = [];
class FakeNotification {
  static permission: NotificationPermission = "granted";
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(title: string, opts: NotificationOptions) {
    made.push({ title, opts, self: this });
  }
}

function mount(prefs: Partial<NotificationPrefs> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.me, { user: { id: ME } } as unknown as MeResponse);
  qc.setQueryData(chatKeys.channels, { channels: [], userSeq: 10 });
  qc.setQueryData(notifKeys.prefs, { ...DEFAULT_NOTIFICATION_PREFS, ...prefs });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  getMock.mockReset();
  nav.push.mockReset();
  nav.pathname = "/chat";
});

describe("OsNotifier and notices", () => {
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
