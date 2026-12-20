import { BOT_SEARCH_KINDS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SEARCH_CANARIES, type SearchWorld, startSearchWorld } from "../../testing-search";
import { hybridSearch } from "./hybrid";
import { readableSet } from "./readable";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});

async function find(q: string, userId = s.anaId, organizationId = s.orgA) {
  const { core, memory } = s.stack.built;
  return core.db.withTenant({ organizationId, userId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId, memory });
    return hybridSearch(tx, core, { q, readable, kinds: BOT_SEARCH_KINDS, limit: 50 });
  });
}
it("permission filtering precedes ranking and limit, even with fifty higher-ranked hidden messages", async () => {
  await s.su.query(
    `insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,body)
    select $1,$2,1000+n,'user',$3,repeat('quarterly ',30) from generate_series(1,60) n`,
    [s.orgA, s.conv.direction, s.liaId],
  );
  const { hits, meaning } = await find("quarterly");
  expect(meaning).toBe(false);
  expect(new Set(hits.map((h) => h.kind))).toEqual(new Set(BOT_SEARCH_KINDS));
  expect(hits.map((h) => h.id)).toEqual(
    expect.arrayContaining([
      s.ids.salesMessage,
      s.ids.boardCard,
      s.ids.file,
      s.ids.anaSaved,
      s.ids.anaMemory,
    ]),
  );
  expect(hits.some((h) => h.conversationId === s.conv.direction)).toBe(false);
  expect((await find("quarterly")).hits).toEqual(hits);
});
it("a different tenant, a different member and the admin never get a private match", async () => {
  for (const q of Object.values(SEARCH_CANARIES)) expect((await find(q)).hits).toEqual([]);
  for (const q of [SEARCH_CANARIES.miaDm, SEARCH_CANARIES.saved, SEARCH_CANARIES.memory]) {
    expect((await find(q, s.samId)).hits).toEqual([]);
    expect((await find(q, s.miaId)).hits).toHaveLength(1);
  }
  expect((await find("quarterly", s.leoId, s.orgB)).hits).toEqual([]);
  expect((await find(SEARCH_CANARIES.otherOrg, s.leoId, s.orgB)).hits).toHaveLength(4);
});
it("fuses sources before returning the top page and never invents a second page", async () => {
  const { core, memory } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId: s.anaId, memory });
    const input = { q: "quarterly", readable, kinds: BOT_SEARCH_KINDS, limit: 4 };
    const first = await hybridSearch(tx, core, input);
    expect(first.nextCursor).toBeTruthy();
    const second = await hybridSearch(tx, core, { ...input, cursor: first.nextCursor! });
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.hits, ...second.hits].map((h) => h.id)).size).toBe(7);
  });
});
it("a word near the end of a long indexed file is visible in the bounded excerpt", async () => {
  await s.su.query(
    "update app.search_documents set body=repeat('introduction ',4200) || 'lastparagraphkeyword' where attachment_id=$1",
    [s.ids.file],
  );
  const { hits } = await find("lastparagraphkeyword");
  expect(hits).toHaveLength(1);
  expect(hits[0]?.snippet).toContain("lastparagraphkeyword");
  expect(hits[0]?.snippet.length).toBeLessThanOrEqual(400);
});
