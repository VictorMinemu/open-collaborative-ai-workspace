import {
  SearchAiChatsResult,
  SearchCardsResult,
  SearchFilesResult,
  SearchMemoryResult,
  SearchOverview,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { SEARCH_CANARIES, type SearchWorld, startSearchWorld } from "../../testing-search";
import { fails, ok } from "../../testing-skills";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
const query = (as: TestClient, kind: string, q: string, extra: Record<string, string> = {}) =>
  as.request("GET", `/api/v1/search${kind ? `/${kind}` : ""}?${new URLSearchParams({ q, ...extra })}`);
it("the overview supplies bounded sections and only shows Best matches for multiple kinds", async () => {
  const overview = SearchOverview.parse(await ok(query(s.ana, "", "quarterly")));
  expect(overview.meaning).toBe(false);
  expect(overview.cards?.map((c) => c.id)).toEqual([s.ids.boardCard]);
  expect(overview.files?.map((c) => c.id).sort()).toEqual([s.ids.anaSaved, s.ids.file].sort());
  expect(overview.memory?.map((m) => m.path)).toEqual(["projections.md"]);
  const two = SearchOverview.parse(await ok(query(s.ana, "", "forecast")));
  expect(two.bestMatches?.map((h) => h.kind).sort()).toEqual(["memory", "message"]);
  const words = SearchOverview.parse(await ok(query(s.ana, "", "delivery")));
  expect(words.bestMatches).toBeUndefined();
  expect(words.messages.map((h) => h.conversation.id)).toEqual([s.conv.agent, s.conv.dm]);
});
it("cards, files and memory carry only readable links. Dates, authors and board IDs apply before the page", async () => {
  const cards = SearchCardsResult.parse(await ok(query(s.ana, "cards", "quarterly", { in: s.conv.board })));
  expect(cards.hits[0]).toMatchObject({
    id: s.ids.boardCard,
    rootId: s.ids.boardCard,
    boardId: s.conv.board,
    boardName: "pipeline",
    column: "Inbox",
    title: "Account review",
  });
  expect(cards.meaning).toBe(false);
  expect(cards.nextCursor).toBeNull();
  const filters: Record<string, string>[] = [
    { in: s.conv.ventas },
    { before: "1995-12-31" },
    { after: "2050-01-01" },
    { from: s.miaId },
  ];
  for (const filter of filters) {
    expect((await ok(query(s.ana, "cards", "quarterly", filter))).hits).toEqual([]);
  }
  const files = SearchFilesResult.parse(await ok(query(s.ana, "files", "quarterly")));
  expect(files.hits.find((h) => h.id === s.ids.file)).toMatchObject({
    name: "report.pdf",
    source: "attachment",
    conversation: { id: s.conv.ventas, label: "#ventas" },
    messageId: s.ids.salesMessage,
    ref: { root: "attachment", attachmentId: s.ids.file },
  });
  expect(files.hits.find((h) => h.id === s.ids.anaSaved)).toMatchObject({
    name: "notes.md",
    source: "saved",
    agentId: s.nova,
    ref: { root: "saved", savedFileId: s.ids.anaSaved },
  });
  expect((await ok(query(s.ana, "files", "quarterly", { in: s.conv.ventas }))).hits).toHaveLength(1);
  const memory = SearchMemoryResult.parse(await ok(query(s.ana, "memory", "forecast")));
  expect(memory.hits[0]).toMatchObject({ scopeId: s.ids.anaScope, path: "projections.md" });
  expect(memory.hits[0]?.scopeLabel.length).toBeGreaterThan(0);
  await fails(query(s.ana, "memory", "forecast", { after: "2024-01-01", before: "2023-01-01" }), 400);
});
it("AI chat titles use the live granted set, even for the administrator", async () => {
  for (const user of [s.ana, s.mia]) {
    const r = SearchAiChatsResult.parse(await ok(query(user, "ai-chats", "Sales analysis")));
    expect(r.hits.map((h) => h.id)).toEqual([s.conv.ai]);
    expect(r.meaning).toBe(false);
  }
  for (const user of [s.sam, s.leo])
    expect((await ok(query(user, "ai-chats", "Sales analysis"))).hits).toEqual([]);
  expect((await ok(query(s.ana, "ai-chats", "Sales analysis", { after: "2050-01-01" }))).hits).toEqual([]);
});
it("never discloses a private name or result to another member, administrator or tenant", async () => {
  for (const [kind, q] of [
    ["files", SEARCH_CANARIES.saved],
    ["memory", SEARCH_CANARIES.memory],
  ] as const) {
    for (const user of [s.ana, s.sam, s.leo]) {
      const r = await ok(query(user, kind, q));
      expect(r).toEqual({ hits: [], nextCursor: null, meaning: false });
      expect(JSON.stringify(r)).not.toContain(q);
    }
    expect((await ok(query(s.mia, kind, q))).hits).toHaveLength(1);
  }
  for (const kind of ["cards", "files", "memory"]) {
    expect((await ok(query(s.sam, kind, SEARCH_CANARIES.otherOrg))).hits).toEqual([]);
    expect((await ok(query(s.leo, kind, SEARCH_CANARIES.otherOrg))).hits).toHaveLength(1);
  }
  const hidden = await ok(query(s.ana, "", SEARCH_CANARIES.private));
  for (const key of ["messages", "cards", "files", "memory"]) expect(hidden[key]).toEqual([]);
  expect(hidden.bestMatches).toBeUndefined();
});
it("caps a page at 20 and validates the cursor against its query and filters, including the keyword tail", async () => {
  await s.su.query(
    `insert into app.memory_files(organization_id,scope_id,path,content,bytes,updated_by_kind)
   select $1,$2,'p-'||n||'.md','paginatepages',13,'system' from generate_series(1,64) n`,
    [s.orgA, s.ids.orgScope],
  );
  let cursor: string | null = null;
  const results: string[] = [];
  for (const count of [20, 20, 20, 4]) {
    const filters: Record<string, string> = { limit: "50" };
    if (cursor) filters.cursor = cursor;
    const page = SearchMemoryResult.parse(await ok(query(s.ana, "memory", "paginatepages", filters)));
    expect(page.hits).toHaveLength(count);
    results.push(...page.hits.map((h) => h.path));
    cursor = page.nextCursor;
    if (results.length === 20) {
      expect(cursor).toBeTruthy();
      await fails(query(s.ana, "memory", "otherwords", { cursor: cursor! }), 400, "invalid_cursor");
      await fails(query(s.ana, "files", "paginatepages", { cursor: cursor! }), 400, "invalid_cursor");
    }
  }
  expect(new Set(results).size).toBe(64);
  expect(cursor).toBeNull();
  const overview = SearchOverview.parse(await ok(query(s.mia, "", "paginatepages")));
  expect(overview.memory).toHaveLength(5);
  expect(overview.bestMatches).toBeUndefined();
});
it("uses one limiter across settings, the original routes and every new kind", async () => {
  const paths = ["cards", "files", "memory", "ai-chats", "messages", "people", "channels", ""];
  for (let i = 0; i < 30; i++) await ok(query(s.lia, paths[i % paths.length]!, "limiter"));
  await fails(query(s.lia, "cards", "limiter"), 429);
  await fails(s.lia.request("GET", "/api/v1/search/settings"), 429);
  expect((await query(s.mia, "cards", "limiter")).status).toBe(200);
});
