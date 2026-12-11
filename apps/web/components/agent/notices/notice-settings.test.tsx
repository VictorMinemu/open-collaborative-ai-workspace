import type { MeResponse, Notice, NoticeList, NoticePreferences, NoticeTab } from "@ocw/contracts";
import { type InfiniteData, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { ApiRequestError, api } from "@/lib/api";
import { noticeKeys } from "@/lib/notice-queries";
import { queryKeys } from "@/lib/queries";
import { ClearAllDialog, clearAllBody } from "./clear-all-dialog";
import { mutedRowsOf, NoticeSettingsSheet } from "./notice-settings-sheet";
import { NoticesPage } from "./notices-page";

/**
 * Clear all and the notice settings sheet (07.24 D-07, D-08, D-18; UI-SPEC § 6.5, § 6.6), rendered to static markup in
 * node (the web project's component tests): the dialog and the sheet render in place, and buttons, switches and inputs
 * are recorded with their props by test id so a test runs what pressing one runs, against a real query client and a
 * mocked `@/lib/api`. Focus moves, the real press and the touch sizes are the e2e's (plan 42).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  search: "",
  /** Each recorded control's props by `data-testid` (and `data-kind` when it has one: "notice-unmute:agent.notice"). */
  controls: new Map<string, Record<string, unknown>>(),
  dialog: null as Record<string, unknown> | null,
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId !== "string") return;
  const kind = props["data-kind"];
  h.controls.set(typeof kind === "string" ? `${testId}:${kind}` : testId, props);
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/notices",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/switch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/switch")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Switch: (props: Parameters<typeof actual.Switch>[0]) => {
      record(props as Recorded);
      return createElement(actual.Switch, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/input")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      return createElement(actual.Input, props);
    },
  };
});
// The dialog and the sheet in place (their portals render nothing on a server).
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.dialog = p;
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
  };
});
vi.mock("@/components/ui/sheet", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof import("@/components/ui/sheet")>()),
    Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement("div", { "data-sheet-open": "true" }, children) : null,
    SheetContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], class: p.className as string },
        children,
      ),
    SheetTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    SheetDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});

/** 12:00 in Madrid on Thursday 10 December 2026. */
const NOW = new Date("2026-12-10T11:00:00.000Z").getTime();
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function notice(n: number, over: Partial<Notice> = {}): Notice {
  return {
    id: id(n),
    kind: "agent.notice",
    source: "agent",
    agentId: AGENT,
    title: `Note from Nova ${n}`,
    body: "The supplier answered.",
    link: null,
    state: "open",
    silent: false,
    snoozedUntil: null,
    seenAt: null,
    doneAt: null,
    createdAt: at(-18 - n),
    ...over,
  };
}

const page = (
  items: Notice[],
  nextCursor: string | null = null,
): InfiniteData<NoticeList, string | null> => ({
  pages: [{ items, nextCursor }],
  pageParams: [null],
});

function client(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, {
    user: { id: id(900) },
    timeZone: "Europe/Madrid",
  } as unknown as MeResponse);
  qc.setQueryData(agentKeys.personal, {
    bots: [
      {
        id: AGENT,
        name: "Nova",
        avatarUrl: null,
        color: "emerald",
        status: "ready",
        dmId: null,
        unreadChats: 0,
      },
    ],
    max: 3,
    canCreate: true,
  });
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function renderPage(tab: NoticeTab, items: Notice[], qc = client(), next: string | null = null): string {
  h.search = tab === "open" ? "" : `tab=${tab}`;
  qc.setQueryData(noticeKeys.count, { unseen: items.filter((n) => n.state === "open").length });
  qc.setQueryData(noticeKeys.tab(tab), page(items, next));
  return wrap(qc, <NoticesPage backHref={null} />);
}

/** The control recorded under `key`, failing the test when it never rendered. */
function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close = "</button>") => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

const idsIn = (qc: QueryClient, tab: NoticeTab) =>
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
  h.controls.clear();
  h.dialog = null;
});
afterEach(() => {
  h.search = "";
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

// ---------------------------------------------------------------- Clear all (UI-SPEC § 6.5)

describe("clearAllBody", () => {
  it("names how many move to Done, in the singular for one", () => {
    expect(clearAllBody(5)).toBe("5 notices move to Done. Snoozed notices stay snoozed.");
    expect(clearAllBody(1)).toBe("1 notice moves to Done. Snoozed notices stay snoozed.");
  });

  it("says so when more open notices exist than the page has loaded", () => {
    expect(clearAllBody(50, true)).toBe("50+ notices move to Done. Snoozed notices stay snoozed.");
  });
});

describe("ClearAllDialog", () => {
  it("asks Clear all notices?, Cancel first with the first focus, Clear all as the default variant", () => {
    const out = wrap(client(), <ClearAllDialog open onOpenChange={() => {}} count={5} />);
    expect(out).toContain('data-testid="notices-clear-all-dialog"');
    expect(out).toContain("Clear all notices?");
    expect(out).toContain("5 notices move to Done. Snoozed notices stay snoozed.");
    const cancel = out.indexOf(">Cancel<");
    const confirm = out.indexOf('data-testid="notices-clear-all-confirm"');
    expect(cancel).toBeGreaterThan(0);
    expect(confirm).toBeGreaterThan(cancel);
    // Default variant: recoverable from Done, so not destructive.
    expect(elementOf(out, "notices-clear-all-confirm")).toContain("bg-primary");
    expect(elementOf(out, "notices-clear-all-confirm")).not.toContain("bg-destructive");
    expect(h.dialog?.initialFocus).toBeDefined();
    expect(control("notices-clear-all-cancel").ref).toBe(h.dialog?.initialFocus);
  });

  it("renders nothing while closed", () => {
    expect(wrap(client(), <ClearAllDialog open={false} onOpenChange={() => {}} count={5} />)).toBe("");
  });
});

describe("NoticesPage: the Clear all button (UI-SPEC § 6.5)", () => {
  it("shows on Open with rows, named Clear all notices, its words only from 640", () => {
    const out = renderPage("open", [notice(1), notice(2)]);
    const button = elementOf(out, "notices-clear-all");
    expect(button).toContain('aria-label="Clear all notices"');
    expect(button).toMatch(/<span class="[^"]*max-sm:sr-only[^"]*">Clear all<\/span>/);
    expect(button).toContain("max-lg:h-11");
    expect(button).toContain("max-sm:w-11");
  });

  it("is hidden on an empty Open, on Snoozed and on Done", () => {
    expect(renderPage("open", [])).not.toContain('data-testid="notices-clear-all"');
    expect(renderPage("snoozed", [notice(1, { state: "snoozed", snoozedUntil: at(60) })])).not.toContain(
      'data-testid="notices-clear-all"',
    );
    expect(renderPage("done", [notice(1, { state: "done", doneAt: at(-1) })])).not.toContain(
      'data-testid="notices-clear-all"',
    );
  });
});

describe("useClearAllNotices through the dialog (D-07)", () => {
  it("Clear all POSTs once, empties Open at once and toasts the server's count", async () => {
    const qc = client();
    qc.setQueryData(noticeKeys.tab("open"), page([notice(1), notice(2)]));
    qc.setQueryData(noticeKeys.count, { unseen: 2 });
    let resolve: (x: { count: number }) => void = () => {};
    vi.mocked(api.post).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const onOpenChange = vi.fn();
    wrap(qc, <ClearAllDialog open onOpenChange={onOpenChange} count={2} />);
    (control("notices-clear-all-confirm").onClick as () => void)();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await vi.waitFor(() => expect(idsIn(qc, "open")).toEqual([]));
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 0 });
    expect(api.post).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledWith("/api/v1/me/notices/clear-all", expect.anything());
    // The server moved one more than this page knew of (one arrived meanwhile): its count is the one told.
    resolve({ count: 3 });
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Moved 3 notices to Done"));
  });

  it("one notice is told in the singular", async () => {
    const qc = client();
    qc.setQueryData(noticeKeys.tab("open"), page([notice(1)]));
    vi.mocked(api.post).mockResolvedValueOnce({ count: 1 });
    wrap(qc, <ClearAllDialog open onOpenChange={() => {}} count={1} />);
    (control("notices-clear-all-confirm").onClick as () => void)();
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Moved 1 notice to Done"));
  });

  it("a failure puts Open and the count back and says so; offline says the offline sentence", async () => {
    const qc = client();
    const rows = [notice(1), notice(2)];
    qc.setQueryData(noticeKeys.tab("open"), page(rows));
    qc.setQueryData(noticeKeys.count, { unseen: 2 });
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    wrap(qc, <ClearAllDialog open onOpenChange={() => {}} count={2} />);
    (control("notices-clear-all-confirm").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't clear your notices. Try again."),
    );
    expect(idsIn(qc, "open")).toEqual(rows.map((n) => n.id));
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 2 });
    expect(vi.mocked(toast)).not.toHaveBeenCalled();

    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(0, "network_error", "Can't reach the server"),
    );
    (control("notices-clear-all-confirm").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
  });
});

// ---------------------------------------------------------------- Notice settings (UI-SPEC § 6.6)

const prefs = (over: Partial<NoticePreferences> = {}): NoticePreferences => ({
  digestEnabled: false,
  digestTime: "09:00",
  mutedKinds: [],
  timeZone: "Europe/Madrid",
  ...over,
});

function renderSheet(p: NoticePreferences | null, qc = client()): string {
  if (p) qc.setQueryData(noticeKeys.preferences, p);
  return wrap(qc, <NoticeSettingsSheet open onOpenChange={() => {}} />);
}

/** The markup's text, tags dropped (a sentence that holds a link reads as one). */
const textOf = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");

const cached = (qc: QueryClient) => qc.getQueryData<NoticePreferences>(noticeKeys.preferences);

describe("NoticesPage: the Notice settings button (UI-SPEC § 6.6)", () => {
  it("is in the band on every tab, named Notice settings, 44 × 44 below 1024", () => {
    for (const tab of ["open", "snoozed", "done"] as const) {
      const button = elementOf(renderPage(tab, []), "notices-settings");
      expect(button, tab).toContain('aria-label="Notice settings"');
      expect(button, tab).toContain("max-lg:size-11");
    }
  });

  it("is the focus Clear all hands back to (the Clear all button leaves with the rows)", () => {
    renderPage("open", [notice(1)]);
    expect(h.controls.get("notices-settings")?.ref).toBeDefined();
  });
});

describe("NoticeSettingsSheet", () => {
  it("off by default: the switch off, the time disabled, the zone with a Profile link, nothing muted", () => {
    const out = renderSheet(prefs());
    expect(out).toContain('data-testid="notice-settings-sheet"');
    expect(out).toContain("<h2>Notice settings</h2>");
    expect(out).toContain("Daily summary");
    expect(out).toContain("Send one summary a day");
    expect(out).toContain(
      "Notes, automation and task notices wait for one summary. Reminders and security notices still arrive at once.",
    );
    expect(control("notice-digest-switch").checked).toBe(false);
    expect(control("notice-digest-time").disabled).toBe(true);
    expect(control("notice-digest-time").value).toBe("09:00");
    expect(textOf(out)).toContain("In Madrid (Europe/Madrid). Change it in Profile.");
    expect(out).toContain('href="/settings/profile#time-zone"');
    expect(textOf(out)).toContain("Nothing muted. Use Mute on any notice to stop that kind.");
    expect(out).not.toContain('data-testid="notice-muted-row"');
    // Each change saves at once: there is no Save button.
    expect(out).not.toContain(">Save");
  });

  it("the switch is labelled by its row, a 44 px row", () => {
    const out = renderSheet(prefs());
    const label = out.slice(out.lastIndexOf("<label", out.indexOf("Send one summary a day")));
    expect(label.slice(0, label.indexOf(">"))).toContain("min-h-11");
    expect(label.indexOf('data-testid="notice-digest-switch"')).toBeGreaterThan(0);
    expect(label.indexOf('data-testid="notice-digest-switch"')).toBeLessThan(label.indexOf("</label>"));
  });

  it("on, with two muted kinds: the time enabled and one row per kind with its label and Unmute", () => {
    const out = renderSheet(
      prefs({ digestEnabled: true, mutedKinds: ["automation.run_failed", "agent.notice"] }),
    );
    expect(control("notice-digest-switch").checked).toBe(true);
    expect(control("notice-digest-time").disabled).toBe(false);
    const rows = out.match(/data-testid="notice-muted-row"/g) ?? [];
    expect(rows).toHaveLength(2);
    expect(out).toMatch(
      /data-testid="notice-muted-row"[^>]*data-kind="automation.run_failed"|data-kind="automation.run_failed"[^>]*data-testid="notice-muted-row"/,
    );
    expect(textOf(out)).toContain("Failed runs");
    expect(textOf(out)).toContain("Notes from agents");
    expect(out.indexOf("Failed runs")).toBeLessThan(out.indexOf("Notes from agents"));
    expect(control("notice-unmute:automation.run_failed")["aria-label"]).toBe("Unmute Failed runs");
    expect(control("notice-unmute:agent.notice")["aria-label"]).toBe("Unmute Notes from agents");
    expect(String(control("notice-unmute:agent.notice").className)).toContain("max-lg:h-11");
    expect(textOf(out)).not.toContain("Nothing muted.");
  });

  it("the zone is the person's when the settings carry none", () => {
    const qc = client();
    qc.setQueryData(queryKeys.me, { user: { id: id(900) }, timeZone: "Asia/Tokyo" } as unknown as MeResponse);
    expect(textOf(renderSheet(prefs({ timeZone: null }), qc))).toContain("In Tokyo (Asia/Tokyo).");
  });

  it("loading shows placeholders, never a switch; a failed load says so with Try again", () => {
    const loading = renderSheet(null);
    expect(loading).toContain('data-testid="notice-settings-loading"');
    expect(loading).not.toContain('data-testid="notice-digest-switch"');

    const qc = client();
    qc.getQueryCache()
      .build(qc, { queryKey: noticeKeys.preferences })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
    const failed = renderSheet(null, qc);
    expect(textOf(failed)).toContain("Couldn't load your notice settings.");
    expect(failed).toContain("Try again");
  });

  it("renders nothing while closed and reads nothing", () => {
    const out = wrap(client(), <NoticeSettingsSheet open={false} onOpenChange={() => {}} />);
    expect(out).toBe("");
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe("Notice settings save at once (D-08)", () => {
  it("turning the summary on PUTs digestEnabled, shows it at once and toasts Daily summary on", async () => {
    const qc = client();
    renderSheet(prefs(), qc);
    let resolve: (x: NoticePreferences) => void = () => {};
    vi.mocked(api.put).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    (control("notice-digest-switch").onCheckedChange as (on: boolean) => void)(true);
    await vi.waitFor(() => expect(cached(qc)?.digestEnabled).toBe(true));
    expect(api.put).toHaveBeenCalledWith(
      "/api/v1/me/notice-preferences",
      expect.objectContaining({ body: { digestEnabled: true } }),
    );
    resolve(prefs({ digestEnabled: true }));
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Daily summary on"));
  });

  it("turning it off toasts Daily summary off", async () => {
    const qc = client();
    renderSheet(prefs({ digestEnabled: true }), qc);
    vi.mocked(api.put).mockResolvedValueOnce(prefs());
    (control("notice-digest-switch").onCheckedChange as (on: boolean) => void)(false);
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Daily summary off"));
    expect(cached(qc)?.digestEnabled).toBe(false);
  });

  it("a failed switch rolls back and says Couldn't save your notice settings.", async () => {
    const qc = client();
    renderSheet(prefs(), qc);
    vi.mocked(api.put).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    (control("notice-digest-switch").onCheckedChange as (on: boolean) => void)(true);
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't save your notice settings."),
    );
    expect(cached(qc)).toEqual(prefs());
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });

  it("a new time saves when the field is left, and toasts Daily summary at {time}; the same or a blank time does not", async () => {
    const qc = client();
    renderSheet(prefs({ digestEnabled: true }), qc);
    const blur = control("notice-digest-time").onBlur as (e: { currentTarget: { value: string } }) => void;
    blur({ currentTarget: { value: "09:00" } });
    blur({ currentTarget: { value: "" } });
    expect(api.put).not.toHaveBeenCalled();
    vi.mocked(api.put).mockResolvedValueOnce(prefs({ digestEnabled: true, digestTime: "18:30" }));
    blur({ currentTarget: { value: "18:30" } });
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Daily summary at 18:30"));
    expect(api.put).toHaveBeenCalledWith(
      "/api/v1/me/notice-preferences",
      expect.objectContaining({ body: { digestTime: "18:30" } }),
    );
    expect(cached(qc)?.digestTime).toBe("18:30");
  });

  it("a failed time rolls back with the same sentence; offline says the offline sentence", async () => {
    const qc = client();
    renderSheet(prefs({ digestEnabled: true }), qc);
    vi.mocked(api.put).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    const blur = control("notice-digest-time").onBlur as (e: { currentTarget: { value: string } }) => void;
    blur({ currentTarget: { value: "07:15" } });
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't save your notice settings."),
    );
    expect(cached(qc)?.digestTime).toBe("09:00");

    vi.mocked(api.put).mockRejectedValueOnce(
      new ApiRequestError(0, "network_error", "Can't reach the server"),
    );
    (control("notice-digest-switch").onCheckedChange as (on: boolean) => void)(false);
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
    expect(cached(qc)?.digestEnabled).toBe(true);
  });

  it("Unmute DELETEs the kind, the row leaves and toasts Unmuted “{label}”.", async () => {
    const qc = client();
    renderSheet(prefs({ mutedKinds: ["automation.run_failed", "agent.notice"] }), qc);
    let resolve: () => void = () => {};
    vi.mocked(api.del).mockReturnValueOnce(new Promise<undefined>((r) => (resolve = () => r(undefined))));
    (control("notice-unmute:automation.run_failed").onClick as () => void)();
    await vi.waitFor(() => expect(cached(qc)?.mutedKinds).toEqual(["agent.notice"]));
    expect(api.del).toHaveBeenCalledWith("/api/v1/me/notice-mutes/automation.run_failed");
    resolve();
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Unmuted “Failed runs”."));
  });

  it("a failed Unmute returns the row and says Couldn't unmute “{label}”. Try again.", async () => {
    const qc = client();
    renderSheet(prefs({ mutedKinds: ["automation.run_failed", "agent.notice"] }), qc);
    vi.mocked(api.del).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    (control("notice-unmute:agent.notice").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't unmute “Notes from agents”. Try again."),
    );
    expect(cached(qc)?.mutedKinds).toEqual(["automation.run_failed", "agent.notice"]);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });
});

describe("the mutable 07.26 kinds appear in settings (UI-SPEC § 7.6, R20)", () => {
  const MUTED = [
    "connector.proposed",
    "connector.approved",
    "connector.rejected",
    "onboarding.paused",
  ] as NoticePreferences["mutedKinds"];

  it("mutedRowsOf: one row per label in first-muted order, a label's kinds together", () => {
    expect(mutedRowsOf(MUTED)).toEqual([
      { label: "Connector proposals", kinds: ["connector.proposed"] },
      { label: "Connector decisions", kinds: ["connector.approved", "connector.rejected"] },
      { label: "Interview reminders", kinds: ["onboarding.paused"] },
    ]);
    expect(
      mutedRowsOf([
        "connector.expired",
        "agent.notice",
        "connector.approved",
      ] as NoticePreferences["mutedKinds"]),
    ).toEqual([
      { label: "Connector decisions", kinds: ["connector.expired", "connector.approved"] },
      { label: "Notes from agents", kinds: ["agent.notice"] },
    ]);
    expect(mutedRowsOf([])).toEqual([]);
  });

  it("three rows, Connector decisions once, each with Unmute {label}", () => {
    const out = renderSheet(prefs({ mutedKinds: MUTED }));
    const rows = out.match(/data-testid="notice-muted-row"/g) ?? [];
    expect(rows).toHaveLength(3);
    const text = textOf(out);
    expect(text.indexOf("Connector proposals")).toBeLessThan(text.indexOf("Connector decisions"));
    expect(text.indexOf("Connector decisions")).toBeLessThan(text.indexOf("Interview reminders"));
    expect(text.split("Connector decisions")).toHaveLength(2);
    // A row's data-kind is its first kind, so the focus rule and the test ids hold.
    expect(control("notice-unmute:connector.approved")["aria-label"]).toBe("Unmute Connector decisions");
    expect(control("notice-unmute:connector.proposed")["aria-label"]).toBe("Unmute Connector proposals");
    expect(control("notice-unmute:onboarding.paused")["aria-label"]).toBe("Unmute Interview reminders");
    expect(h.controls.has("notice-unmute:connector.rejected")).toBe(false);
  });

  it("Unmute Connector decisions unmutes both kinds of the row and toasts once", async () => {
    const qc = client();
    renderSheet(prefs({ mutedKinds: MUTED }), qc);
    vi.mocked(api.del).mockResolvedValue(undefined);
    (control("notice-unmute:connector.approved").onClick as () => void)();
    await vi.waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Unmuted “Connector decisions”."));
    expect(api.del).toHaveBeenCalledWith("/api/v1/me/notice-mutes/connector.approved");
    expect(api.del).toHaveBeenCalledWith("/api/v1/me/notice-mutes/connector.rejected");
    expect(cached(qc)?.mutedKinds).toEqual(["connector.proposed", "onboarding.paused"]);
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
  });

  it("the older one-kind rows render exactly as before", () => {
    const out = renderSheet(prefs({ mutedKinds: ["automation.run_failed", "agent.notice"] }));
    expect(out.match(/data-testid="notice-muted-row"/g) ?? []).toHaveLength(2);
    expect(control("notice-unmute:automation.run_failed")["aria-label"]).toBe("Unmute Failed runs");
    expect(control("notice-unmute:agent.notice")["aria-label"]).toBe("Unmute Notes from agents");
  });
});
