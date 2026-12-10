import type { MeResponse, Notice, NoticeList } from "@ocw/contracts";
import { type InfiniteData, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { noticeKeys } from "@/lib/notice-queries";
import { queryKeys } from "@/lib/queries";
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
