import { EventTypes, type MeResponse, type Notice } from "@ocw/contracts";
import type { TopicFrame, TopicListener } from "@ocw/realtime-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { chatKeys } from "@/lib/chat-queries";
import { showQuestion } from "@/lib/open-questions";
import { queryKeys } from "@/lib/queries";
import {
  dismissAnswerable,
  NOTICE_BURST_TOAST_ID,
  type NoticeArrival,
  NoticeToasts,
  noticeToastPlan,
  onNoticeToastFrame,
} from "./notice-toasts";

const nav = vi.hoisted(() => ({ push: vi.fn(), pathname: "/agent" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}));
const live = vi.hoisted(() => ({ topic: null as string | null, listener: null as TopicListener | null }));
vi.mock("@/lib/realtime", () => ({
  useTopic: (topic: string | null, listener: TopicListener) => {
    live.topic = topic;
    live.listener = listener;
  },
}));

/**
 * Toasts for new notices (07.24 D-08; UI-SPEC § 9.1): one toast per arrival with Open, three or more within 5 s as one
 * "{n} new notices", none on the Notices page, for silent notices, in window mode or over the conversation the notice
 * leads to. Frames carry ids only: the toast reads the notice under the person's session first (D-25).
 */

const NOW = Date.parse("2026-12-10T11:00:00.000Z");
const ME = "7a1e2b3c-4d5e-4f60-8a71-000000000900";
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const CHAT = "5d1c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
const CHANNEL = "6e2d4c3b-2a1f-4e0d-9c8b-7a6f5e4d3c2b";
const AUTOMATION = "8c3e5d4c-3b2a-4f1e-8d9c-8b7a6f5e4d3c";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function notice(n: number, over: Partial<Notice> = {}): Notice {
  return {
    id: id(n),
    kind: "agent.notice",
    source: "agent",
    agentId: AGENT,
    title: `Note from Nova ${n}`,
    body: "The supplier answered.\nThe contract draft is in your files.",
    link: { kind: "conversation", conversationId: CHAT },
    state: "open",
    silent: false,
    snoozedUntil: null,
    seenAt: null,
    doneAt: null,
    createdAt: new Date(NOW - 1000).toISOString(),
    ...over,
  };
}

const reminder = (n: number, body = "Call the accountant about the Q4 invoices.") =>
  notice(n, {
    kind: "reminder",
    source: "reminder",
    agentId: null,
    title: "Reminder «Call the accountant»",
    body,
    link: null,
  });

const arrival = (n: Notice, ago = 0): NoticeArrival => ({ notice: n, at: NOW - ago });
const plan = (notices: NoticeArrival[], over: { pathname?: string; windowMode?: boolean } = {}) =>
  noticeToastPlan({ notices, pathname: "/agent", windowMode: false, now: NOW, ...over });

describe("noticeToastPlan (UI-SPEC § 9.1)", () => {
  it("one agent notice on /agent: its title, the body's first line, Open → its link, the default duration", () => {
    expect(plan([arrival(notice(1))])).toEqual({
      kind: "single",
      id: `notice-toast-${id(1)}`,
      noticeId: id(1),
      title: "Note from Nova 1",
      description: "The supplier answered.",
      href: `/agent/c/${CHAT}`,
      duration: undefined,
    });
  });

  it("cuts the first line to 80 characters with an ellipsis", () => {
    const long = `${"a".repeat(120)}\nsecond line`;
    const step = plan([arrival(notice(1, { body: long }))]);
    expect(step.kind === "single" && step.description).toBe(`${"a".repeat(79)}…`);
    const exact = plan([arrival(notice(1, { body: "b".repeat(80) }))]);
    expect(exact.kind === "single" && exact.description).toBe("b".repeat(80));
  });

  it("a reminder lasts 10 s; a notice without a link opens the Notices page", () => {
    const step = plan([arrival(reminder(1))]);
    expect(step).toMatchObject({
      kind: "single",
      title: "Reminder «Call the accountant»",
      description: "Call the accountant about the Q4 invoices.",
      href: "/agent/notices",
      duration: 10_000,
    });
  });

  it("only agent and reminder notices carry a description", () => {
    const failed = notice(1, {
      kind: "automation.run_failed",
      source: "automation",
      agentId: null,
      title: "«Weekly report» failed",
      body: null,
      link: { kind: "automation", automationId: AUTOMATION },
    });
    expect(plan([arrival(failed)])).toMatchObject({
      kind: "single",
      description: undefined,
      href: `/bots/automations?edit=${AUTOMATION}`,
    });
    const digest = notice(2, {
      kind: "digest.daily",
      source: "system",
      agentId: null,
      title: "Daily summary: 2 notices",
      body: "• One\n• Two",
      link: null,
    });
    expect(plan([arrival(digest)])).toMatchObject({ kind: "single", description: undefined });
  });

  it("a channel link opens the channel when the person knows it is one", () => {
    const task = notice(1, {
      kind: "task.finished",
      source: "task",
      title: "Nova finished «Draft»",
      body: null,
      link: { kind: "conversation", conversationId: CHANNEL },
    });
    const step = noticeToastPlan({
      notices: [arrival(task)],
      pathname: "/agent",
      windowMode: false,
      now: NOW,
      isChannel: (c) => c === CHANNEL,
    });
    expect(step).toMatchObject({ kind: "single", href: `/chat/${CHANNEL}` });
  });

  it("three within 5 s become one burst toast that replaces their singles", () => {
    const step = plan([arrival(notice(1), 4000), arrival(notice(2), 2000), arrival(notice(3))]);
    expect(step).toEqual({
      kind: "burst",
      id: NOTICE_BURST_TOAST_ID,
      title: "3 new notices",
      href: "/agent/notices",
      replaces: [`notice-toast-${id(1)}`, `notice-toast-${id(2)}`],
    });
    // Two within the window and one older: still singles.
    expect(plan([arrival(notice(1), 6000), arrival(notice(2), 2000), arrival(notice(3))]).kind).toBe(
      "single",
    );
    // A fourth keeps the burst, counted.
    const four = plan([
      arrival(notice(1), 3000),
      arrival(notice(2), 2000),
      arrival(notice(3), 1000),
      arrival(notice(4)),
    ]);
    expect(four).toMatchObject({ kind: "burst", title: "4 new notices" });
  });

  it("no toast on the Notices page, for a silent notice, in window mode, or over the conversation it leads to", () => {
    expect(plan([arrival(notice(1))], { pathname: "/agent/notices" })).toEqual({ kind: "none" });
    expect(plan([arrival(notice(1, { silent: true }))])).toEqual({ kind: "none" });
    expect(plan([arrival(notice(1))], { windowMode: true })).toEqual({ kind: "none" });
    expect(plan([arrival(notice(1))], { pathname: `/agent/c/${CHAT}` })).toEqual({ kind: "none" });
    expect(plan([arrival(notice(1))], { pathname: `/agent/${AGENT}/c/${CHAT}` })).toEqual({ kind: "none" });
    const message = notice(2, { link: { kind: "message", conversationId: CHAT, messageId: id(77) } });
    expect(plan([arrival(message)], { pathname: `/agent/c/${CHAT}` })).toEqual({ kind: "none" });
    // Another conversation in front: it toasts.
    expect(plan([arrival(notice(1))], { pathname: `/chat/${CHANNEL}` }).kind).toBe("single");
  });

  it("no toast for a notice already seen, done or snoozed by the time it was read", () => {
    expect(plan([arrival(notice(1, { state: "seen", seenAt: new Date(NOW).toISOString() }))])).toEqual({
      kind: "none",
    });
    expect(plan([arrival(notice(1, { state: "done", doneAt: new Date(NOW).toISOString() }))])).toEqual({
      kind: "none",
    });
  });

  it("quiet arrivals do not count towards a burst", () => {
    const step = plan([
      arrival(notice(1, { silent: true }), 3000),
      arrival(notice(2, { silent: true }), 2000),
      arrival(notice(3)),
    ]);
    expect(step.kind).toBe("single");
  });
});

// ---------------------------------------------------------------- the live listener

const TOPIC = `user:${ME}`;
const created = (seq: number, n: number, silent = false): TopicFrame => ({
  op: "ev",
  topic: TOPIC,
  seq,
  type: EventTypes.noticeCreated,
  data: { noticeId: id(n), kind: "agent.notice", silent },
});
const updated = (seq: number, n: number, extra: Record<string, unknown> = {}): TopicFrame => ({
  op: "ev",
  topic: TOPIC,
  seq,
  type: EventTypes.noticeUpdated,
  data: { noticeId: id(n), state: "open", ...extra },
});

const getMock = vi.mocked(api.get);
const toastMock = vi.mocked(toast);

function ctx(over: Partial<Parameters<typeof onNoticeToastFrame>[1]> = {}) {
  return {
    cursor: 10,
    seen: new Set<string>(),
    arrivals: [] as NoticeArrival[],
    now: () => NOW,
    where: () => ({ pathname: "/agent", windowMode: false, isChannel: () => false }),
    open: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  getMock.mockImplementation(async (path: string) => {
    const n = Number.parseInt(path.slice(-12), 16);
    return notice(n) as never;
  });
});
afterEach(() => {
  vi.useRealTimers();
  getMock.mockReset();
  toastMock.mockReset();
  vi.mocked(toast.dismiss).mockReset();
  nav.push.mockReset();
  vi.unstubAllGlobals();
});

describe("onNoticeToastFrame (frames carry ids only, D-25)", () => {
  it("an approval whose question is on this page needs no toast; any other one does (07.42-17)", async () => {
    const waiting = (n: number) =>
      notice(n, {
        kind: "approval.waiting",
        source: "system",
        agentId: null,
        title: "Your approval is needed",
        body: null,
        link: { kind: "approval", approvalId: id(100 + n) },
      });
    getMock.mockImplementation(
      async (path: string) => waiting(Number.parseInt(path.slice(-12), 16)) as never,
    );
    const answered = showQuestion(id(101));
    const c = ctx();
    await onNoticeToastFrame(created(11, 1), c);
    expect(toastMock).not.toHaveBeenCalled();
    await onNoticeToastFrame(created(12, 2), c);
    expect(toastMock).toHaveBeenCalledTimes(1);
    // The question came after its toast.
    dismissAnswerable(c.arrivals, id(102));
    dismissAnswerable(c.arrivals, id(999));
    expect(vi.mocked(toast.dismiss).mock.calls).toEqual([[`notice-toast-${id(2)}`]]);
    answered();
    await onNoticeToastFrame(created(13, 1), c);
    expect(toastMock).toHaveBeenCalledTimes(2);
  });

  it("reads a new notice by id under the person's session, then toasts it once with Open", async () => {
    const c = ctx();
    await onNoticeToastFrame(created(11, 1), c);
    await onNoticeToastFrame(created(11, 1), c);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock.mock.calls[0]?.[0]).toBe(`/api/v1/me/notices/${id(1)}`);
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [title, opts] = toastMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(title).toBe("Note from Nova 1");
    expect(opts).toMatchObject({ id: `notice-toast-${id(1)}`, description: "The supplier answered." });
    const action = opts.action as { label: string; onClick(): void };
    expect(action.label).toBe("Open");
    action.onClick();
    expect(c.open).toHaveBeenCalledWith(expect.objectContaining({ id: id(1) }), `/agent/c/${CHAT}`);
  });

  it("skips silent notices, other frame types and anything at or before the snapshot cursor, before any fetch", async () => {
    const c = ctx();
    await onNoticeToastFrame(created(11, 1, true), c);
    await onNoticeToastFrame(updated(12, 2), c);
    await onNoticeToastFrame(updated(13, 2, { state: "done" }), c);
    await onNoticeToastFrame(created(10, 3), c);
    await onNoticeToastFrame({ op: "eph", topic: TOPIC, type: EventTypes.noticeCreated, data: {} }, c);
    await onNoticeToastFrame({ ...created(14, 4), data: { noticeId: "nope" } } as TopicFrame, c);
    expect(getMock).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("a notice back from its snooze (returned) is announced again, once per return", async () => {
    const c = ctx();
    await onNoticeToastFrame(updated(20, 5, { returned: true }), c);
    await onNoticeToastFrame(updated(20, 5, { returned: true }), c);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledTimes(1);
    await onNoticeToastFrame(updated(31, 5, { returned: true }), c);
    expect(toastMock).toHaveBeenCalledTimes(2);
  });

  it("a notice created long ago (a replay after a long disconnection) does not toast", async () => {
    getMock.mockResolvedValue(notice(1, { createdAt: new Date(NOW - 11 * 60_000).toISOString() }) as never);
    await onNoticeToastFrame(created(11, 1), ctx());
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("the third arrival within 5 s dismisses the singles and shows one burst toast to the Notices page", async () => {
    const c = ctx();
    await onNoticeToastFrame(created(11, 1), c);
    await onNoticeToastFrame(created(12, 2), c);
    await onNoticeToastFrame(created(13, 3), c);
    expect(vi.mocked(toast.dismiss).mock.calls.map(([x]) => x)).toEqual([
      `notice-toast-${id(1)}`,
      `notice-toast-${id(2)}`,
    ]);
    const [title, opts] = toastMock.mock.calls.at(-1) as [string, Record<string, unknown>];
    expect(title).toBe("3 new notices");
    expect(opts.id).toBe(NOTICE_BURST_TOAST_ID);
    (opts.action as { onClick(): void }).onClick();
    expect(c.open).toHaveBeenCalledWith(null, "/agent/notices");
  });

  it("a reminder toast lasts 10 s", async () => {
    getMock.mockResolvedValue(reminder(1) as never);
    await onNoticeToastFrame(created(11, 1), ctx());
    expect(toastMock.mock.calls[0]?.[1]).toMatchObject({ duration: 10_000, description: expect.any(String) });
  });

  it("a failed read shows nothing", async () => {
    getMock.mockRejectedValue(new Error("404"));
    await onNoticeToastFrame(created(11, 1), ctx());
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe("NoticeToasts", () => {
  function mount(userSeq = 10) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(queryKeys.me, { user: { id: ME } } as unknown as MeResponse);
    qc.setQueryData(chatKeys.channels, { channels: [], userSeq });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <NoticeToasts />
      </QueryClientProvider>,
    );
  }

  it("renders nothing and listens on the person's own user topic", () => {
    expect(mount()).toBe("");
    expect(live.topic).toBe(TOPIC);
  });

  it("ignores notice.updated (no fetch) and reads a new notice by id", async () => {
    vi.stubGlobal("window", { location: { pathname: "/agent", search: "" } });
    mount();
    live.listener?.(updated(12, 2));
    live.listener?.(updated(13, 2, { state: "seen" }));
    await Promise.resolve();
    expect(getMock).not.toHaveBeenCalled();
    live.listener?.(created(14, 3));
    await vi.waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(getMock.mock.calls[0]?.[0]).toBe(`/api/v1/me/notices/${id(3)}`);
  });

  it("in window mode (?window=1 on an agent chat) nothing toasts", async () => {
    vi.stubGlobal("window", { location: { pathname: `/agent/c/${CHANNEL}`, search: "?window=1" } });
    nav.pathname = `/agent/c/${CHANNEL}`;
    mount();
    live.listener?.(created(14, 3));
    await vi.waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(toastMock).not.toHaveBeenCalled();
    nav.pathname = "/agent";
  });
});
