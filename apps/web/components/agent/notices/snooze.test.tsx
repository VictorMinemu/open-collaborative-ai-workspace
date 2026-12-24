import {
  type MeResponse,
  MUTABLE_NOTICE_KINDS,
  type Notice,
  type NoticeList,
  type NoticePreferences,
} from "@ocw/contracts";
import { type InfiniteData, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { applyNoticeUpdate, noticeKeys, unmuteNoticeKind } from "@/lib/notice-queries";
import { queryKeys } from "@/lib/queries";
import { NoticeRow } from "./notice-row";
import { muteReasonOf, NoticeRowMenu } from "./notice-row-menu";
import { SnoozeMenu, snoozeMenuItems } from "./snooze-menu";
import { pickSnoozeError, SnoozePickDialog } from "./snooze-pick-dialog";

/**
 * Snooze (07.24 D-07, D-18; UI-SPEC § 6.3, § 10.3): the presets resolve in the person's zone whatever the browser's,
 * the menu lists them with their resolved times, a preset snoozes optimistically through `PATCH /me/notices/:id` and
 * rolls back with its sentence, and the pick dialog defaults to tomorrow 09:00, names the zone, previews the return and
 * refuses a past time or one more than a year ahead. Rendered to static markup in node (the web project's component
 * tests): the sheet and the dialog render in place, and the menu rows are recorded with their props so a test runs what
 * choosing one runs. Focus, the anchored dropdown and the real press are the e2e's.
 */

const h = vi.hoisted(() => ({
  sheet: true,
  wide: false,
  deviceZone: "Europe/Madrid" as string | null,
  items: new Map<string, Record<string, unknown> & { onSelect: () => void }>(),
}));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/notices",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/lib/time-zone", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/time-zone")>()),
  deviceTimeZone: () => h.deviceZone,
}));
vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useMediaQuery: (query: string) =>
    query.includes("max-width: 639px") ? h.sheet : query.includes("min-width: 1024px") ? h.wide : false,
}));
// The sheet and the dialog in place (their portals render nothing on a server).
vi.mock("@/components/ui/sheet", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof import("@/components/ui/sheet")>()),
    Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
      createElement("div", { "data-sheet-open": String(open) }, children),
    SheetTrigger: ({ render }: { render: ReactNode }) => render,
    SheetContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], "data-surface": p["data-surface"] },
        children,
      ),
    SheetTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children),
  };
});
// Each menu row as it renders, with its props recorded by test id (what a press runs).
vi.mock("@/components/ai-chat/ai-chat-header", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ai-chat/ai-chat-header")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    AiChatMenuItem: (props: Parameters<typeof actual.AiChatMenuItem>[0]) => {
      if (props.testId) h.items.set(props.testId, props);
      return createElement(actual.AiChatMenuItem, props);
    },
  };
});

/** Wednesday 10 December 2025, 11:41 in Madrid. */
const NOW = new Date("2025-12-10T10:41:00.000Z");
const NOTICE_ID = "7a1e2b3c-4d5e-4f60-8a71-000000000001";
const OTHER_ID = "7a1e2b3c-4d5e-4f60-8a71-000000000002";

function notice(over: Partial<Notice> = {}): Notice {
  return {
    id: NOTICE_ID,
    kind: "agent.notice",
    source: "agent",
    agentId: null,
    title: "Note from Nova",
    body: "The supplier answered.",
    link: null,
    state: "open",
    silent: false,
    snoozedUntil: null,
    seenAt: null,
    doneAt: null,
    createdAt: "2025-12-10T09:00:00.000Z",
    ...over,
  };
}

const page = (items: Notice[]): InfiniteData<NoticeList, string | null> => ({
  pages: [{ items, nextCursor: null }],
  pageParams: [null],
});

function seeded(zone = "Europe/Madrid"): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(queryKeys.me, { user: { id: OTHER_ID }, timeZone: zone } as unknown as MeResponse);
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

const idsIn = (qc: QueryClient, tab: "open" | "snoozed") =>
  (qc.getQueryData<InfiniteData<NoticeList>>(noticeKeys.tab(tab))?.pages ?? []).flatMap((p) =>
    p.items.map((x) => x.id),
  );

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  h.sheet = true;
  h.wide = false;
  h.deviceZone = "Europe/Madrid";
  h.items.clear();
});
afterEach(() => {
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(api.patch).mockReset();
  vi.mocked(api.post).mockReset();
  vi.mocked(api.del).mockReset();
});

describe("snoozeMenuItems: the presets in the person's zone (UI-SPEC § 6.3, § 10.3)", () => {
  it("1 hour, Tomorrow 9:00 and Next Monday 9:00, each with its instant and resolved time", () => {
    const items = snoozeMenuItems(NOW, "Europe/Madrid", "Europe/Madrid");
    expect(items.map((i) => [i.testId, i.label, i.at.toISOString(), i.resolved])).toEqual([
      ["snooze-1h", "1 hour", "2025-12-10T11:41:00.000Z", "12:41"],
      ["snooze-tomorrow", "Tomorrow 9:00", "2025-12-11T08:00:00.000Z", "Thu"],
      ["snooze-monday", "Next Monday 9:00", "2025-12-15T08:00:00.000Z", "15 Dec"],
    ]);
  });

  it("on a Monday, Next Monday is the Monday a week later", () => {
    const monday = new Date("2025-12-15T10:00:00.000Z");
    const items = snoozeMenuItems(monday, "Europe/Madrid", "Europe/Madrid");
    expect(items[2]?.at.toISOString()).toBe("2025-12-22T08:00:00.000Z");
    expect(items[2]?.resolved).toBe("22 Dec");
  });

  it("a browser in New York still sees Madrid times, with the city", () => {
    const items = snoozeMenuItems(NOW, "Europe/Madrid", "America/New_York");
    expect(items.map((i) => [i.at.toISOString(), i.resolved])).toEqual([
      ["2025-12-10T11:41:00.000Z", "12:41 (Madrid)"],
      ["2025-12-11T08:00:00.000Z", "Thu (Madrid)"],
      ["2025-12-15T08:00:00.000Z", "15 Dec (Madrid)"],
    ]);
  });

  it("an hour that crosses midnight names its day", () => {
    const late = new Date("2025-12-10T22:30:00.000Z"); // 23:30 in Madrid
    expect(snoozeMenuItems(late, "Europe/Madrid", "Europe/Madrid")[0]?.resolved).toBe("Thu 00:30");
  });
});

describe("SnoozeMenu (UI-SPEC § 6.3)", () => {
  it("lists the presets with their resolved times, then Pick a date and time…, titled Snooze until", () => {
    const out = wrap(
      seeded(),
      <SnoozeMenu notice={notice()} open onOpenChange={() => {}} trigger={<button type="button" />} />,
    );
    expect(out).toContain('data-testid="snooze-menu"');
    expect(out).toContain("<h2>Snooze until</h2>");
    const order = ["snooze-1h", "snooze-tomorrow", "snooze-monday", "snooze-pick"].map((t) =>
      out.indexOf(`data-testid="${t}"`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain("12:41");
    expect(out).toContain("Pick a date and time…");
    expect(out).toContain('role="separator"');
  });

  it("choosing a preset PATCHes the snooze, leaves Open at once and toasts Snoozed until {when} with Undo", async () => {
    const qc = seeded();
    const n = notice();
    qc.setQueryData(noticeKeys.tab("open"), page([n]));
    qc.setQueryData(noticeKeys.tab("snoozed"), page([]));
    qc.setQueryData(noticeKeys.count, { unseen: 1 });
    let resolve: (x: Notice) => void = () => {};
    vi.mocked(api.patch).mockReturnValueOnce(new Promise<Notice>((r) => (resolve = r)));
    const onSnoozed = vi.fn();
    wrap(qc, <SnoozeMenu notice={n} open onOpenChange={() => {}} onSnoozed={onSnoozed} sheet />);

    h.items.get("snooze-tomorrow")?.onSelect();
    expect(onSnoozed).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(idsIn(qc, "open")).toEqual([]));
    expect(idsIn(qc, "snoozed")).toEqual([n.id]);
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 0 });
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/me/notices/${n.id}`,
      expect.objectContaining({ body: { state: "snoozed", snoozedUntil: "2025-12-11T08:00:00.000Z" } }),
    );

    resolve({ ...n, state: "snoozed", snoozedUntil: "2025-12-11T08:00:00.000Z" });
    await vi.waitFor(() =>
      expect(vi.mocked(toast)).toHaveBeenCalledWith(
        "Snoozed until 11 Dec, 09:00",
        expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
      ),
    );

    // Undo puts it back as it was: open.
    vi.mocked(api.patch).mockResolvedValueOnce(n);
    const call = vi.mocked(toast).mock.calls[0]?.[1] as unknown as { action: { onClick: () => void } };
    call.action.onClick();
    await vi.waitFor(() =>
      expect(api.patch).toHaveBeenLastCalledWith(
        `/api/v1/me/notices/${n.id}`,
        expect.objectContaining({ body: { state: "open" } }),
      ),
    );
  });

  it("a failed snooze puts the row back in Open and says so; offline says the offline sentence", async () => {
    const qc = seeded();
    const n = notice();
    qc.setQueryData(noticeKeys.tab("open"), page([n]));
    qc.setQueryData(noticeKeys.count, { unseen: 1 });
    vi.mocked(api.patch).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    wrap(qc, <SnoozeMenu notice={n} open onOpenChange={() => {}} sheet />);

    h.items.get("snooze-1h")?.onSelect();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't snooze the notice. Try again."),
    );
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/me/notices/${n.id}`,
      expect.objectContaining({ body: { state: "snoozed", snoozedUntil: "2025-12-10T11:41:00.000Z" } }),
    );
    expect(idsIn(qc, "open")).toEqual([n.id]);
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 1 });

    vi.mocked(api.patch).mockRejectedValueOnce(
      new ApiRequestError(0, "network_error", "Can't reach the server"),
    );
    h.items.get("snooze-monday")?.onSelect();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
    expect(idsIn(qc, "open")).toEqual([n.id]);
  });
});

describe("Pick a date and time (UI-SPEC § 6.3)", () => {
  it("refuses a past time and one more than a year ahead; tomorrow 09:00 is fine", () => {
    expect(pickSnoozeError("2025-12-10", "09:00", "Europe/Madrid", NOW)).toBe("Pick a time in the future.");
    expect(pickSnoozeError("2025-12-10", "11:41", "Europe/Madrid", NOW)).toBe("Pick a time in the future.");
    expect(pickSnoozeError("2026-12-11", "11:41", "Europe/Madrid", NOW)).toBe("Pick a time within a year.");
    expect(pickSnoozeError("2025-12-11", "09:00", "Europe/Madrid", NOW)).toBeNull();
    expect(pickSnoozeError("2026-12-10", "11:41", "Europe/Madrid", NOW)).toBeNull();
    // Nothing to judge yet (an emptied field): no sentence, and Snooze stays disabled.
    expect(pickSnoozeError("", "09:00", "Europe/Madrid", NOW)).toBeNull();
  });

  it("defaults to tomorrow 09:00, names the zone and previews the return; Cancel first, Snooze enabled", () => {
    const out = wrap(seeded(), <SnoozePickDialog open onOpenChange={() => {}} onPick={() => {}} />);
    expect(out).toContain('data-testid="snooze-pick-dialog"');
    expect(out).toContain("Snooze until");
    expect(out).toMatch(/<input[^>]*type="date"[^>]*value="2025-12-11"/);
    expect(out).toMatch(/<input[^>]*type="time"[^>]*value="09:00"/);
    expect(out).toContain("In Madrid (Europe/Madrid).");
    expect(out).toContain("Returns Thu 11 Dec, 09:00");
    expect(out).toMatch(/aria-live="polite"/);
    expect(out.indexOf(">Cancel<")).toBeLessThan(out.indexOf(">Snooze<"));
    expect(out).not.toMatch(/<button[^>]*disabled=""[^>]*>Snooze</);
    expect(out).not.toContain('role="alert"');
  });

  it("the zone is the person's, never the browser's", () => {
    h.deviceZone = "America/New_York";
    const out = wrap(
      seeded("Asia/Tokyo"),
      <SnoozePickDialog open onOpenChange={() => {}} onPick={() => {}} />,
    );
    // 19:41 in Tokyo on Wednesday: tomorrow is Thursday 11 December there.
    expect(out).toContain("In Tokyo (Asia/Tokyo).");
    expect(out).toContain("Returns Thu 11 Dec, 09:00");
  });
});

// ---------------------------------------------------------------- the row menu and Mute (UI-SPEC § 6.2, § 6.4)

const CHAT = "5d1c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
const linked = (over: Partial<Notice> = {}) =>
  notice({ link: { kind: "conversation", conversationId: CHAT }, ...over });

/** One test id's element, from its opening tag to the end of its markup. */
const itemOf = (html: string, testId: string) => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf("</button>", start));
};

const prefs = (mutedKinds: NoticePreferences["mutedKinds"] = []): NoticePreferences => ({
  digestEnabled: false,
  digestTime: "09:00",
  mutedKinds,
  timeZone: "Europe/Madrid",
});

describe("NoticeRowMenu (UI-SPEC § 6.4)", () => {
  it("on a phone: Open, Mark as seen, Snooze…, a separator, then Mute “Notes from agents” notices", () => {
    const out = wrap(
      seeded(),
      <NoticeRowMenu notice={linked()} tab="open" href={`/agent/c/${CHAT}`} onSnooze={() => {}} />,
    );
    expect(out).toContain('data-testid="notice-row-menu"');
    const order = ["notice-open", "notice-seen", "notice-snooze", "notice-mute"].map((t) =>
      out.indexOf(`data-testid="${t}"`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const separator = out.indexOf('role="separator"');
    expect(separator).toBeGreaterThan(order[2] as number);
    expect(separator).toBeLessThan(order[3] as number);
    expect(itemOf(out, "notice-seen")).toContain("Mark as seen");
    const mute = itemOf(out, "notice-mute");
    expect(mute).toContain("Mute “Notes from agents” notices");
    expect(mute).not.toContain("aria-disabled");
    // The trigger names the notice.
    expect(out).toContain('aria-label="More for Note from Nova"');
    expect(out).toContain('data-testid="notice-more"');
  });

  it("without a link there is no Open; on a desktop only what the row lacks (Mute, Mark as new)", () => {
    expect(wrap(seeded(), <NoticeRowMenu notice={notice()} tab="open" />)).not.toContain(
      'data-testid="notice-open"',
    );
    h.wide = true;
    const unseen = wrap(seeded(), <NoticeRowMenu notice={linked()} tab="open" href={`/agent/c/${CHAT}`} />);
    for (const t of ["notice-open", "notice-seen", "notice-snooze"]) expect(unseen).not.toContain(t);
    expect(unseen).toContain('data-testid="notice-mute"');
    expect(unseen).not.toContain('role="separator"');
    const seen = wrap(
      seeded(),
      <NoticeRowMenu notice={linked({ state: "seen", seenAt: "2025-12-10T09:30:00.000Z" })} tab="open" />,
    );
    expect(itemOf(seen, "notice-seen")).toContain("Mark as new");
  });

  it("kinds that can't be muted say why, as a described second line, and stay focusable", () => {
    const cases = [
      ["system.account_needs_sign_in", "system", "Account sign-in", "Security notices can't be muted."],
      ["system.setup_token_expiring", "system", "Setup token expiry", "Security notices can't be muted."],
      ["reminder", "reminder", "Reminders", "You set this reminder. Cancel it in Tools → Jobs instead."],
      ["digest.daily", "system", "Daily summary", "Turn the daily summary off in Notice settings."],
    ] as const;
    for (const [kind, source, label, reason] of cases) {
      h.items.clear();
      const out = wrap(seeded(), <NoticeRowMenu notice={notice({ kind, source })} tab="open" />);
      const mute = itemOf(out, "notice-mute");
      expect(mute, kind).toContain('aria-disabled="true"');
      expect(mute, kind).toContain(`Mute “${label}” notices`);
      const described = /aria-describedby="([^"]+)"/.exec(mute)?.[1];
      expect(described, kind).toBeTruthy();
      expect(mute, kind).toContain(`id="${described}"`);
      expect(mute, kind).toContain(reason.replaceAll("'", "&#x27;"));
      // Pressing it does nothing.
      h.items.get("notice-mute")?.onSelect();
      expect(api.post).not.toHaveBeenCalled();
      expect(muteReasonOf(kind)).toBe(reason);
    }
    for (const kind of MUTABLE_NOTICE_KINDS) expect(muteReasonOf(kind), kind).toBeNull();
  });

  it("Mark as new on a seen notice sends open; it is new again and counts", async () => {
    const qc = seeded();
    const seen = linked({ state: "seen", seenAt: "2025-12-10T09:30:00.000Z" });
    qc.setQueryData(noticeKeys.tab("open"), page([seen]));
    qc.setQueryData(noticeKeys.count, { unseen: 0 });
    vi.mocked(api.patch).mockReturnValueOnce(new Promise<Notice>(() => {}));
    const out = wrap(qc, <NoticeRowMenu notice={seen} tab="open" />);
    expect(itemOf(out, "notice-seen")).toContain("Mark as new");
    h.items.get("notice-seen")?.onSelect();
    await vi.waitFor(() => expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 1 }));
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/me/notices/${seen.id}`,
      expect.objectContaining({ body: { state: "open" } }),
    );
    const now = new Date();
    expect(applyNoticeUpdate(seen, { state: "open" }, now)).toMatchObject({ state: "open", seenAt: null });
    // A move back from Done or Snoozed keeps it seen, as the server does.
    const done = notice({
      state: "done",
      seenAt: "2025-12-10T09:30:00.000Z",
      doneAt: "2025-12-10T10:00:00.000Z",
    });
    expect(applyNoticeUpdate(done, { state: "open" }, now).seenAt).toBe("2025-12-10T09:30:00.000Z");
  });

  it("Mute posts the kind, adds it to the cached settings and toasts with Undo; Undo deletes it", async () => {
    const qc = seeded();
    qc.setQueryData(noticeKeys.preferences, prefs());
    vi.mocked(api.post).mockResolvedValueOnce(null);
    wrap(qc, <NoticeRowMenu notice={notice()} tab="open" />);
    h.items.get("notice-mute")?.onSelect();
    await vi.waitFor(() =>
      expect(vi.mocked(toast)).toHaveBeenCalledWith(
        "You won't get “Notes from agents” notices.",
        expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
      ),
    );
    expect(api.post).toHaveBeenCalledWith(
      "/api/v1/me/notice-mutes",
      expect.objectContaining({ body: { kind: "agent.notice" } }),
    );
    expect(qc.getQueryData<NoticePreferences>(noticeKeys.preferences)?.mutedKinds).toEqual(["agent.notice"]);

    vi.mocked(api.del).mockResolvedValueOnce(null);
    const call = vi.mocked(toast).mock.calls[0]?.[1] as unknown as { action: { onClick: () => void } };
    call.action.onClick();
    await vi.waitFor(() => expect(api.del).toHaveBeenCalledWith("/api/v1/me/notice-mutes/agent.notice"));
    await vi.waitFor(() =>
      expect(qc.getQueryData<NoticePreferences>(noticeKeys.preferences)?.mutedKinds).toEqual([]),
    );
  });

  it("a failed mute rolls back and says so; a failed unmute does too", async () => {
    const qc = seeded();
    qc.setQueryData(noticeKeys.preferences, prefs());
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    wrap(qc, <NoticeRowMenu notice={notice({ kind: "task.finished", source: "task" })} tab="open" />);
    h.items.get("notice-mute")?.onSelect();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        "Couldn't mute “Finished tasks” notices. Try again.",
      ),
    );
    expect(qc.getQueryData<NoticePreferences>(noticeKeys.preferences)?.mutedKinds).toEqual([]);

    qc.setQueryData(noticeKeys.preferences, prefs(["task.finished"]));
    vi.mocked(api.del).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    await expect(unmuteNoticeKind(qc, "task.finished")).rejects.toBeInstanceOf(ApiRequestError);
    expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith("Couldn't unmute “Finished tasks”. Try again.");
    expect(qc.getQueryData<NoticePreferences>(noticeKeys.preferences)?.mutedKinds).toEqual(["task.finished"]);
  });
});

describe("NoticeRow actions by width (UI-SPEC § 6.2)", () => {
  const rowMarkup = (n: Notice, tab: "open" | "snoozed" | "done" = "open") => {
    const qc = seeded();
    return wrap(
      qc,
      <ul>
        <NoticeRow notice={n} tab={tab} />
      </ul>,
    );
  };
  /** The row's own action buttons: everything before its menu. */
  const actionsOf = (html: string) => {
    const menu = html.indexOf('data-testid="notice-row-menu"');
    return menu === -1 ? html : html.slice(0, menu);
  };

  it("below 1024: Done and More only (44 × 44); Mark as seen and Snooze live in More", () => {
    const out = rowMarkup(linked());
    const own = actionsOf(out);
    expect(own).toContain('data-testid="notice-done"');
    expect(own).toContain('data-testid="notice-more"');
    expect(own).not.toContain('data-testid="notice-seen"');
    expect(own).not.toContain('data-testid="notice-snooze"');
    expect(itemOf(own, "notice-more")).toContain("max-lg:size-11");
    expect(out).toContain('data-testid="notice-row-menu"');
  });

  it("from 1024: Mark as seen, Snooze, Done and More beside each other", () => {
    h.wide = true;
    h.sheet = false;
    const out = rowMarkup(linked());
    const order = ["notice-seen", "notice-snooze", "notice-done", "notice-more"].map((t) =>
      out.indexOf(`data-testid="${t}"`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain('aria-label="Snooze Note from Nova"');
  });

  it("Snoozed rows keep Unsnooze, Snooze, Done and More; Done rows have no Snooze and no More", () => {
    h.wide = true;
    h.sheet = false;
    const snoozed = rowMarkup(
      notice({ state: "snoozed", snoozedUntil: "2025-12-11T08:00:00.000Z" }),
      "snoozed",
    );
    for (const t of ["notice-unsnooze", "notice-snooze", "notice-done", "notice-more"])
      expect(snoozed, t).toContain(`data-testid="${t}"`);
    const done = rowMarkup(notice({ state: "done", doneAt: "2025-12-10T10:00:00.000Z" }), "done");
    for (const t of ["notice-snooze", "notice-done", "notice-more"])
      expect(done, t).not.toContain(`data-testid="${t}"`);
    expect(done).toContain('data-testid="notice-reopen"');
  });
});
