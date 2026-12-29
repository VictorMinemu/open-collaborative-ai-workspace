import type { AgentChatSearchResponse, AgentChatSummary, PersonalAgent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { AgentChatList } from "./agent-chat-list";
import { AgentChatRow } from "./agent-chat-row";
import {
  AGENT_SEARCH_DEBOUNCE_MS,
  AgentSearchResultsView,
  agentSearch,
  agentSearchFor,
  highlightRuns,
  isSearchShortcut,
  normalizeSearchQuery,
  searchCountText,
  searchEscape,
} from "./agent-chat-search";
import { AgentListHeader } from "./agent-list-header";
import { rowAccessibleName } from "./model";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/agent",
  useParams: () => ({}),
}));

/**
 * Search in the chat list (07.23 D-05, U-4; UI-SPEC § 4.5): the toggle or `/` opens the input and the Include archived
 * switch below the header; a non-empty query replaces the groups with Chats and Messages; an empty query with
 * Include archived on adds the Archived group. Rendered to static markup from a seeded query cache and the search
 * store, as the web project's component tests do (no DOM): key handling is tested through its pure deciders.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e6${n.toString(16).padStart(2, "0")}`;
const mid = (n: number) => `5c2e2b3c-4d5e-4f60-8a71-92b3c4d5e6${n.toString(16).padStart(2, "0")}`;
const agent: PersonalAgent = {
  id: AGENT,
  name: "Nova",
  avatarUrl: null,
  color: "emerald",
  status: "ready",
  dmId: null,
  unreadChats: 0,
};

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

interface Seed {
  active?: AgentChatSummary[];
  archived?: AgentChatSummary[];
  search?: { q: string; archived: boolean; data: AgentChatSearchResponse };
}

function client(seed: Seed): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentKeys.list(AGENT, false), {
    pages: [{ pinned: [], chats: seed.active ?? [], nextCursor: null }],
    pageParams: [null],
  });
  if (seed.archived) {
    qc.setQueryData(agentKeys.list(AGENT, true), {
      pages: [{ pinned: [], chats: seed.archived, nextCursor: null }],
      pageParams: [null],
    });
  }
  if (seed.search) {
    qc.setQueryData(agentKeys.search(AGENT, seed.search.q, seed.search.archived), seed.search.data);
  }
  return qc;
}

function render(el: ReactElement, seed: Seed = {}): string {
  return renderToStaticMarkup(<QueryClientProvider client={client(seed)}>{el}</QueryClientProvider>);
}

const list = (seed: Seed) => render(<AgentChatList agent={agent} activeChatId={null} />, seed);

/** Opens search for Nova with a settled (debounced) query. */
function searching(q: string, archived = false): void {
  agentSearch.open(AGENT);
  agentSearch.setArchived(archived);
  agentSearch.setQuery(q);
  agentSearch.commit();
}

const groupsOf = (html: string) => [...html.matchAll(/data-group="([a-z]+)"/g)].map((m) => m[1]);
const kindsOf = (html: string) => [...html.matchAll(/data-kind="([a-z]+)"/g)].map((m) => m[1]);
const statusOf = (html: string) => html.match(/<[a-z]+[^>]*role="status"[^>]*>([^<]*)</)?.[1];
const tagOf = (html: string, testId: string) =>
  html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0];

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  agentSearch.reset();
});

describe("opening search (UI-SPEC § 4.5, § Interaction)", () => {
  it("keeps Search and New chat together at the end of the header even with unread chats", () => {
    const out = render(<AgentListHeader agent={agent} />, { active: [chat(1, { unread: true })] });
    const toggle = tagOf(out, "agent-search-toggle");
    expect(toggle).toContain('aria-label="Search chats"');
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain("max-lg:size-11");
    expect(out.indexOf("agent-mark-all-read")).toBeLessThan(out.indexOf("agent-search-toggle"));
    expect(out.indexOf("agent-search-toggle")).toBeLessThan(out.indexOf("agent-new-chat"));
  });

  it("marks the toggle expanded while search is open for this agent only", () => {
    agentSearch.open(AGENT);
    expect(tagOf(render(<AgentListHeader agent={agent} />), "agent-search-toggle")).toContain(
      'aria-expanded="true"',
    );
    const other = { ...agent, id: id(99) };
    expect(tagOf(render(<AgentListHeader agent={other} />), "agent-search-toggle")).toContain(
      'aria-expanded="false"',
    );
  });

  it("keeps New chat above the input and the Include archived switch", () => {
    agentSearch.open(AGENT);
    const out = list({ active: [chat(1)] });
    expect(out.match(/data-testid="agent-new-chat"/g)).toHaveLength(1);
    expect(out.indexOf("agent-new-chat")).toBeLessThan(out.indexOf("agent-search-input"));
    const input = tagOf(out, "agent-search-input");
    expect(input).toContain('aria-label="Search chats"');
    expect(input).toContain('maxLength="200"');
    expect(input).toContain("max-lg:text-base");
    expect(input).toContain("max-lg:h-11");
    expect(tagOf(out, "agent-search-archived")).toContain('aria-label="Include archived"');
    expect(out).toContain("Include archived");
    // With an empty query the groups stay.
    expect(groupsOf(out)).toEqual(["today"]);
  });

  it("links to a new chat with this agent during a settled search", () => {
    searching("acme");
    const link = tagOf(list({ active: [chat(1)] }), "agent-new-chat");
    expect(link).toContain('aria-label="New chat"');
    expect(link).toContain(`href="/agent/${AGENT}/new"`);
  });

  it("keeps search available without offering new chats for a disabled agent", () => {
    agentSearch.open(AGENT);
    const out = render(<AgentListHeader agent={{ ...agent, status: "disabled" }} />);
    expect(out).toContain("agent-search-toggle");
    expect(out).not.toContain("agent-new-chat");
  });

  it("keeps New chat while search is closed", () => {
    expect(list({ active: [chat(1)] })).toContain('data-testid="agent-new-chat"');
    expect(list({ active: [chat(1)] })).not.toContain("agent-search-input");
  });

  it("opens with `/` only from the list, never from a field or with a modifier", () => {
    const div = { tagName: "DIV", isContentEditable: false } as unknown as EventTarget;
    const a = { tagName: "A", isContentEditable: false } as unknown as EventTarget;
    const input = { tagName: "INPUT", isContentEditable: false } as unknown as EventTarget;
    const textarea = { tagName: "TEXTAREA", isContentEditable: false } as unknown as EventTarget;
    const editor = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    const key = (target: EventTarget, over: Partial<KeyboardEvent> = {}) => ({
      key: "/",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target,
      ...over,
    });
    expect(isSearchShortcut(key(div))).toBe(true);
    expect(isSearchShortcut(key(a))).toBe(true);
    expect(isSearchShortcut(key(textarea))).toBe(false);
    expect(isSearchShortcut(key(input))).toBe(false);
    expect(isSearchShortcut(key(editor))).toBe(false);
    expect(isSearchShortcut(key(div, { metaKey: true }))).toBe(false);
    expect(isSearchShortcut(key(div, { ctrlKey: true }))).toBe(false);
    expect(isSearchShortcut(key(div, { key: "k" }))).toBe(false);
  });
});

describe("the query (UI-SPEC § 4.5)", () => {
  it("is debounced 250 ms, trimmed and at most 200 characters", () => {
    expect(AGENT_SEARCH_DEBOUNCE_MS).toBe(250);
    expect(normalizeSearchQuery("  acme  ")).toBe("acme");
    expect(normalizeSearchQuery("   ")).toBe("");
    expect(normalizeSearchQuery("x".repeat(250))).toHaveLength(200);
  });

  it("settles only on commit, so the groups stay while the person types", () => {
    agentSearch.open(AGENT);
    agentSearch.setQuery("acme");
    expect(agentSearch.get()).toMatchObject({ open: true, q: "acme", debounced: "" });
    agentSearch.commit();
    expect(agentSearch.get().debounced).toBe("acme");
  });

  it("belongs to one agent: another agent's list sees search closed", () => {
    searching("acme");
    expect(agentSearchFor(agentSearch.get(), AGENT)).toMatchObject({ open: true, debounced: "acme" });
    expect(agentSearchFor(agentSearch.get(), id(99))).toMatchObject({ open: false, q: "", debounced: "" });
  });
});

describe("results (UI-SPEC § 4.5)", () => {
  const titled = chat(1, { title: "Acme pitch" });
  const other = chat(2, { title: "Supplier call", emoji: "calendar" });
  const hit = {
    chatId: other.id,
    messageId: mid(1),
    snippet: "Call Acme tomorrow",
    ranges: [[5, 9]] as [number, number][],
    createdAt: local(2026, 12, 9, 8),
  };
  const seed = (archived = false): Seed => ({
    active: [titled, other],
    search: { q: "acme", archived, data: { chats: [titled], messages: [hit] } },
  });

  it("replaces the groups with Chats then Messages, each a labelled section", () => {
    searching("acme");
    const out = list(seed());
    expect(groupsOf(out)).toEqual([]);
    expect(kindsOf(out)).toEqual(["chat", "message"]);
    const labelled = [...out.matchAll(/<section aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(labelled).toHaveLength(2);
    for (const l of labelled) expect(out).toContain(`id="${l}"`);
    expect(out.indexOf(">Chats<")).toBeLessThan(out.indexOf(">Messages<"));
  });

  it("renders a title match as the chat's own row", () => {
    searching("acme");
    const out = list(seed());
    expect(out).toContain(`data-chat-id="${titled.id}"`);
    expect(out).toContain(`href="/agent/${AGENT}/c/${titled.id}"`);
  });

  it("renders a message match as emoji, chat title and the snippet with the match at 600, opening at the message", () => {
    searching("acme");
    const out = list(seed());
    const start = out.indexOf('data-kind="message"');
    const row = out.slice(start, out.indexOf("</a>", start));
    expect(row).toContain(`href="/agent/${AGENT}/c/${other.id}?m=${hit.messageId}"`);
    expect(row).toContain('data-chat-icon="calendar"');
    expect(row).toContain("Supplier call");
    expect(row).toContain('<span class="font-semibold text-foreground">Acme</span>');
    expect(row).toContain("Call ");
    expect(row).toContain(" tomorrow");
    expect(row).toContain("min-h-14");
    expect(row).not.toContain("<mark");
  });

  it("announces the count politely", () => {
    searching("acme");
    const out = list(seed());
    expect(out).toMatch(/role="status"[^>]*aria-live="polite"|aria-live="polite"[^>]*role="status"/);
    expect(statusOf(out)).toBe("2 results");
    expect(searchCountText(0)).toBe("No results");
    expect(searchCountText(1)).toBe("1 result");
    expect(searchCountText(7)).toBe("7 results");
  });

  it("shows the Archived pill on archived matches with Include archived on", () => {
    const gone = chat(3, { title: "Acme archive", archived: true });
    searching("acme", true);
    const out = list({
      active: [titled, other],
      search: {
        q: "acme",
        archived: true,
        data: { chats: [titled, gone], messages: [{ ...hit, chatId: gone.id }] },
      },
    });
    // Once on the archived chat row and once on the message from it; never on the live chat.
    expect(out.match(/>Archived</g)).toHaveLength(2);
    expect(rowAccessibleName(gone, "x")).toBe("Acme archive, archived, x");
  });

  it("never renders snippet or title text as markup", () => {
    searching("acme");
    const hostile = chat(4, { title: "<img src=x onerror=alert(1)>" });
    const out = list({
      active: [hostile],
      search: {
        q: "acme",
        archived: false,
        data: {
          chats: [],
          messages: [{ ...hit, chatId: hostile.id, snippet: "<b>Acme</b>", ranges: [[3, 7]] }],
        },
      },
    });
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<b>");
    expect(out).toContain("&lt;b&gt;");
  });
});

describe("highlightRuns (T-07.23-29-01)", () => {
  it("splits a snippet into plain and matched runs", () => {
    expect(highlightRuns("Call Acme tomorrow", [[5, 9]])).toEqual([
      { text: "Call ", match: false },
      { text: "Acme", match: true },
      { text: " tomorrow", match: false },
    ]);
  });

  it("sorts, merges and clamps ranges and drops empty ones", () => {
    expect(
      highlightRuns("abcdef", [
        [4, 9],
        [0, 2],
        [1, 3],
        [3, 3],
      ]),
    ).toEqual([
      { text: "abc", match: true },
      { text: "d", match: false },
      { text: "ef", match: true },
    ]);
    expect(highlightRuns("abc", [])).toEqual([{ text: "abc", match: false }]);
  });
});

describe("browsing the archive (U-4)", () => {
  it("adds a final Archived group with every archived chat when the query is empty and Include archived is on", () => {
    // Archived chats are part of a search from the start (ADR-0156).
    agentSearch.open(AGENT);
    const out = list({
      active: [chat(1)],
      archived: [chat(2, { archived: true }), chat(3, { archived: true, lastActivityAt: local(2025, 1, 2) })],
    });
    expect(groupsOf(out)).toEqual(["today", "archived"]);
    expect(out).toContain(">Archived<");
    const archivedAt = out.indexOf('data-group="archived"');
    expect(out.indexOf(`data-chat-id="${id(2)}"`)).toBeGreaterThan(archivedAt);
    expect(out.indexOf(`data-chat-id="${id(3)}"`)).toBeGreaterThan(out.indexOf(`data-chat-id="${id(2)}"`));
  });

  it("shows no Archived group with Include archived off", () => {
    agentSearch.open(AGENT);
    agentSearch.setArchived(false);
    const out = list({ active: [chat(1)], archived: [chat(2, { archived: true })] });
    expect(groupsOf(out)).toEqual(["today"]);
  });
});

describe("empty, loading and error (UI-SPEC § 4.5)", () => {
  const view = (over: Partial<Parameters<typeof AgentSearchResultsView>[0]>) =>
    render(
      <AgentSearchResultsView
        agent={agent}
        activeChatId={null}
        now={NOW}
        q="zzz"
        archived={false}
        state="results"
        data={{ chats: [], messages: [] }}
        chatsById={new Map()}
        onIncludeArchived={() => undefined}
        onRetry={() => undefined}
        {...over}
      />,
    );

  it("says nothing matched, and that archived chats were left out, with a way to include them", () => {
    const out = view({});
    expect(tagOf(out, "agent-search-empty")).toBeDefined();
    expect(out).toContain("No chats match “zzz”.");
    expect(out).toContain("Archived chats aren&#x27;t included.");
    const include = tagOf(out, "agent-search-include-archived");
    expect(include).toContain("text-primary-text");
    expect(include).toContain("max-lg:min-h-11");
  });

  it("drops the archived note once archived chats are included", () => {
    const out = view({ archived: true });
    expect(out).toContain("No chats match “zzz”.");
    expect(out).not.toContain("Archived chats aren");
    expect(out).not.toContain("agent-search-include-archived");
  });

  it("shows three skeleton rows while loading", () => {
    const out = view({ state: "loading", data: undefined });
    expect(out.match(/data-slot="skeleton"/g)).toHaveLength(3);
    expect(out).not.toContain("No chats match");
  });

  it("says the search failed with Try again", () => {
    const out = view({ state: "error", data: undefined });
    expect(out).toContain("Couldn&#x27;t search your chats.");
    expect(out).toContain("Try again");
  });
});

describe("Escape and × (UI-SPEC § 4.5 Close)", () => {
  it("clears a non-empty query first, then closes", () => {
    expect(searchEscape("acme")).toBe("clear");
    expect(searchEscape("")).toBe("close");
  });

  it("× clears the query at once and keeps search open; closing leaves New chat available", () => {
    searching("acme");
    agentSearch.clear();
    expect(agentSearch.get()).toMatchObject({ open: true, q: "", debounced: "" });
    agentSearch.close();
    expect(agentSearch.get().open).toBe(false);
    expect(list({ active: [chat(1)] })).toContain('data-testid="agent-new-chat"');
  });

  it("opening again starts from an empty query", () => {
    searching("acme", true);
    agentSearch.close();
    agentSearch.open(AGENT);
    expect(agentSearch.get()).toMatchObject({ open: true, q: "", debounced: "", archived: true });
  });
});

describe("AgentChatRow archived pill", () => {
  it("shows the Archived pill only on an archived row", () => {
    const wrap = (el: ReactElement) =>
      renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{el}</QueryClientProvider>);
    const live = wrap(<AgentChatRow row={chat(1)} agent={agent} active={false} now={NOW} />);
    expect(live).not.toContain(">Archived<");
    const gone = wrap(
      <AgentChatRow row={chat(1, { archived: true })} agent={agent} active={false} now={NOW} />,
    );
    expect(gone).toContain(">Archived<");
    expect(gone).toContain("rounded-[4px] bg-muted px-1.5");
  });
});
