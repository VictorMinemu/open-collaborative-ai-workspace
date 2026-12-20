import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withPersonalOwner } from "./modules/memory";
import { SEARCH_CANARIES, type SearchWorld, startSearchWorld } from "./testing-search";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});

it("seeds both organizations, the complete audience matrix and one canary per designated corpus", async () => {
  const { rows } = await s.su.query("select id from app.conversations where id=any($1::uuid[])", [
    Object.values(s.conv),
  ]);
  expect(rows).toHaveLength(11);
  const counts = async (token: string) =>
    (
      await s.su.query(
        `select (select count(*)::int from app.messages where body like $1) as messages,
       (select count(*)::int from app.search_documents where body like $1 and source_kind='card') as cards,
       (select count(*)::int from app.search_documents where body like $1 and source_kind<>'card') as files,
       (select count(*)::int from app.memory_files where content like $1) as memory`,
        [`%${token}%`],
      )
    ).rows[0];
  const none = { messages: 0, cards: 0, files: 0, memory: 0 };
  expect(await counts(SEARCH_CANARIES.miaDm)).toEqual({ ...none, messages: 1 });
  expect(await counts(SEARCH_CANARIES.samDm)).toEqual({ ...none, messages: 1 });
  expect(await counts(SEARCH_CANARIES.private)).toEqual({ ...none, messages: 1, files: 1, cards: 1 });
  expect(await counts(SEARCH_CANARIES.saved)).toEqual({ ...none, files: 1 });
  expect(await counts(SEARCH_CANARIES.memory)).toEqual({ ...none, memory: 1 });
  expect(await counts(SEARCH_CANARIES.otherOrg)).toEqual({ messages: 1, files: 1, cards: 1, memory: 1 });
});
it("index true links each document to its live source and only the trusted worker lens admits Mia's private rows", async () => {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: null }, async (tx) => {
    const query = async () =>
      (await tx.execute(sql`select id from app.search_documents where saved_file_id=${s.ids.miaSaved}`)).rows;
    const [row] = (
      await tx.execute(sql`select app.search_source_owner(${s.orgA},'saved_file',${s.ids.miaSaved}) as owner`)
    ).rows as { owner: string }[];
    expect(row?.owner).toBe(s.miaId);
    expect(await query()).toHaveLength(0);
    expect(await withPersonalOwner(tx, row!.owner, query)).toHaveLength(1);
    expect(await query()).toHaveLength(0);
  });
  for (const userId of [s.samId, s.anaId]) {
    await core.db.withTenant({ organizationId: s.orgA, userId }, async (tx) => {
      expect(
        (await tx.execute(sql`select id from app.search_documents where saved_file_id=${s.ids.miaSaved}`))
          .rows,
      ).toHaveLength(0);
      expect(
        (
          await tx.execute(
            sql`select app.search_source_owner(${s.orgA},'saved_file',${s.ids.miaSaved}) as owner`,
          )
        ).rows,
      ).toEqual([{ owner: null }]);
    });
  }
});
