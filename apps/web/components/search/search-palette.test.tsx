import { Dialog } from "@base-ui/react/dialog";
import type { AgentChatSummary, SearchMessageHit, SearchOverview } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { rowTime } from "@/components/agent/model";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { searchOverviewOptions } from "@/lib/search-queries";
import { shareScopeKey } from "@/lib/shared-visibility";
import { PaletteBody, paletteItemPath } from "./search-palette";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/chat",
  useParams: () => ({}),
}));

/**
 * The ⌘K palette's Agent chats section (07.23 D-05, UI-SPEC § 9.3): after AI chats, only with a query, up to 5 options
 * "emoji · title · {Agent} · {time}" (+ " · Archived"), each opening `/agent/c/<id>`; an older API without
 * `agentChats` renders as before. Rendered to static markup from a seeded overview, as the web project's component
 * tests do.
 */

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e6${n.toString(16).padStart(2, "0")}`;
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
const T = new Date(2026, 11, 9, 8, 0).toISOString();

function chat(n: number, over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: id(n),
    agentId: AGENT,
    title: `Acme ${n}`,
    titleSource: "user",
    emoji: "calendar",
    pinnedAt: null,
    archived: false,
    lastActivityAt: T,
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

const aiChat = {
  id: id(50),
  title: "Acme AI",
  titleSource: "user" as const,
  lastModel: null,
  lastModelLabel: null,
  archived: false,
  generating: false,
  createdAt: T,
  lastActivityAt: T,
};

const reader = { organization: { id: id(101) }, user: { id: id(102) }, sessionId: id(103) };
const scope = shareScopeKey(reader.organization.id, reader.user.id, reader.sessionId, 0);
function render(overview: SearchOverview, q = "acme"): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(searchOverviewOptions(q, scope).queryKey, overview);
  return renderWith(qc, q);
}

function renderWith(qc: QueryClient, q: string) {
  qc.setQueryData(queryKeys.me, reader);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      {/* The body's Cancel button is a dialog part: it needs the palette's dialog around it. */}
      <Dialog.Root open>
        <PaletteBody initialQuery={q} onClose={() => undefined} />
      </Dialog.Root>
    </QueryClientProvider>,
  );
}

const base: SearchOverview = { messages: [], people: [], channels: [], aiChats: [aiChat] };
const optionsIn = (html: string, testId: string) => {
  const start = html.indexOf(`data-testid="${testId}"`);
  if (start === -1) return [];
  const end = html.indexOf('role="group"', start + 1);
  return [...html.slice(start, end === -1 ? undefined : end).matchAll(/role="option"/g)];
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("⌘K: Agent chats (UI-SPEC § 9.3)", () => {
  it("adds the Agent chats section after AI chats, each row an option with emoji, title and caption", () => {
    const out = render({
      ...base,
      agentChats: [{ chat: chat(1), agentName: "Nova" }],
    });
    const section = out.indexOf('data-testid="search-section-agent-chats"');
    expect(section).toBeGreaterThan(-1);
    expect(out).toContain('aria-label="Agent chats"');
    expect(out).toContain(">Agent chats<");
    expect(out.indexOf('aria-label="AI chats"')).toBeLessThan(section);
    const row = out.slice(section);
    expect(row).toContain('role="option"');
    expect(row).toContain('data-kind="agent_chat"');
    expect(row).toContain('data-chat-icon="calendar"');
    expect(row).toContain("Acme 1");
    expect(row).toContain(`Nova · ${rowTime(T, NOW).short}<`);
    expect(row).not.toContain("Archived");
  });

  it("captions an archived chat with · Archived", () => {
    const out = render({ ...base, agentChats: [{ chat: chat(1, { archived: true }), agentName: "Nova" }] });
    expect(out).toContain(`Nova · ${rowTime(T, NOW).short} · Archived<`);
  });

  it("shows at most 5 agent chats", () => {
    const agentChats = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ chat: chat(n), agentName: "Nova" }));
    expect(optionsIn(render({ ...base, agentChats }), "search-section-agent-chats")).toHaveLength(5);
  });

  it("renders as before against an older API without agentChats", () => {
    const out = render(base);
    expect(out).not.toContain("search-section-agent-chats");
    expect(out).toContain('aria-label="AI chats"');
  });

  it("has no Agent chats section without a query", () => {
    const out = render({ ...base, agentChats: [{ chat: chat(1), agentName: "Nova" }] }, "");
    expect(out).not.toContain("search-section-agent-chats");
  });

  it("opens an agent chat at /agent/c/<id>", () => {
    expect(paletteItemPath({ key: "g", type: "agentChat", chat: chat(1), agentName: "Nova" })).toBe(
      `/agent/c/${id(1)}`,
    );
  });

  it("opens a message from an agent chat at /agent/c/<id>?m=<message>, not nowhere", () => {
    const hit: SearchMessageHit = {
      messageId: id(60),
      conversation: {
        id: id(1),
        kind: "agent_chat",
        name: null,
        label: "Acme 1",
        visibility: "private",
        archived: false,
      },
      threadRootId: null,
      seq: 3,
      author: { kind: "agent", id: AGENT, displayName: "Nova" },
      createdAt: T,
      snippet: "Acme",
    };
    expect(paletteItemPath({ key: "m", type: "message", hit })).toBe(`/agent/c/${id(1)}?m=${id(60)}`);
    expect(
      paletteItemPath({
        key: "m",
        type: "message",
        hit: { ...hit, conversation: { ...hit.conversation, kind: "ai_chat" } },
      }),
    ).toBe(`/chat/ai/${id(1)}`);
    expect(
      paletteItemPath({
        key: "m",
        type: "message",
        hit: { ...hit, conversation: { ...hit.conversation, kind: "channel" } },
      }),
    ).toBe(`/chat/${id(1)}?m=${id(60)}`);
  });
});

describe("⌘K on a phone (07.23-33, AGS-08)", () => {
  it("Clear search and Cancel reach 44 px below 768 through an after: box, the field row unchanged", () => {
    const out = render(base);
    const clear = /<button\b[^>]*data-testid="search-clear"[^>]*>/.exec(out)?.[0] ?? "";
    const cancel = /<button\b[^>]*aria-label="Close search"[^>]*>/.exec(out)?.[0] ?? "";
    for (const el of [clear, cancel]) {
      expect(el).not.toBe("");
      expect(el).toMatch(/\brelative\b/);
      expect(el).toContain("max-md:after:absolute");
      expect(el).toContain("max-md:after:-inset-y-1.5");
    }
    expect(clear).toContain("max-md:after:-inset-x-1.5");
    expect(clear).toContain("size-8");
    expect(cancel).toContain("h-8");
  });
});

const message = (n: number): SearchMessageHit => ({
  messageId: id(n),
  conversation: {
    id: id(20),
    kind: "channel",
    name: "Acme",
    label: "#Acme",
    visibility: "private",
    archived: false,
  },
  threadRootId: null,
  seq: n,
  author: { kind: "user", id: id(30), displayName: "Jo" },
  createdAt: T,
  snippet: `message ${n}`,
});
const card = (n: number) => ({
  id: id(n),
  rootId: id(n),
  boardId: id(10),
  boardName: "Ops",
  title: `Card ${n}`,
  snippet: "",
  createdAt: T,
});
const file = {
  id: id(8),
  source: "attachment" as const,
  name: "cost.pdf",
  type: "PDF",
  conversation: message(3).conversation,
  messageId: id(3),
  createdAt: T,
};
const memory = { scopeId: id(14), scopeLabel: "My team", path: "ops/meeting.md", updatedAt: T };
describe("⌘K: unified results", () => {
  it("renders one ordered list, deduplicates ranked hits and skips empty sections", () => {
    const html = render({
      ...base,
      bestMatches: [
        { kind: "card", hit: card(1) },
        { kind: "message", hit: message(2) },
      ],
      cards: [card(1), card(4)],
      files: [file],
      memory: [memory],
      messages: [message(2), message(3)],
      people: [
        { kind: "user", id: id(31), displayName: "Sam", handle: "sam", subtitle: null, avatarUrl: null },
      ],
      channels: [
        {
          id: id(32),
          name: "Acme",
          topic: null,
          visibility: "private",
          isMember: true,
          archived: false,
          memberCount: 2,
        },
      ],
      agentChats: [{ chat: chat(5), agentName: "Nova" }],
    });
    expect([...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "Best matches",
      "Messages",
      "Cards",
      "Files",
      "Memory",
      "People",
      "Channels",
      "AI chats",
      "Agent chats",
    ]);
    expect(optionsIn(html, "search-section-best")).toHaveLength(2);
    expect(optionsIn(html, "search-section-cards")).toHaveLength(1);
    expect(html.match(/data-kind="message"/g)).toHaveLength(2);
    expect(html).toContain("Card · #Ops");
    expect(html).toContain("Message ·");
    expect(html).toMatch(/role="region" aria-label="Search preview" tabindex="0"/i);
    expect(html).toMatch(/role="option" aria-selected="true"[^>]*data-kind="card"/);
    expect(render({ ...base, cards: [card(1)] })).not.toContain("search-section-files");
  });
});

describe("⌘K: ranking and loading", () => {
  it("keeps a words-only message search in Messages and caps rows at five plus See all", () => {
    const html = render({
      ...base,
      aiChats: [],
      messages: [1, 2, 3, 4, 5, 6].map(message),
      bestMatches: [{ kind: "message", hit: message(1) }],
    });
    expect(html).not.toContain("search-section-best");
    expect(html).not.toContain("search-meaning-note");
    expect(html.match(/data-kind="message"/g)).toHaveLength(5);
    expect(html).toContain('data-testid="search-see-all"');
    expect(html).toContain('aria-label="Search messages, files, people and more"');
  });
  it("supports a single meaning hit, explains the note and omits the now-empty section", () => {
    const html = render({
      ...base,
      meaning: true,
      files: [file],
      bestMatches: [{ kind: "file", hit: file }],
    });
    expect(html).toContain('data-testid="search-section-best"');
    expect(html).not.toContain("search-section-files");
    expect(html).toContain("File · #Acme · PDF");
    expect(html).toContain("Includes meaning matches");
    expect(html).toContain("Some results match what you meant, not only the words you typed.");
    expect(html.indexOf("search-meaning-note")).toBeLessThan(html.indexOf("search-see-all"));
  });
  it("hides headings and the meaning note on a miss, and keeps recent/empty hint on a blank input", () => {
    const empty = render({ ...base, aiChats: [], meaning: true });
    expect(empty).toContain("No results for “acme”");
    expect(empty).not.toContain('role="group"');
    expect(empty).not.toContain("search-meaning-note");
    expect(render(base, "")).toContain("Messages, files, memory, people and channels you can open.");
  });
  it("skips files without an openable target without leaving a blank keyboard option", () => {
    const html = render({ ...base, files: [{ ...file, messageId: undefined }] });
    expect(html).not.toContain("search-section-files");
    expect(html).toMatch(/aria-selected="true"[^>]*data-kind="ai_chat"/);
  });
  it("lets reduced-motion users opt out of the results fade", () => {
    expect(render(base)).toMatch(/transition-opacity[^"]*motion-reduce:transition-none/);
  });
  it("uses a collision-free option ID for paths in any language", () => {
    const html = render({
      ...base,
      memory: [
        { ...memory, path: "甲.md" },
        { ...memory, path: "乙.md" },
      ],
    });
    const ids = [...html.matchAll(/id="([^"]+)" role="option"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(3);
  });
  it.each([
    [429, "Too many searches in a short time."],
    [500, "Search failed. Try again."],
    [0, "Can&#x27;t reach the server."],
  ] as const)(
    "retains the input, offers Retry and keeps the server error private for %i",
    async (status, line) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
      const key = searchOverviewOptions("acme", scope).queryKey;
      await client
        .fetchQuery({
          queryKey: key,
          queryFn: () => Promise.reject(new ApiRequestError(status, "oops", "private error")),
        })
        .catch(() => {});
      const html = renderWith(client, "acme");
      expect(html).toContain('value="acme"');
      expect(html).toContain(line);
      expect(html).toContain("Retry");
      expect(html).not.toContain("private error");
      expect(html).not.toContain("search-meaning-note");
      client.clear();
    },
  );
  it("retains the previous data between two overview keys for the same reader", () => {
    const client = new QueryClient();
    client.setQueryData(searchOverviewOptions("acme", scope).queryKey, base);
    const observer = new QueryObserver(client, searchOverviewOptions("acme", scope));
    observer.setOptions(searchOverviewOptions("acme team", scope));
    const current = observer.getCurrentResult();
    expect(current.isPlaceholderData).toBe(true);
    expect(current.data).toEqual(base);
    observer.destroy();
    client.clear();
  });
});
