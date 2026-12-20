import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { hybridSearch } from "./hybrid";
import { meaningCandidates, prepareEmbedding } from "./meaning";
import { readableSet } from "./readable";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ env: { OCW_EMBEDDINGS_URL: tei.url } });
  const insert = async (total: number, conversationId: string, model: string, body: string, org = s.orgA) => {
    const messages = await s.su.query(
      `insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,body)
      select $1,$2,3000+n,'user',$3,$4 from generate_series(1,$5::int) n returning id`,
      [org, conversationId, s.liaId, body, total],
    );
    await s.su.query(
      `insert into app.search_chunks(organization_id,source_kind,message_id,conversation_id,source_version,chunk_no,model_id,embedding,text)
      select $1,'message',id,$2,1,0,$3,$4::public.halfvec(1024),$5 from unnest($6::uuid[]) id`,
      [
        org,
        conversationId,
        model,
        JSON.stringify([1, ...Array(1023).fill(0)]),
        body,
        messages.rows.map((r) => r.id),
      ],
    );
  };
  await insert(990, s.conv.direction, tei.state.model, "zqrestricted");
  await insert(10, s.conv.ventas, tei.state.model, "entrega");
  await insert(2, s.conv.general, "old/model", "zqprevious");
  await insert(1, s.conv.other, tei.state.model, "zqsecond", s.orgB);
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});

async function find(userId: string, organizationId: string) {
  const { core, memory } = s.stack.built;
  const q = "delivery";
  const embedding = await prepareEmbedding(createEmbeddingsClient(core.env), q);
  return core.db.withTenant({ userId, organizationId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId, memory });
    const hits = await meaningCandidates(tx, core, { q, readable, kinds: ["message"], limit: 8, embedding });
    const { rows } = await tx.execute(
      sql`select current_setting('hnsw.iterative_scan') as scan,current_setting('hnsw.ef_search') as ef`,
    );
    expect(rows).toEqual([{ scan: "relaxed_order", ef: "100" }]);
    return hits;
  });
}
it("searches inside a 1% readable set and honors the query prefix and current model", async () => {
  const hits = await find(s.anaId, s.orgA);
  expect(hits).toHaveLength(8);
  expect(hits.every((h) => h.snippet === "entrega" && h.conversationId === s.conv.ventas)).toBe(true);
  expect(tei.requests.some((r) => r.body.inputs?.[0] === "query: delivery")).toBe(true);
  expect(JSON.stringify(hits)).not.toContain("zq");
});
it("does not mix models or tenants, even for an administrator", async () => {
  const hits = await find(s.leoId, s.orgB);
  expect(hits.map((h) => h.snippet)).toEqual(["zqsecond"]);
  tei.state.model = "missing/model";
  try {
    expect(await find(s.samId, s.orgA)).toEqual([]);
  } finally {
    tei.state.model = "fixture/multilingual";
  }
});

async function embedTestMessage(id: string, conversationId: string, text: string, count: number, second = 0) {
  await s.su.query(
    `insert into app.search_chunks(organization_id,source_kind,message_id,conversation_id,source_version,chunk_no,model_id,embedding,text)
     select $1,'message',$2,$3,1,n,$4,$5::public.halfvec(1024),$6 from generate_series(0,$7::int-1) n`,
    [
      s.orgA,
      id,
      conversationId,
      tei.state.model,
      JSON.stringify([1, second, ...Array(1022).fill(0)]),
      text,
      count,
    ],
  );
}
it("a long source with many similar chunks does not consume the whole result limit", async () => {
  const { core, memory } = s.stack.built;
  const input = {
    q: "delivery",
    kinds: ["message"] as const,
    filters: { in: s.conv.group },
    limit: 3,
    embedding: await prepareEmbedding(createEmbeddingsClient(core.env), "delivery"),
  };
  const ids = [];
  for (let n = 0; n < 3; n++) {
    const id = await s.message(s.conv.group, `group excerpt ${n}`);
    ids.push(id);
    await embedTestMessage(id, s.conv.group, `group excerpt ${n}`, n === 0 ? 20 : 1, n);
  }
  const hits = await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId: s.anaId, memory });
    return meaningCandidates(tx, core, { ...input, readable });
  });
  expect(hits.map((h) => h.id)).toEqual(ids);
});
it("a match beyond the keyword window is not meaning-only, and a stale revision is excluded on read", async () => {
  const { core, memory } = s.stack.built;
  const id = await s.message(s.conv.dm, "delivery");
  await embedTestMessage(id, s.conv.dm, "delivery", 1);
  await s.su.query(
    `insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,body)
      select $1,$2,6000+n,'user',$3,repeat('delivery ',10) from generate_series(1,51) n`,
    [s.orgA, s.conv.dm, s.anaId],
  );
  const input = {
    q: "delivery",
    kinds: ["message"] as const,
    filters: { in: s.conv.dm },
    limit: 5,
    embedding: await prepareEmbedding(createEmbeddingsClient(core.env), "delivery"),
  };
  const run = () =>
    core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
      const readable = await readableSet(tx, core, { userId: s.anaId, memory });
      return hybridSearch(tx, core, { ...input, readable });
    });
  const before = await run();
  expect(before.hits.find((h) => h.id === id)).toMatchObject({ meaningOnly: false });
  await s.su.query(
    `insert into app.message_versions(organization_id,message_id,version,kind,body,edited_by_kind,edited_by)
      values ($1,$2,3,'edit','an earlier text','user',$3)`,
    [s.orgA, id, s.anaId],
  );
  // Simulate an index that lags history without disabling any database protections.
  expect((await s.su.query("select 1 from app.search_chunks where message_id=$1", [id])).rowCount).toBe(1);
  const after = await run();
  expect(after.meaning).toBe(false);
  expect(after.hits.map((h) => h.id)).not.toContain(id);
});
it("does not manufacture hits from nearly orthogonal vectors when a query has no matches", async () => {
  const { core, memory } = s.stack.built;
  const text = "unrelated notebook";
  const id = await s.message(s.conv.agent, text);
  await embedTestMessage(id, s.conv.agent, text, 1, 10);
  const q = "delivery";
  const embedding = await prepareEmbedding(createEmbeddingsClient(core.env), q);
  const result = await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const readable = await readableSet(tx, core, { userId: s.anaId, memory });
    return hybridSearch(tx, core, {
      q,
      readable,
      kinds: ["message"],
      filters: { in: s.conv.agent },
      limit: 5,
      embedding,
    });
  });
  expect(result.hits.map((hit) => hit.id)).not.toContain(id);
  expect(result.meaning).toBe(false);
});
