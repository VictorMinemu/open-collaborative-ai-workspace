import type { SearchMessageHit } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type * as SheetModule from "@/components/ui/sheet";
import { ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/queries";
import { SEARCH_KIND_ORDER, type SearchKind } from "@/lib/search-model";
import {
  type SearchFilters,
  searchKeys,
  searchKindOptions,
  useSearchHistoryOwner,
} from "@/lib/search-queries";
import { shareScopeKey } from "@/lib/shared-visibility";
import { nextKind } from "./kind-chips";
import { boardChannels, CustomRangeDialog } from "./search-filters";
import { hrefFor, SearchPageView } from "./search-results";

const nav = vi.hoisted(() => ({
  sheet: false,
  params: new URLSearchParams(),
  replace: vi.fn(),
  push: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  useSearchParams: () => nav.params,
  usePathname: () => "/search",
  useParams: () => ({}),
}));

const stamp = "2026-12-13T14:32:00Z";
const message = (n: number): SearchMessageHit => ({
  messageId: `msg-${n}`,
  conversation: {
    id: "ops",
    kind: "channel",
    name: "Ops",
    label: "#Ops",
    visibility: "private",
    archived: false,
  },
  threadRootId: null,
  seq: n,
  author: { id: "jo", kind: "user", displayName: "Jo" },
  createdAt: stamp,
  snippet: `Hi ${n}`,
});

const reader = { organization: { id: "company" }, user: { id: "self" }, sessionId: "session" };
const scope = shareScopeKey(reader.organization.id, reader.user.id, reader.sessionId, 0);
function render(client: QueryClient, params = "q=hi") {
  client.setQueryData(queryKeys.me, reader);
  nav.params = new URLSearchParams(params);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SearchPageView />
    </QueryClientProvider>,
  );
}

it("requires a live reader for history without storing the session in its key", () => {
  const client = new QueryClient();
  function HistoryOwner() {
    return <span>{useSearchHistoryOwner() ?? "unavailable"}</span>;
  }
  function current() {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <HistoryOwner />
      </QueryClientProvider>,
    );
  }
  client.setQueryData(queryKeys.me, { user: reader.user, organization: reader.organization });
  expect(current()).toContain("unavailable");
  client.setQueryData(queryKeys.me, reader);
  const first = current();
  expect(first).toContain("company");
  expect(first).toContain("self");
  expect(first).not.toContain(reader.sessionId);
  client.setQueryData(queryKeys.me, { ...reader, sessionId: "later" });
  expect(current()).toEqual(first);
  client.setQueryData(queryKeys.me, { ...reader, user: { id: "other" } });
  expect(current()).not.toEqual(first);
  client.setQueryData(queryKeys.me, { ...reader, organization: { id: "elsewhere" } });
  expect(current()).not.toEqual(first);
  client.clear();
});

it("starts with Messages, a single tab stop and a server cursor after the first twenty results", () => {
  const client = new QueryClient();
  client.setQueryData(searchKindOptions("messages", { q: "hi" }, scope).queryKey, {
    pages: [
      { kind: "messages", hits: Array.from({ length: 20 }, (_, i) => message(i)), nextCursor: "after-20" },
    ],
    pageParams: [null],
  });
  const html = render(client);
  expect(html).toContain('role="radiogroup"');
  expect(html.match(/role="radio"/g)).toHaveLength(7);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Search messages"');
  expect(html).toContain("20+ messages");
  expect(html.match(/data-testid="search-page-hit"/g)).toHaveLength(20);
  expect(html.match(/search-page-group/g)).toHaveLength(1);
  expect(html).toContain("search-load-more");
});

afterEach(() => {
  vi.unstubAllGlobals();
  nav.sheet = false;
});

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const allFilters = { q: "hi", in: "board", from: "jo", after: "2026-05-01", before: "2026-06-30" };

it.each(SEARCH_KIND_ORDER)(
  "requests just the selected %s endpoint with its filters and a 20-row limit",
  async (kind) => {
    const calls: URL[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      calls.push(new URL(input, "https://example.test"));
      return json({
        [kind === "people" || kind === "channels" ? kind : "hits"]: [],
        nextCursor: null,
        meaning: false,
      });
    });
    const client = new QueryClient();
    await client.fetchInfiniteQuery(searchKindOptions(kind, allFilters, scope));
    expect(calls).toHaveLength(1);
    const url = calls[0];
    expect(url?.pathname).toBe(`/api/v1/search/${kind === "ai_chats" ? "ai-chats" : kind}`);
    expect(url?.searchParams.get("limit")).toBe("20");
    expect(url?.searchParams.get("q")).toBe("hi");
    expect(url?.searchParams.has("cursor")).toBe(false);
    for (const f of ["in", "from"])
      expect(url?.searchParams.has(f)).toBe(["messages", "cards", "files"].includes(kind));
    for (const d of ["after", "before"])
      expect(url?.searchParams.has(d)).toBe(!["people", "channels"].includes(kind));
    expect(client.getQueryData(searchKeys.people("hi"))).toBeUndefined();
    client.clear();
  },
);

it("uses the opaque server cursor unchanged and stops at the last page", async () => {
  const calls: URL[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(new URL(input, "https://example.test"));
    return json({ hits: [], nextCursor: calls.length === 1 ? "opaque/+=value" : null, meaning: true });
  });
  const client = new QueryClient();
  const result = await client.fetchInfiniteQuery({
    ...searchKindOptions("cards", { q: "hi" }, scope),
    pages: 3,
  });
  expect(calls).toHaveLength(2);
  expect(calls[1]?.searchParams.get("cursor")).toBe("opaque/+=value");
  expect(result.pages).toHaveLength(2);
  client.clear();
});

function seeded(
  kind: SearchKind,
  hits: unknown[],
  filters: SearchFilters = { q: "hi" },
  meaning = false,
  more = false,
) {
  const client = new QueryClient();
  const key: readonly unknown[] = searchKindOptions(kind, filters, scope).queryKey;
  client.setQueryData(key, {
    pages: [{ kind, hits, meaning, nextCursor: more ? "next" : null }],
    pageParams: [null],
  });
  return render(client, hrefFor(filters, kind));
}

it("never reuses a file hit after a workspace, viewer, session or visibility change", () => {
  const client = new QueryClient();
  const filters = { q: "hi" };
  const original = ["workspace", "self", "current", 0];
  const key = (scope: (string | number)[]) =>
    searchKindOptions("files", filters, JSON.stringify(scope)).queryKey;
  client.setQueryData(key(original), {
    pages: [
      {
        kind: "files",
        hits: [{ id: "f", source: "saved", name: "report.txt", type: "text/plain", createdAt: stamp }],
        meaning: false,
        nextCursor: null,
      },
    ],
    pageParams: [null],
  });
  expect(client.getQueryData(key(original))).toBeDefined();
  for (const [index, changed] of ["other-workspace", "other-viewer", "next-session", 1].entries()) {
    expect(client.getQueryData(key(original.with(index, changed)))).toBeUndefined();
  }
  expect(client.getQueryData(searchKeys.kind("files", filters))).toBeUndefined();
});

it("keeps the active chip and filters interactive while just the results load", () => {
  const html = render(new QueryClient(), "q=hi&kind=files");
  expect(html).toContain('aria-label="Search files"');
  expect(html).toContain("overflow-x-auto");
  expect(html).toContain("flex-nowrap");
  expect(html.match(/data-slot="skeleton"/g)).toHaveLength(3);
  expect(html).toContain('aria-busy="true"');
  expect(html.indexOf("filter-date")).toBeLessThan(html.indexOf("skeleton"));
  expect(html).not.toContain("search-meaning-note");
  expect(html).not.toContain("search-results-empty");
});

it("moves through the kind radio group with wrapping arrows, Home and End", () => {
  expect(nextKind("messages", "ArrowLeft")).toBe("ai_chats");
  expect(nextKind("ai_chats", "ArrowRight")).toBe("messages");
  expect(nextKind("files", "ArrowRight")).toBe("memory");
  expect(nextKind("files", "Home")).toBe("messages");
  expect(nextKind("files", "End")).toBe("ai_chats");
  expect(nextKind("files", "Tab")).toBeUndefined();
});

it("drops unsupported filters from the shared URL, including when arriving from a stale link", () => {
  expect(hrefFor(allFilters, "channels")).toBe("?q=hi&kind=channels");
  expect(hrefFor(allFilters, "memory")).toBe("?q=hi&kind=memory&after=2026-05-01&before=2026-06-30");
  expect(hrefFor({ ...allFilters, in: undefined, from: undefined }, "messages")).not.toContain("kind=");
  const html = render(new QueryClient(), "q=hi&kind=ai_chats&in=ops&from=jo");
  expect(html).toContain("filter-date");
  expect(html).not.toContain("filter-in");
  expect(html).not.toContain("filter-from");
  expect(render(new QueryClient(), "q=hi&kind=people")).not.toContain("filter-date");
  expect(render(new QueryClient(), "q=hi&kind=unknown")).toContain('aria-label="Search messages"');
});

it("limits Cards' In picker to boards, allowing the original list from pre-layout servers", () => {
  const board = { id: "board", layout: "board" as const };
  const text = { id: "text", layout: "text" as const };
  const old = { id: "legacy" };
  expect(boardChannels([board, text, old])).toEqual([board]);
  expect(boardChannels([old])).toEqual([old]);
});

it("names an empty kind without revealing inaccessible counts and clears only applied filters", () => {
  const html = seeded("memory", [], { q: "hi", after: "2026-05-01" }, true);
  expect(html).toContain("No memory files match “hi”");
  expect(html).toContain("Try other words, or remove a filter.");
  expect(html).toContain("search-clear-filters");
  expect(html).not.toContain("search-meaning-note");
  expect(html).not.toMatch(/permission|unreadable|access denied/i);
  expect(seeded("memory", [])).not.toContain("search-clear-filters");
});

it("keeps ranked hits in server order and exposes the data kind with a singular count and meaning note", () => {
  const hit = {
    id: "c",
    rootId: "r",
    boardId: "ops",
    boardName: "Ops",
    title: "Third",
    createdAt: stamp,
    snippet: "",
  };
  const html = seeded("cards", [hit], { q: "hi" }, true);
  expect(html).toContain('role="status"');
  expect(html).toContain("1 card");
  expect(html).toContain("Includes meaning matches");
  expect(html).toContain('href="/chat/ops?thread=r&amp;m=r"');
  expect(html).not.toContain("search-load-more");
  const sorted = seeded("cards", [hit, { ...hit, id: "a", title: "First" }], { q: "hi" }, false, true);
  expect(sorted.indexOf("Third")).toBeLessThan(sorted.indexOf("First"));
  expect(sorted).toContain("search-load-more");
  expect(
    seeded("memory", [{ scopeId: "my", scopeLabel: "Team", path: "items.md", updatedAt: stamp }]),
  ).toContain("1 memory file");
  expect(
    seeded("files", [
      {
        id: "f",
        source: "attachment",
        conversation: message(3).conversation,
        messageId: "msg-3",
        name: "a.pdf",
        type: "PDF",
        createdAt: stamp,
      },
    ]),
  ).toContain("1 file");
});

it("shows Message for other people, an openable bot, and direct links for channels and AI chats", () => {
  const person = { kind: "user", displayName: "Jo", id: "jo", handle: "jo", subtitle: null, avatarUrl: null };
  const html = seeded("people", [
    person,
    { ...person, id: "self" },
    { ...person, kind: "agent", displayName: "Scout", id: "bot" },
  ]);
  expect(html.match(/data-testid="search-person-message"/g)).toHaveLength(1);
  expect(html).toContain("Scout");
  expect(html).toContain('title="Scout"');
  expect(html).toContain('title="@jo"');
  expect(html).toContain('data-kind="agent"');
  const channel = seeded("channels", [
    { id: "ops", visibility: "private", name: "Ops", memberCount: 1, isMember: true, topic: "Sprint" },
  ]);
  expect(channel).toContain('href="/chat/ops"');
  expect(channel).toContain("1 member");
  expect(channel).toContain('title="Ops"');
  expect(channel).toContain('title="Sprint"');
  expect(channel).toContain("joined");
  const ai = seeded("ai_chats", [
    { id: "ai", title: "The question", lastActivityAt: stamp, lastModelLabel: "Model" },
  ]);
  expect(ai).toContain('href="/chat/ai/ai"');
  expect(ai).toContain("Your AI chat");
  expect(ai).toContain('title="The question"');
});

vi.mock("@/components/work-zone/control-surface", () => ({ useSheetSurface: () => nav.sheet }));
vi.mock("@/components/ui/sheet", async (importOriginal) => {
  const actual = await importOriginal<typeof SheetModule>();
  return { ...actual, SheetContent: ({ side }: { side: string }) => <div data-sheet-side={side} /> };
});
it("uses the bottom sheet for a custom date range on narrow screens", () => {
  nav.sheet = true;
  const html = renderToStaticMarkup(<CustomRangeDialog open onClose={() => {}} onApply={() => {}} />);
  expect(html).toContain('data-sheet-side="bottom"');
});

it("reports a rate limit without clearing the URL or search field", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  await client
    .fetchQuery({
      queryKey: searchKindOptions("memory", { q: "hi" }, scope).queryKey,
      queryFn: () => Promise.reject(new ApiRequestError(429, "limited", "internal")),
    })
    .catch(() => {});
  const html = render(client, "q=hi&kind=memory");
  expect(html).toContain("Search failed");
  expect(html).toContain("Too many searches in a short time.");
  expect(html).toContain("Try again");
  expect(html).toContain('value="hi"');
  expect(html).not.toContain("internal");
  expect(html).not.toContain("search-meaning-note");
  client.clear();
});

it("does not make a blank result or a count for a file without a destination", async () => {
  vi.stubGlobal("fetch", async () =>
    json({
      hits: [
        {
          id: "00000000-0000-4000-8000-0000000000f1",
          source: "saved",
          name: "private.pdf",
          type: "PDF",
          createdAt: stamp,
        },
      ],
      meaning: true,
      nextCursor: null,
    }),
  );
  const client = new QueryClient();
  await client.fetchInfiniteQuery(searchKindOptions("files", { q: "hi" }, scope));
  const html = render(client, "q=hi&kind=files");
  expect(html).toContain("No files match");
  expect(html).not.toContain("search-count");
  expect(html).not.toContain("private.pdf");
  client.clear();
});

it("formats large member counts and keeps their digits aligned on the results page", () => {
  const html = seeded("channels", [
    { id: "ops", visibility: "private", name: "Ops", memberCount: 1204, isMember: true },
  ]);
  expect(html).toContain("1,204 members");
  expect(html).toMatch(/tabular-nums[^>]*>1,204 members/);
});
