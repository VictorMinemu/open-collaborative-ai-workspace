import type { AgentChatListResponse, AgentChatSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as toastLayout from "@/hooks/use-toast-clearance";
import { agentKeys } from "@/lib/agent-queries";
import type * as ApiModule from "@/lib/api";
import { inboxKeys } from "@/lib/inbox-queries";
import { noticeKeys } from "@/lib/notice-queries";
import { queryKeys } from "@/lib/queries";
import { sidebarKeys } from "@/lib/sidebar-state";
import { AgentChatList, ArchivedChats, agentChatSections } from "./agent-chat-list";
import { AGENT_ROW_LINK_CLASS, AgentChatRow, agentRowClass } from "./agent-chat-row";
import { agentSearch } from "./agent-chat-search";
import { FixedEntries, ViewerShortcuts } from "./fixed-entries";
import { rowAccessibleName, rowTime } from "./model";

// The page the list sits beside (the fixed rows are active on their own page), set per case.
const nav = vi.hoisted(() => ({ pathname: "/agent" }));
// Each row carries its options menu (plan 28), which navigates when the open chat is archived.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * The chat list as the product (07.23 D-05, D-11; UI-SPEC § 4.1-4.3, § 4.6): New chat, the fixed entries (07.24 D-01:
 * Pending), Pinned, then Today / Previous 7 days / Older over the unpinned chats, then Load more. Rendered to static
 * markup from a seeded query cache, as the web project's component tests do.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e6${n.toString(16).padStart(2, "0")}`;
const agent = {
  id: AGENT,
  name: "Nova",
  avatarUrl: null,
  unreadChats: 0,
  dmId: null,
  color: "emerald" as const,
  status: "ready" as const,
};

/** Local noon on 9 December 2026: "today" and "older" never cross a midnight whatever the runner's zone. */
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
const local = (y: number, m: number, d: number, h = 9) => new Date(y, m - 1, d, h, 0).toISOString();

function chat(n: number, over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: id(n),
    agentId: AGENT,
    title: `Chat ${n}`,
    titleSource: "user",
    emoji: "chat",
    pinnedAt: null,
    archived: false,
    lastActivityAt: local(2026, 12, 9),
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

/**
 * The list over seeded pages (`null`: the chats still load; `"error"`: they failed), the viewer's inbox total (the
 * Pending count) and unseen notices (the Notices count); `null`: not loaded yet.
 */
function render(
  pages: AgentChatListResponse[] | null | "error",
  activeChatId: string | null = null,
  approvals: number | null = 0,
  notices: number | null = 0,
  byConversation: Record<string, number> = {},
): string {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  if (pages === "error") {
    qc.getQueryCache()
      .build(qc, { queryKey: agentKeys.list(AGENT, false) })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
  } else if (pages) {
    qc.setQueryData(agentKeys.list(AGENT, false), {
      pages,
      pageParams: pages.map((_, i) => (i ? `c${i}` : null)),
    });
  }
  if (approvals !== null) qc.setQueryData(inboxKeys.all, { items: [], total: approvals, byConversation });
  if (notices !== null) qc.setQueryData(noticeKeys.count, { unseen: notices });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentChatList agent={agent} activeChatId={activeChatId} />
    </QueryClientProvider>,
  );
}

/** The `data-group` values in document order. */
const groupsOf = (html: string) => [...html.matchAll(/data-group="([a-z]+)"/g)].map((m) => m[1]);
/** The `data-chat-id` values of the rows in document order. */
const rowIdsOf = (html: string) => [...html.matchAll(/data-chat-id="([^"]+)"/g)].map((m) => m[1]);
/** One row's markup by chat id. */
const rowOf = (html: string, chatId: string) => {
  const start = html.indexOf(`data-chat-id="${chatId}"`);
  const end = html.indexOf('data-testid="agent-chat-row"', start + 1);
  return html.slice(start, end === -1 ? undefined : end);
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
afterEach(() => {
  nav.pathname = "/agent";
  agentSearch.reset();
});

/** The Pending row: its wrapping surface and its link. */
const approvalsRowOf = (html: string) => {
  const link = html.indexOf('data-testid="agent-entry-approvals"');
  return html.slice(html.lastIndexOf("<div", link), html.indexOf("</a>", link));
};
const approvalsLinkOf = (html: string) =>
  html.match(/<a [^>]*data-testid="agent-entry-approvals"[^>]*>/)?.[0] ?? "";

describe("AgentChatList: groups (UI-SPEC § 4.1, § 4.2)", () => {
  const pinned = chat(1, {
    title: "Q1 launch plan",
    pinnedAt: "2026-12-01T10:00:00.000Z",
    lastActivityAt: local(2026, 10, 1),
  });
  const today1 = chat(2, { title: "Morning summary", lastActivityAt: local(2026, 12, 9, 8) });
  const today2 = chat(3, { title: "Supplier contract", lastActivityAt: local(2026, 12, 9, 7) });
  const older = chat(4, { title: "First chat", lastActivityAt: local(2026, 11, 12), isFirstChat: true });
  const html = () =>
    render([{ pinned: [pinned], chats: [today1, today2, older], nextCursor: null }], today2.id);

  it("shows Pinned, Today and Older in that order and leaves out the empty Previous 7 days", () => {
    const out = html();
    expect(groupsOf(out)).toEqual(["pinned", "today", "older"]);
    expect(out).toContain(">Pinned<");
    expect(out).toContain(">Today<");
    expect(out).toContain(">Older<");
    expect(out).not.toContain("Previous 7 days");
    expect(rowIdsOf(out)).toEqual([pinned.id, today1.id, today2.id, older.id]);
  });

  it("puts every group's rows in one nav named for the agent, each group labelled by its heading", () => {
    const out = html();
    // The Shortcuts nav (the fixed entries, 07.24 D-01) sits apart, above the groups.
    expect(out.match(/<nav aria-label="Chats with /g)).toHaveLength(1);
    expect(out).toContain('aria-label="Chats with Nova"');
    const labelled = [...out.matchAll(/<section aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(labelled).toHaveLength(3);
    for (const l of labelled) expect(out).toContain(`id="${l}"`);
  });

  it("marks only the open chat's link aria-current=page", () => {
    const out = html();
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(rowOf(out, today2.id)).toContain('aria-current="page"');
  });

  it("puts New chat first, before the groups", () => {
    const out = html();
    expect(out.indexOf('data-testid="agent-new-chat"')).toBeGreaterThan(-1);
    expect(out.indexOf('data-testid="agent-new-chat"')).toBeLessThan(out.indexOf('data-group="pinned"'));
  });

  it("keeps New chat clear of toasts even while the chat history loads", () => {
    const clearance = vi.spyOn(toastLayout, "useToastClearance");
    try {
      expect(render(null)).toContain('data-testid="agent-new-chat"');
      expect(clearance).toHaveBeenCalledExactlyOnceWith(expect.anything(), "top");
    } finally {
      clearance.mockRestore();
    }
  });

  it("shows no Load more on the last page", () => {
    expect(html()).not.toContain("agent-chats-more");
  });
});

describe("AgentChatList: the Pending row (07.24 D-01, UI-SPEC § 1)", () => {
  const pinned = chat(1, { title: "Q1 launch plan", pinnedAt: "2026-12-01T10:00:00.000Z" });
  const today = chat(2, { title: "Morning summary" });
  const page = [{ pinned: [pinned], chats: [today], nextCursor: null }];

  it("the Pending row is first, above Pinned", () => {
    const out = render(page, null, 2);
    const entries = [...out.matchAll(/data-testid="(agent-entry-[a-z-]+)"/g)].map((m) => m[1]);
    expect(entries[0]).toBe("agent-entry-approvals");
    expect(out.indexOf('data-testid="agent-entry-approvals"')).toBeGreaterThan(
      out.indexOf('data-testid="agent-new-chat"'),
    );
    expect(out.indexOf('data-testid="agent-entry-approvals"')).toBeLessThan(out.indexOf("data-group="));
    expect(approvalsLinkOf(out)).toContain('href="/agent/approvals"');
    // The shortcuts sit in their own nav, then the divider, then the groups.
    expect(out.indexOf('aria-label="Shortcuts"')).toBeLessThan(out.indexOf('aria-label="Chats with Nova"'));
  });

  it("the Pending row is active on /agent/approvals", () => {
    nav.pathname = "/agent/approvals";
    const out = render(page, null, 2);
    expect(approvalsLinkOf(out)).toContain('aria-current="page"');
    expect(approvalsRowOf(out)).toContain(`class="${agentRowClass(true)}"`);
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);

    nav.pathname = "/agent";
    const home = render(page, null, 2);
    expect(approvalsLinkOf(home)).not.toContain("aria-current");
    expect(approvalsRowOf(home)).toContain(`class="${agentRowClass(false)}"`);
    expect(home).not.toContain('aria-current="page"');
  });

  it("filters to pending conversations only on the inbox route without losing the way back", () => {
    nav.pathname = "/agent/approvals";
    const pending = render(page, null, 3, 0, { [today.id]: 2 });
    expect(rowIdsOf(pending)).toEqual([today.id]);
    expect(groupsOf(pending)).toEqual(["today"]);
    expect(pending).toContain("All chats");
    const outside = render(page, null, 1, 0, { [id(9)]: 1 });
    expect(rowIdsOf(outside)).toEqual([]);
    expect(outside).toContain("All chats");
    expect(outside).not.toContain("Your chats will appear here.");
    nav.pathname = "/agent";
    expect(rowIdsOf(render(page, null, 3, 0, { [today.id]: 2 }))).toEqual([pinned.id, today.id]);
  });

  it("does not announce an empty list before the inbox loads", () => {
    nav.pathname = "/agent/approvals";
    const result = render(page, null, null);
    expect(result).not.toContain("No pending chats");
    expect(result).not.toContain("Morning summary");
    expect(result).toContain("All chats");
  });

  it("uses the local time below Yesterday, but the weekday in ungrouped pins", () => {
    const yesterday = chat(3, { lastActivityAt: local(2026, 12, 8, 14) });
    const pin = { ...pinned, lastActivityAt: yesterday.lastActivityAt };
    const result = render([{ pinned: [pin], chats: [yesterday], nextCursor: null }]);
    expect(rowOf(result, yesterday.id)).toContain(">2:00 PM</time>");
    expect(rowOf(result, pin.id)).toContain(">Tue</time>");
  });

  it("names the count and hides it at 0", () => {
    expect(approvalsLinkOf(render(page, null, 3))).toContain('aria-label="Pending, 3 waiting for you"');
    expect(approvalsLinkOf(render(page, null, 1))).toContain('aria-label="Pending, 1 waiting for you"');

    const none = render(page, null, 0);
    expect(approvalsLinkOf(none)).toContain('aria-label="Pending"');
    expect(approvalsRowOf(none)).not.toContain('data-testid="unread-badge"');

    const many = approvalsRowOf(render(page, null, 100));
    expect(many).toContain('data-count="99+"');
    expect(many).toMatch(
      /<span aria-hidden="true" class="ml-auto flex shrink-0"><span data-testid="unread-badge"/,
    );
    // Not loaded yet: the label alone, never a guessed count.
    expect(approvalsLinkOf(render(page, null, null))).toContain('aria-label="Pending"');
  });

  it("keeps the row while the chats load or fail", () => {
    const loading = render(null);
    expect(loading).toContain('data-testid="agent-entry-approvals"');
    // Above the list's row skeletons.
    expect(loading.indexOf('data-testid="agent-entry-approvals"')).toBeLessThan(
      loading.indexOf('class="grid gap-px pt-2"'),
    );

    const failed = render("error");
    expect(failed).toContain("Couldn&#x27;t load your chats.");
    expect(failed.indexOf('data-testid="agent-entry-approvals"')).toBeGreaterThan(-1);
    expect(failed.indexOf('data-testid="agent-entry-approvals"')).toBeLessThan(
      failed.indexOf("Couldn&#x27;t load your chats."),
    );

    const empty = render([{ pinned: [], chats: [], nextCursor: null }]);
    expect(empty.indexOf('data-testid="agent-entry-approvals"')).toBeLessThan(
      empty.indexOf('data-testid="agent-chats-empty"'),
    );
  });

  it("keeps Notices out of both lists even with unseen notices or an old deep link", () => {
    for (const path of ["/agent", "/agent/notices"]) {
      nav.pathname = path;
      const client = new QueryClient();
      client.setQueryData(inboxKeys.all, { items: [], total: 2, byConversation: {} });
      client.setQueryData(noticeKeys.count, { unseen: 5 });
      const shortcuts = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <ViewerShortcuts />
        </QueryClientProvider>,
      );
      for (const html of [render(page, null, 2, 5), shortcuts]) {
        expect(html).not.toContain("agent-entry-notices");
        expect(html).not.toContain("/agent/notices");
        expect(html).toContain('aria-label="Pending, 2 waiting for you"');
      }
    }
  });

  it("keeps decisions and files visible while secondary tools open on their own routes", () => {
    const out = render(page);
    expect(out.indexOf("agent-entry-files")).toBeLessThan(out.indexOf("agent-more-tools"));
    expect(out.indexOf("agent-more-tools")).toBeLessThan(out.indexOf("agent-entry-scheduled"));
    expect(out.indexOf("agent-entry-scheduled")).toBeLessThan(out.indexOf("agent-entry-meetings"));
    expect(out).toContain(">Tools<");
    expect(out).toMatch(/agent-more-tools"[^>]*aria-expanded="false"/);
    nav.pathname = "/agent/usage";
    expect(render(page)).toMatch(/agent-more-tools"[^>]*aria-expanded="true"/);
  });

  it("lists the shortcuts in order and activates Files on any Files route", () => {
    const out = render(page, null, 2, 5);
    const entries = [...out.matchAll(/data-testid="(agent-entry-[a-z-]+)"/g)].map((m) => m[1]);
    expect(entries).toEqual([
      "agent-entry-approvals",
      "agent-entry-files",
      "agent-entry-scheduled",
      "agent-entry-meetings",
      "agent-entry-usage",
      "agent-entry-follow-ups",
      "agent-entry-missions",
      "agent-entry-public-replies",
    ]);
    const link = (html: string, which: string) =>
      html.match(new RegExp(`<a [^>]*data-testid="agent-entry-${which}"[^>]*>`))?.[0] ?? "";
    expect(link(out, "public-replies")).toContain('href="/agent/public-replies"');
    expect(link(out, "scheduled")).toContain(`href="/agent/${AGENT}/scheduled"`);
    expect(link(out, "scheduled")).toContain('aria-label="Jobs"');
    expect(link(out, "scheduled")).not.toContain("aria-current");
    expect(link(out, "files")).toContain(`href="/agent/${AGENT}/files"`);
    expect(link(out, "files")).toContain('aria-label="Docs"');
    expect(link(out, "files")).not.toContain("aria-current");
    // No count on either: nothing waits for the person (N2).
    for (const [which, label] of [
      ["scheduled", "Jobs"],
      ["files", "Docs"],
    ] as const) {
      const start = out.indexOf(`data-testid="agent-entry-${which}"`);
      const row = out.slice(start, out.indexOf("</a>", start));
      expect(row).toContain(`>${label}<`);
      expect(row).not.toContain('data-testid="unread-badge"');
    }

    nav.pathname = `/agent/${AGENT}/scheduled`;
    const scheduled = render(page, null, 2, 5);
    expect(scheduled).toMatch(/agent-more-tools"[^>]*aria-expanded="true"/);
    expect(link(scheduled, "scheduled")).toContain('aria-current="page"');
    expect(scheduled.match(/aria-current="page"/g)).toHaveLength(1);

    // Active on the Files home and on every deeper Files route, and only there.
    for (const path of [`/agent/${AGENT}/files`, `/agent/${AGENT}/files/sandbox/reports/q3.md`]) {
      nav.pathname = path;
      const active = render(page, null, 2, 5);
      expect(link(active, "files")).toContain('aria-current="page"');
      expect(active.match(/aria-current="page"/g)).toHaveLength(1);
    }
    nav.pathname = `/agent/${AGENT}/filesystem`;
    expect(link(render(page, null, 2, 5), "files")).not.toContain("aria-current");
  });

  it("hides the shortcuts while search is open (the results replace the list)", () => {
    agentSearch.open(AGENT);
    expect(render(page, null, 2)).not.toContain("agent-entry-approvals");
  });
});

describe("AgentChatList: paging (UI-SPEC § 4.6)", () => {
  it("offers an outline Load more while the API has another page", () => {
    const out = render([{ pinned: [], chats: [chat(1)], nextCursor: "c1" }]);
    expect(out).toContain('data-testid="agent-chats-more"');
    expect(out).toContain("Load more");
  });

  it("appends a later page's rows after the first page's, each chat once", () => {
    const a = chat(1, { lastActivityAt: local(2026, 12, 9, 10) });
    const b = chat(2, { lastActivityAt: local(2026, 12, 9, 9) });
    const c = chat(3, { lastActivityAt: local(2026, 12, 9, 8) });
    const out = render([
      { pinned: [], chats: [a, b], nextCursor: "c1" },
      // A chat moved between the two fetches: it comes again on the next page.
      { pinned: [], chats: [b, c], nextCursor: null },
    ]);
    expect(rowIdsOf(out)).toEqual([a.id, b.id, c.id]);
    expect(out).not.toContain("agent-chats-more");
  });
});

describe("AgentChatList: empty (UI-SPEC § 4.6)", () => {
  it("says how to start when there is no chat", () => {
    const out = render([{ pinned: [], chats: [], nextCursor: null }]);
    expect(out).toContain('data-testid="agent-chats-empty"');
    expect(out).toContain("Your chats will appear here.");
    expect(out).not.toContain('aria-label="Chats with');
  });
});

describe("folds and personal groups (ADR-0159)", () => {
  const GROUP = "5d0c9b1e-2a3f-4b6c-8d7e-00000000aa01";
  const EMPTY = "5d0c9b1e-2a3f-4b6c-8d7e-00000000aa02";
  const ORG = "5d0c9b1e-2a3f-4b6c-8d7e-00000000aa03";
  const ME = "5d0c9b1e-2a3f-4b6c-8d7e-00000000aa04";
  const LOST = "5d0c9b1e-2a3f-4b6c-8d7e-00000000aa05";
  const today = chat(41);
  const older = chat(42, { lastActivityAt: local(2026, 9, 1) });
  const pinned = chat(43, { lastActivityAt: local(2026, 8, 1), pinnedAt: local(2026, 12, 1) });

  function draw(sections: Record<string, boolean>, over: { unread?: boolean; path?: string | null } = {}) {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, { organization: { id: ORG }, user: { id: ME } });
    qc.setQueryData(agentKeys.list(AGENT, false), {
      pages: [
        { pinned: [pinned], chats: [today, { ...older, unread: over.unread ?? false }], nextCursor: null },
      ],
      pageParams: [null],
    });
    qc.setQueryData(sidebarKeys.state(`${ORG}:${ME}`), {
      sections,
      groups: [
        {
          id: GROUP,
          area: "agent",
          agentId: AGENT,
          name: "Company trip",
          conversationIds: [older.id, pinned.id, LOST],
        },
        { id: EMPTY, area: "agent", agentId: AGENT, name: "Later", conversationIds: [] },
        { id: ORG, area: "chats", agentId: null, name: "Team things", conversationIds: [] },
      ],
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AgentChatList agent={agent} activeChatId={null} />
      </QueryClientProvider>,
    );
  }

  it("draws the agent's groups after Pinned, pinned chats first, and takes their chats out of the dates", () => {
    const html = draw({});
    expect(rowIdsOf(html)).toEqual([pinned.id, older.id, today.id]);
    expect(groupsOf(html)).toEqual(["today"]);
    expect(html).toContain("Company trip");
    expect(html).toContain("No chats yet");
    // Another list's group, and a chat the person can no longer read, leave no trace.
    expect(html).not.toContain("Team things");
    expect(html).not.toContain(LOST);
  });

  it("a closed group hides its chats and counts them, but keeps the unread one", () => {
    expect(rowIdsOf(draw({ [`group:${GROUP}`]: false }))).toEqual([today.id]);
    const html = draw({ [`group:${GROUP}`]: false }, { unread: true });
    expect(rowIdsOf(html)).toEqual([older.id, today.id]);
    expect(html).toContain('<span class="sr-only">, 1 hidden</span>');
  });

  it("a date folds the same way", () => {
    const html = draw({ "agent:today": false });
    expect(rowIdsOf(html)).toEqual([pinned.id, older.id]);
    expect(html).toMatch(/data-group="today" data-collapsed="true"/);
  });
});

describe("archiving from the list (ADR-0156)", () => {
  const one: AgentChatListResponse[] = [{ pinned: [], chats: [chat(1)], nextCursor: null }];
  const button = (html: string) =>
    html.match(/<button[^>]*data-testid="agent-row-archive-button"[^>]*>/)?.[0] ?? "";

  it("each row archives in one tap, always visible and 44 px where nothing hovers; the first chat has no button", () => {
    const out = render(one);
    expect(button(out)).toContain('aria-label="Archive Chat 1"');
    expect(button(out)).toContain("max-lg:size-11");
    expect(button(out)).toContain("pointer-coarse:opacity-100");
    const first = render([{ pinned: [], chats: [chat(2, { isFirstChat: true })], nextCursor: null }]);
    expect(first).toContain("agent-chat-row-menu-button");
    expect(button(first)).toBe("");
  });

  it("the list ends with the way to the archived chats, also when it is empty; not while searching or in Pending", () => {
    const out = render(one);
    expect(out.indexOf('data-testid="agent-archived-toggle"')).toBeGreaterThan(out.indexOf(id(1)));
    expect(out).toContain('aria-expanded="false"');
    expect(render([{ pinned: [], chats: [], nextCursor: null }])).toContain("agent-archived-toggle");
    nav.pathname = "/agent/approvals";
    expect(render(one)).not.toContain("agent-archived-toggle");
    nav.pathname = "/agent";
    agentSearch.open(AGENT);
    expect(render(one)).not.toContain("agent-archived-toggle");
  });

  it("opened, it lists every archived chat with its Restore button, or says there is none", () => {
    const archive = (chats: AgentChatSummary[]) => {
      const qc = new QueryClient();
      qc.setQueryData(agentKeys.list(AGENT, true), {
        pages: [{ pinned: [], chats, nextCursor: null }],
        pageParams: [null],
      });
      return renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <ArchivedChats agent={agent} activeChatId={null} now={NOW} defaultOpen />
        </QueryClientProvider>,
      );
    };
    const out = archive([chat(3, { archived: true }), chat(4, { archived: true })]);
    expect(rowIdsOf(out).sort()).toEqual([id(3), id(4)]);
    expect(out).toContain('aria-label="Restore Chat 3"');
    expect(archive([])).toContain("No archived chats.");
  });
});

describe("agentChatSections (D-05)", () => {
  it("leaves archived rows out (an optimistic archive hides the row at once)", () => {
    const keep = chat(1);
    const gone = chat(2, { archived: true });
    const ids = agentChatSections([], [keep, gone], NOW).flatMap((s) => s.chats.map((c) => c.id));
    expect(ids).toEqual([keep.id]);
  });

  it("moves a row by its own pinnedAt, so an optimistic pin or unpin lands before the refetch", () => {
    const unpinnedNow = chat(1, { pinnedAt: null, lastActivityAt: local(2026, 12, 9, 7) });
    const pinnedNow = chat(2, {
      pinnedAt: "2026-12-09T09:00:00.000Z",
      lastActivityAt: local(2026, 12, 9, 10),
    });
    const other = chat(3, { lastActivityAt: local(2026, 12, 9, 8) });
    const sections = agentChatSections([unpinnedNow], [pinnedNow, other], NOW);
    expect(sections.map((s) => [s.key, s.chats.map((c) => c.id)])).toEqual([
      ["pinned", [pinnedNow.id]],
      ["today", [other.id, unpinnedNow.id]],
    ]);
  });

  it("orders Pinned newest pin first and the groups newest activity first", () => {
    const p1 = chat(1, { pinnedAt: "2026-12-01T10:00:00.000Z" });
    const p2 = chat(2, { pinnedAt: "2026-12-05T10:00:00.000Z" });
    const week = chat(3, { lastActivityAt: local(2026, 12, 7) });
    const today = chat(4, { lastActivityAt: local(2026, 12, 9, 6) });
    const sections = agentChatSections([p1, p2], [week, today], NOW);
    expect(sections.map((s) => [s.key, s.label, s.chats.map((c) => c.id)])).toEqual([
      ["pinned", "Pinned", [p2.id, p1.id]],
      ["today", "Today", [today.id]],
      ["week", "Previous 7 days", [week.id]],
    ]);
  });
});

it("retains the day of pending chats and never duplicates a pin", () => {
  const pinned = chat(1, { pinnedAt: local(2026, 12, 3) });
  const pending = chat(2, { lastActivityAt: local(2026, 11, 27) });
  const yesterday = chat(3, { lastActivityAt: local(2026, 12, 8) });
  const older = chat(4, { lastActivityAt: local(2026, 12, 5) });
  const archived = chat(5, { archived: true });
  const groups = agentChatSections([pinned], [older, archived, pending, yesterday], NOW);
  expect(groups.map((g) => [g.key, g.chats.map((c) => c.id)])).toEqual([
    ["pinned", [pinned.id]],
    ["yesterday", [yesterday.id]],
    ["week", [older.id]],
    ["older", [pending.id]],
  ]);
});

describe("AgentChatRow (UI-SPEC § 4.3)", () => {
  const renderRow = (row: AgentChatSummary, el?: Partial<{ active: boolean }>) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AgentChatRow row={row} agent={agent} active={el?.active ?? false} now={NOW} />
      </QueryClientProvider>,
    );

  it("carries its state as data attributes and links to the chat", () => {
    const row = chat(1, { unread: true, pinnedAt: "2026-12-01T10:00:00.000Z" });
    const out = renderRow(row);
    expect(out).toContain('data-testid="agent-chat-row"');
    expect(out).toContain(`data-chat-id="${row.id}"`);
    expect(out).toContain('data-unread="true"');
    expect(out).toContain('data-pinned="true"');
    expect(out).toContain('data-running="false"');
    expect(out).toContain(`href="/agent/${AGENT}/c/${row.id}"`);
  });

  it("names the link from rowAccessibleName", () => {
    const row = chat(1, { title: "Q1 plan", unread: true, pinnedAt: "2026-12-01T10:00:00.000Z" });
    const name = rowAccessibleName(row, rowTime(row.lastActivityAt, NOW).full);
    expect(name).toMatch(/^Q1 plan, unread, pinned, /);
    expect(renderRow(row)).toContain(`aria-label="${name}"`);
  });

  it("shows an unread row's title at 600 with one agent-colour dot", () => {
    const out = renderRow(chat(1, { unread: true }));
    expect(out).toContain("font-semibold text-foreground");
    expect(out.match(/data-dot="/g)).toHaveLength(1);
    expect(out).toContain('data-dot="unread"');
    expect(out).toContain("var(--agent-emerald");
    expect(out).not.toContain("animate-pulse");
  });

  it("shows a read row's title at 400 and no dot", () => {
    const out = renderRow(chat(1));
    expect(out).toContain("text-foreground/90");
    expect(out).not.toContain("font-semibold");
    expect(out).not.toContain("data-dot=");
  });

  it("pulses one dot while a turn runs, replacing the unread dot, still under motion-reduce", () => {
    const out = renderRow(chat(1, { unread: true, running: true }));
    expect(out.match(/data-dot="/g)).toHaveLength(1);
    expect(out).toContain('data-dot="working"');
    expect(out).toContain("animate-pulse");
    expect(out).toContain("motion-reduce:animate-none");
  });

  it("shows the chat icon untinted and the time with the full date as its title", () => {
    const row = chat(1, { emoji: "target", lastActivityAt: local(2026, 11, 12) });
    const out = renderRow(row);
    expect(out).toContain('data-chat-icon="target"');
    expect(out).not.toContain("-soft");
    expect(out).toContain(`dateTime="${row.lastActivityAt}"`);
    expect(out).toContain(">12 Nov</time>");
    expect(out).toContain(`title="${rowTime(row.lastActivityAt, NOW).full}"`);
  });

  it("allows two lines for chat titles and at least 56 px on phones", () => {
    for (const c of ["min-h-12", "max-md:min-h-14", "px-2.5"]) {
      expect(AGENT_ROW_LINK_CLASS.split(" ")).toContain(c);
    }
  });

  it("renders its options button after the link (plan 28)", () => {
    const out = renderRow(chat(1));
    expect(out.indexOf("</a>")).toBeGreaterThan(-1);
    expect(out.indexOf("</a>")).toBeLessThan(out.indexOf('data-testid="agent-chat-row-menu-button"'));
  });

  it("marks the open row aria-current=page with the active surface", () => {
    const out = renderRow(chat(1), { active: true });
    expect(out).toContain('aria-current="page"');
    expect(out).toContain("bg-primary/[0.075]");
  });

  it("renders a title as text, never as markup", () => {
    const out = renderRow(chat(1, { title: "<img src=x onerror=alert(1)>" }));
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("FixedEntries (D-11, UI-SPEC § 4.2; 07.24 UI-SPEC § 1)", () => {
  it("keeps viewer-wide entries available without a personal agent and marks the meeting deep link", () => {
    nav.pathname = "/agent/meetings/00000000-0000-4000-8000-000000000002";
    const out = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ViewerShortcuts />
      </QueryClientProvider>,
    );
    const meeting = out.match(/<a [^>]*data-testid="agent-entry-meetings"[^>]*>/u)?.[0];
    expect(meeting).toContain('href="/agent/meetings"');
    expect(meeting).toContain('aria-current="page"');
    expect(out).toContain("agent-entry-usage");
    expect(out).not.toContain("agent-entry-files");
    expect(out).not.toContain("agent-entry-scheduled");
  });
  it("opens Tools before restoring focus to a nested link on a phone", () => {
    const item = {
      id: "meetings",
      label: "Meetings",
      icon: Bell,
      href: "/agent/meetings",
      active: false,
      testId: "agent-entry-meetings",
    };
    for (const target of ["agent-entry-meetings", "agent-entry-files"]) {
      const html = renderToStaticMarkup(<FixedEntries entries={[item]} returnTarget={target} />);
      const expanded = target === item.testId;
      expect(html).toContain(`aria-expanded="${expanded}"`);
      expect(html.includes('hidden=""')).toBe(!expanded);
    }
  });
  it("renders nothing for an empty list", () => {
    expect(renderToStaticMarkup(<FixedEntries entries={[]} />)).toBe("");
  });

  it("renders a compact Shortcuts nav with a labelled count and a divider", () => {
    const out = renderToStaticMarkup(
      <FixedEntries
        entries={[
          {
            id: "approvals",
            label: "Pending",
            icon: Bell,
            href: "/agent/approvals",
            count: 3,
            countWords: "waiting for you",
            active: false,
            testId: "agent-entry-approvals",
          },
        ]}
      />,
    );
    expect(out).toContain('<nav aria-label="Shortcuts" data-testid="agent-fixed-entries"');
    expect(out).toContain('data-testid="agent-entry-approvals"');
    expect(out).toContain('href="/agent/approvals"');
    expect(out).toContain("max-lg:min-h-11");
    expect(out).toContain("Pending");
    expect(out).toContain('aria-label="Pending, 3 waiting for you"');
    expect(out).not.toContain("agent-more-tools");
    expect(out).toContain("mx-2.5 my-2 border-b");
  });
});
