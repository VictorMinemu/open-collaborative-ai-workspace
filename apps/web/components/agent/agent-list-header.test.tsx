import type { AgentChatSummary, PersonalAgent, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { AgentListHeader, hasUnreadChats, markAllRead, markAllReadHint } from "./agent-list-header";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/agent",
  useParams: () => ({}),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/**
 * The list half of the Agent band (07.23 D-05, D-08, UI-SPEC § 4.1 row 1): the switcher, then Mark all as read, which
 * clears every unread dot of the agent at once, is `aria-disabled` with nothing unread and rolls back on failure.
 */

const NOVA = "01a11635-d6e7-7c87-9f17-0000000000a2";
const ATLAS = "01a11635-d6e7-7c87-9f17-0000000000a1";
const T = "2026-12-09T09:00:00.000Z";

const nova: PersonalAgent = {
  id: NOVA,
  name: "Nova",
  avatarUrl: null,
  color: "rose",
  status: "ready",
  dmId: null,
  unreadChats: 2,
};
const atlas: PersonalAgent = { ...nova, id: ATLAS, name: "Atlas", color: "sky", unreadChats: 1 };

function chat(id: string, unread: boolean): AgentChatSummary {
  return {
    id,
    agentId: NOVA,
    title: "Chat",
    titleSource: "user",
    emoji: "chat",
    pinnedAt: null,
    archived: false,
    lastActivityAt: T,
    unread,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
  };
}

const C1 = "01a11635-d6e7-7c87-9f17-0000000000c1";
const C2 = "01a11635-d6e7-7c87-9f17-0000000000c2";

function seeded(
  rows: AgentChatSummary[],
  unreadChats: number,
  nextCursor: string | null = null,
): QueryClient {
  const qc = new QueryClient();
  const personal: PersonalAgentsResponse = {
    bots: [atlas, { ...nova, unreadChats }],
    max: 3,
    canCreate: true,
  };
  qc.setQueryData(agentKeys.personal, personal);
  qc.setQueryData(agentKeys.list(NOVA, false), {
    pages: [{ pinned: [], chats: rows, nextCursor }],
    pageParams: [null],
  });
  return qc;
}

function tagOf(html: string, testId: string): string | undefined {
  return html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0];
}

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
});

describe("hasUnreadChats", () => {
  it("reads the loaded rows when the list is complete", () => {
    expect(hasUnreadChats({ unreadChats: 0, rows: [chat(C1, true)], complete: true })).toBe(true);
    // The server count lags an optimistic clear; a complete list is the truth.
    expect(hasUnreadChats({ unreadChats: 2, rows: [chat(C1, false)], complete: true })).toBe(false);
  });

  it("falls back to the server count while rows are missing", () => {
    expect(hasUnreadChats({ unreadChats: 1, rows: [chat(C1, false)], complete: false })).toBe(true);
    expect(hasUnreadChats({ unreadChats: 0, rows: [], complete: false })).toBe(false);
  });

  it("explains a disabled button", () => {
    expect(markAllReadHint(false)).toBe("Nothing unread");
    expect(markAllReadHint(true)).toBe("Mark all chats as read");
  });
});

describe("markAllRead", () => {
  it("clears the agent's unread count at once and posts once", () => {
    const qc = seeded([chat(C1, true)], 2);
    const mutate = vi.fn();
    markAllRead(qc, NOVA, mutate);
    expect(mutate).toHaveBeenCalledTimes(1);
    const after = qc.getQueryData<PersonalAgentsResponse>(agentKeys.personal);
    expect(after?.bots.find((b) => b.id === NOVA)?.unreadChats).toBe(0);
    // Other agents keep their count.
    expect(after?.bots.find((b) => b.id === ATLAS)?.unreadChats).toBe(1);
  });

  it("a failure restores the count and says so", () => {
    const qc = seeded([chat(C1, true)], 2);
    markAllRead(qc, NOVA, (_vars, opts) => opts.onError());
    expect(
      qc.getQueryData<PersonalAgentsResponse>(agentKeys.personal)?.bots.find((b) => b.id === NOVA)
        ?.unreadChats,
    ).toBe(2);
    expect(toast.error).toHaveBeenCalledWith("Couldn't mark your chats as read");
  });
});

describe("AgentListHeader", () => {
  it("renders the switcher, then Mark all as read, enabled with something unread", () => {
    const qc = seeded([chat(C1, true), chat(C2, false)], 1);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AgentListHeader agent={nova} />
      </QueryClientProvider>,
    );
    const switcher = html.indexOf('data-testid="agent-switcher"');
    const mark = html.indexOf('data-testid="agent-mark-all-read"');
    expect(switcher).toBeGreaterThan(-1);
    expect(mark).toBeGreaterThan(switcher);
    const button = tagOf(html, "agent-mark-all-read");
    expect(button).toContain('aria-label="Mark all chats as read"');
    expect(button).not.toContain("aria-disabled");
    expect(button).toContain("max-lg:size-11");
  });

  it("is aria-disabled when nothing is unread", () => {
    const qc = seeded([chat(C1, false)], 0);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AgentListHeader agent={{ ...nova, unreadChats: 0 }} />
      </QueryClientProvider>,
    );
    expect(tagOf(html, "agent-mark-all-read")).toContain('aria-disabled="true"');
  });

  it("shows skeletons and no controls while the agent loads", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AgentListHeader agent={null} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="agent-list-header"');
    expect(html).not.toContain("agent-switcher");
    expect(html).not.toContain("agent-mark-all-read");
  });
});
