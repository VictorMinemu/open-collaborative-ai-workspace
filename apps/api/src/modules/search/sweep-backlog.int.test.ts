import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ env: { OCW_EMBEDDINGS_URL: tei.url } });
  await s.su.query(
    `insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,body)
    select $1,$2,500+n,'user',$3,'missing chunk' from generate_series(1,110) n`,
    [s.orgA, s.conv.ventas, s.anaId],
  );
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});

async function sweep() {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "search.sweep", {}),
  );
  expect(await core.jobs.drain("search.sweep")).toBe(1);
  // The first page may consist entirely of items that already have jobs.
  expect(await core.jobs.drain("search.backfill")).toBeGreaterThanOrEqual(3);
  expect(
    (await s.su.query("select 1 from pgboss.job where name='search.backfill' and state<>'completed'")).rows,
  ).toEqual([]);
}

it("keeps one outstanding job per tenant, source and revision across minute boundaries and cursor pages", async () => {
  await sweep();
  const byState = async (state: string, id: string) => {
    const r = await s.su.query(
      `update pgboss.job set state=$1 where name in ('search.document','search.embed') and data->>'id'=$2`,
      [state, id],
    );
    expect(r.rowCount).toBe(1);
  };
  await byState("retry", s.ids.miaMemory);
  await byState("active", s.ids.miaSaved);
  await byState("failed", s.ids.file);
  // Move the throttle buckets, leaving real jobs queued as they would be on a slow host.
  await s.su.query(`update pgboss.job set singleton_on=singleton_on-interval '5 minutes'
    where name in ('search.document','search.embed','search.backfill')`);
  await s.su.query("update app.memory_files set version=version+1 where id=$1", [s.ids.anaMemory]);
  await sweep();
  const { rows } = await s.su.query(
    `select data->>'organizationId' as org, data->>'id' as id, data->>'kind' as kind,
       (data->>'sourceVersion')::int as version, count(*)::int as n
       from pgboss.job where name in ('search.document','search.embed') and state in ('created','active','retry')
       group by 1,2,3,4`,
  );
  expect(rows.length).toBeGreaterThan(110);
  expect(rows).toEqual(
    expect.arrayContaining([
      { org: s.orgA, id: s.ids.file, kind: "attachment", version: 1, n: 1 },
      { org: s.orgA, id: s.ids.anaMemory, kind: "memory_file", version: 2, n: 1 },
    ]),
  );
  expect(rows.filter((r) => r.n !== 1)).toHaveLength(0);
  for (const id of [s.ids.miaMemory, s.ids.miaSaved, s.ids.otherMessage, s.ids.boardCard]) {
    expect(rows.some((r) => r.id === id && r.org === (id === s.ids.otherMessage ? s.orgB : s.orgA))).toBe(
      true,
    );
  }
});
