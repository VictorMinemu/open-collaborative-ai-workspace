import type { MeResponse, Notice, NoticeList, NoticeTab } from "@ocw/contracts";
import { type InfiniteData, MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { ApiRequestError, api } from "@/lib/api";
import {
  noticeErrorText,
  noticeHref,
  noticeKeys,
  noticeMutationOptions,
  restoreUpdate,
} from "@/lib/notice-queries";
import { queryKeys } from "@/lib/queries";
import { NewNoticesPill, NoticesPage } from "./notices-page";

const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/notices",
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

/**
 * The Notices page (07.24 D-05, D-07, D-25; UI-SPEC § 6.1, § 6.2, § 6.8): tabs as URL state, unseen and seen rows,
 * bodies as plain text, each tab's actions, the page states and the new-notices pill, rendered to static markup from a
 * seeded query cache; and the optimistic actions run through the real mutation options against a query client.
 */

/** 12:00 in Madrid on Thursday 10 December 2026. */
const NOW = new Date("2026-12-10T11:00:00.000Z").getTime();
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const CHAT = "5d1c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function notice(n: number, over: Partial<Notice> = {}): Notice {
  return {
    id: id(n),
    kind: "agent.notice",
    source: "agent",
    agentId: AGENT,
    title: `Note from Nova ${n}`,
    body: "The supplier answered; the contract draft is in your files.",
    link: { kind: "conversation", conversationId: CHAT },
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

type Seed = { data: Notice[]; next?: string | null } | { error: true } | { pending: true };

function client(): QueryClient {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
}

function render(tab: NoticeTab, seed: Seed, unseen = 0): string {
  nav.search = tab === "open" ? "" : `tab=${tab}`;
  const qc = client();
  qc.setQueryData(queryKeys.me, {
    user: { id: id(900) },
    timeZone: "Europe/Madrid",
  } as unknown as MeResponse);
  qc.setQueryData(noticeKeys.count, { unseen });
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
  if ("data" in seed) qc.setQueryData(noticeKeys.tab(tab), page(seed.data, seed.next ?? null));
  if ("error" in seed) {
    qc.getQueryCache()
      .build(qc, { queryKey: noticeKeys.tab(tab) })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <NoticesPage backHref={null} />
    </QueryClientProvider>,
  );
}

/** One row's markup by notice id. */
const rowOf = (html: string, noticeId: string) => {
  const start = html.indexOf(`data-id="${noticeId}"`);
  return html.slice(html.lastIndexOf("<article", start), html.indexOf("</article>", start));
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
afterEach(() => {
  nav.search = "";
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(api.patch).mockReset();
});

describe("NoticesPage: tabs (UI-SPEC § 6.1)", () => {
  it("?tab=snoozed selects Snoozed and reads its list; Open is the default", () => {
    const snoozed = notice(1, { state: "snoozed", snoozedUntil: at(60 * 21) });
    const out = render("snoozed", { data: [snoozed] });
    expect(out).toContain('data-testid="notices-tabs"');
    expect(out).toMatch(/<button[^>]*aria-selected="true"[^>]*data-value="snoozed"/);
    expect(out).toContain(`data-id="${snoozed.id}"`);
    expect(out).toContain('aria-label="Snoozed notices"');

    const open = render("open", { data: [notice(2)] });
    expect(open).toMatch(/<button[^>]*aria-selected="true"[^>]*data-value="open"/);
    expect(open).toContain('aria-label="Open notices"');
    expect(open).toContain('data-page="notices"');
  });

  it("names the band's count: Notices, 5 new", () => {
    const out = render("open", { data: [notice(1)] }, 5);
    const h1 = out.slice(out.indexOf("<h1"), out.indexOf("</h1>"));
    expect(h1).toContain("Notices");
    expect(h1).toContain('<span class="sr-only">, 5 new</span>');
  });
});

describe("NoticeRow (UI-SPEC § 6.2)", () => {
  it("an unseen agent notice: dot, (new), 600 title, body; seen: dimmed, no dot", () => {
    const unseen = notice(1);
    const seen = notice(2, { state: "seen", seenAt: at(-5) });
    const out = render("open", { data: [unseen, seen] });

    const u = rowOf(out, unseen.id);
    expect(u).toContain('data-seen="false"');
    expect(u).toContain('data-testid="notice-unseen-dot"');
    expect(u).toContain('<span class="sr-only"> (new)</span>');
    expect(u).toMatch(/<h2[^>]*class="[^"]*\bfont-semibold\b/);
    expect(u).toContain("The supplier answered; the contract draft is in your files.");
    expect(u).toContain(`href="/agent/c/${CHAT}"`);
    expect(u).toContain('data-testid="notice-seen"');
    expect(u).toContain(`aria-label="Mark ${unseen.title} as seen"`);
    expect(u).toContain(`aria-label="Done: ${unseen.title}"`);
    expect(u).toContain("Nova");

    const s = rowOf(out, seen.id);
    expect(s).toContain('data-seen="true"');
    expect(s).toMatch(/<h2[^>]*class="[^"]*text-foreground\/70/);
    expect(s).not.toContain("font-semibold");
    expect(s).not.toContain("notice-unseen-dot");
    expect(s).not.toContain("(new)");
    expect(s).not.toContain('data-testid="notice-seen"');
  });

  it("a body with Markdown and HTML renders as literal text", () => {
    const out = render("open", { data: [notice(1, { body: "**bold** <b>x</b>" })] });
    expect(out).toMatch(
      /<span[^>]*class="[^"]*whitespace-pre-wrap[^"]*"[^>]*>\*\*bold\*\* &lt;b&gt;x&lt;\/b&gt;/,
    );
    expect(out).not.toContain("<strong");
    expect(out).not.toContain("<b>");
  });

  it("only agent, reminder and daily summary notices show a body", () => {
    const failed = notice(1, {
      kind: "automation.run_failed",
      source: "automation",
      title: "«Weekly sales report» failed",
      body: "never shown",
      link: { kind: "automation", automationId: id(70) },
    });
    const out = rowOf(render("open", { data: [failed] }), failed.id);
    expect(out).not.toContain("never shown");
    expect(out).toContain(`href="/bots/automations?edit=${id(70)}"`);
    expect(out).toContain("Nova · Automation");
  });

  it("a security notice has the amber shield and no link when it has none", () => {
    const security = notice(1, {
      kind: "system.account_needs_sign_in",
      source: "system",
      agentId: null,
      title: "A Claude account needs to sign in again",
      body: null,
      link: null,
    });
    const out = rowOf(render("open", { data: [security] }), security.id);
    expect(out).toContain('data-source-icon="security"');
    expect(out).toContain("bg-amber-100");
    expect(out).not.toContain("<a ");
    expect(out).toContain("System");
  });

  it("a Snoozed row: Unsnooze and Until {when}; no Mark as seen", () => {
    const snoozed = notice(1, { state: "snoozed", snoozedUntil: at(60 * 21) });
    const out = render("snoozed", { data: [snoozed] });
    const row = rowOf(out, snoozed.id);
    expect(row).toContain('data-testid="notice-unsnooze"');
    expect(row).toContain("Until 11 Dec, 09:00");
    expect(row).toContain("Nova · Snoozed until 11 Dec, 09:00");
    expect(row).toContain('data-testid="notice-done"');
    expect(row).not.toContain('data-testid="notice-seen"');
  });

  it("a Done row: Move back to Open and no Done; the 30-day line under the list", () => {
    const done = notice(1, { state: "done", doneAt: at(-3) });
    const out = render("done", { data: [done] });
    const row = rowOf(out, done.id);
    expect(row).toContain('data-testid="notice-reopen"');
    expect(row).toContain(`aria-label="Move back to Open: ${done.title}"`);
    expect(row).not.toContain('data-testid="notice-done"');
    expect(out).toContain("Done notices are deleted after 30 days.");
  });

  it("times read in the person's zone", () => {
    // 11:42 UTC is 12:42 in Madrid; the row says so with the full date in its title.
    const n = notice(1, { createdAt: "2026-12-10T11:42:00.000Z" });
    const row = rowOf(render("open", { data: [n] }), n.id);
    expect(row).toMatch(/<time[^>]*dateTime="2026-12-10T11:42:00.000Z"/);
    expect(row).toContain(">12:42");
  });
});

describe("NoticesPage: states (UI-SPEC § 6.8)", () => {
  it("loading shows 5 skeleton rows", () => {
    const out = render("open", { pending: true });
    expect(out).toContain('data-testid="notices-loading"');
    expect(out.match(/data-skeleton=""/g)).toHaveLength(5);
  });

  it("empty Open: You're all caught up", () => {
    const out = render("open", { data: [] });
    expect(out).toContain('data-testid="notices-empty"');
    expect(out).toContain("You&#x27;re all caught up");
    expect(out).toContain("Notices from your agents, automations and tasks show up here.");
  });

  it("empty Snoozed and Done say their own sentences", () => {
    expect(render("snoozed", { data: [] })).toContain("Nothing snoozed.");
    const done = render("done", { data: [] });
    expect(done).toContain("Nothing done yet. Done notices stay here for 30 days.");
    expect(done).not.toContain("Done notices are deleted after 30 days.");
  });

  it("error: Couldn't load your notices. + Try again", () => {
    const out = render("open", { error: true });
    expect(out).toContain('data-testid="notices-error"');
    expect(out).toContain("Couldn&#x27;t load your notices.");
    expect(out).toMatch(/<button[^>]*>.*Try again<\/button>/);
  });

  it("Load more while the server has more", () => {
    expect(render("open", { data: [notice(1)], next: "c1" })).toContain('data-testid="notices-more"');
    expect(render("open", { data: [notice(1)] })).not.toContain("notices-more");
  });
});

describe("NewNoticesPill (UI-SPEC § 6.8 Live arrival)", () => {
  it("says how many arrived", () => {
    const one = renderToStaticMarkup(<NewNoticesPill count={1} onClick={() => {}} />);
    expect(one).toContain('data-testid="notices-new-pill"');
    expect(one).toContain("1 new notice<");
    expect(renderToStaticMarkup(<NewNoticesPill count={3} onClick={() => {}} />)).toContain("3 new notices");
    expect(renderToStaticMarkup(<NewNoticesPill count={0} onClick={() => {}} />)).toBe("");
  });
});

describe("noticeErrorText and noticeHref", () => {
  it("the offline sentence for a network error, the fallback otherwise", () => {
    const offline = new ApiRequestError(0, "network_error", "Can't reach the server");
    expect(noticeErrorText(offline, "Couldn't update the notice. Try again.")).toBe(
      "You're offline. Try again when you're back online.",
    );
    expect(
      noticeErrorText(new ApiRequestError(500, "boom", "boom"), "Couldn't update the notice. Try again."),
    ).toBe("Couldn't update the notice. Try again.");
    expect(noticeErrorText(new Error("x"), "fallback")).toBe("fallback");
  });

  it("builds in-app paths from link ids only", () => {
    const msg = { kind: "message" as const, conversationId: CHAT, messageId: id(5) };
    expect(noticeHref({ source: "agent", link: { kind: "conversation", conversationId: CHAT } })).toBe(
      `/agent/c/${CHAT}`,
    );
    expect(noticeHref({ source: "task", link: msg })).toBe(`/chat/dm/${CHAT}?m=${id(5)}`);
    expect(noticeHref({ source: "task", link: msg }, (c) => c === CHAT)).toBe(`/chat/${CHAT}?m=${id(5)}`);
    expect(
      noticeHref({ source: "task", link: { kind: "conversation", conversationId: CHAT } }, () => true),
    ).toBe(`/chat/${CHAT}`);
    expect(
      noticeHref({ source: "reminder", link: { kind: "scheduled", automationId: id(1), agentId: AGENT } }),
    ).toBe(`/agent/${AGENT}/scheduled`);
    expect(noticeHref({ source: "system", link: { kind: "account_pool" } })).toBe("/settings/account-pool");
    expect(noticeHref({ source: "system", link: null })).toBeNull();
  });
});

describe("optimistic notice actions (D-07; UI-SPEC § 6.2)", () => {
  function seeded() {
    const qc = client();
    const a = notice(1);
    const b = notice(2, { state: "seen", seenAt: at(-5) });
    qc.setQueryData(noticeKeys.tab("open"), page([a, b]));
    qc.setQueryData(noticeKeys.tab("done"), page([]));
    qc.setQueryData(noticeKeys.count, { unseen: 1 });
    return { qc, a, b };
  }
  const idsIn = (qc: QueryClient, tab: NoticeTab) =>
    (qc.getQueryData<InfiniteData<NoticeList>>(noticeKeys.tab(tab))?.pages ?? []).flatMap((p) =>
      p.items.map((x) => x.id),
    );
  const run = (qc: QueryClient, vars: Parameters<MutationObserver<Notice, unknown, never>["mutate"]>[0]) =>
    new MutationObserver(qc, noticeMutationOptions(qc)).mutate(vars).catch(() => undefined);

  it("Done moves the row at once, then toasts Moved to Done with Undo", async () => {
    const { qc, a } = seeded();
    let resolve: (n: Notice) => void = () => {};
    vi.mocked(api.patch).mockReturnValueOnce(new Promise<Notice>((r) => (resolve = r)));
    const done = run(qc, { notice: a, update: { state: "done" } } as never);
    await vi.waitFor(() => expect(idsIn(qc, "open")).toEqual([notice(2).id]));
    expect(idsIn(qc, "done")).toEqual([a.id]);
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 0 });
    resolve({ ...a, state: "done", doneAt: at(0) });
    await done;
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      "Moved to Done",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
  });

  it("a failed Done rolls back and says so; offline says the offline sentence", async () => {
    const { qc, a } = seeded();
    vi.mocked(api.patch).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    await run(qc, { notice: a, update: { state: "done" } } as never);
    expect(idsIn(qc, "open")).toEqual([a.id, notice(2).id]);
    expect(idsIn(qc, "done")).toEqual([]);
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 1 });
    expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't move the notice to Done. Try again.");

    vi.mocked(api.patch).mockRejectedValueOnce(
      new ApiRequestError(0, "network_error", "Can't reach the server"),
    );
    await run(qc, { notice: a, update: { state: "seen" } } as never);
    expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
      "You're offline. Try again when you're back online.",
    );
    expect(qc.getQueryData(noticeKeys.count)).toEqual({ unseen: 1 });
  });

  it("each action has its own failure sentence", async () => {
    const { qc, a } = seeded();
    const doneRow = notice(3, { state: "done", doneAt: at(-1) });
    vi.mocked(api.patch).mockRejectedValue(new ApiRequestError(500, "boom", "boom"));
    await run(qc, { notice: a, update: { state: "seen" } } as never);
    expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith("Couldn't update the notice. Try again.");
    await run(qc, { notice: doneRow, update: { state: "open" } } as never);
    expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
      "Couldn't move the notice back to Open. Try again.",
    );
  });

  it("Undo puts the notice back as it was", () => {
    const now = new Date(NOW);
    expect(restoreUpdate(notice(1), now)).toEqual({ state: "open" });
    expect(restoreUpdate(notice(1, { state: "seen", seenAt: at(-1) }), now)).toEqual({ state: "seen" });
    expect(restoreUpdate(notice(1, { state: "snoozed", snoozedUntil: at(30) }), now)).toEqual({
      state: "snoozed",
      snoozedUntil: at(30),
    });
    // A snooze whose time has passed comes back to Open.
    expect(restoreUpdate(notice(1, { state: "snoozed", snoozedUntil: at(-1) }), now)).toEqual({
      state: "open",
    });
  });
});
