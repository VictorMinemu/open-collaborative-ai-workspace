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
    select $1,$2,500+n,'user',$3,'sweepcanary' from generate_series(1,110) n`,
    [s.orgA, s.conv.ventas, s.anaId],
  );
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const tick = async () => {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    core.jobs.sendInTx(tx, "search.sweep", {}),
  );
  await core.jobs.drain("search.sweep");
};
const jobs = async (name: string) =>
  (await s.su.query("select data from pgboss.job where name=$1 order by created_on", [name])).rows.map(
    (row) => row.data,
  );
it("a repeated tick schedules just one backfill per pending tenant, with the active model", async () => {
  await tick();
  await tick();
  expect(await jobs("search.backfill")).toEqual(
    expect.arrayContaining(
      [s.orgA, s.orgB].map((organizationId) => ({ organizationId, model: tei.state.model })),
    ),
  );
  expect(await jobs("search.backfill")).toHaveLength(2);
});
it("cursor batches schedule each pending item once, with no text, owner or path", async () => {
  const { core } = s.stack.built;
  await core.jobs.drain("search.backfill");
  const walks = await jobs("search.backfill");
  expect(walks.some((job) => job.organizationId === s.orgA && job.after)).toBe(true);
  const docs = await jobs("search.document");
  const embeds = await jobs("search.embed");
  expect(docs).toContainEqual({
    organizationId: s.orgA,
    kind: "saved_file",
    id: s.ids.miaSaved,
    sourceVersion: 1,
  });
  expect(docs).toContainEqual({
    organizationId: s.orgA,
    kind: "attachment",
    id: s.ids.file,
    sourceVersion: 1,
  });
  expect(embeds).toContainEqual({
    organizationId: s.orgA,
    kind: "memory_file",
    id: s.ids.miaMemory,
    sourceVersion: 1,
  });
  expect(embeds).toContainEqual({
    organizationId: s.orgB,
    kind: "message",
    id: s.ids.otherMessage,
    sourceVersion: 1,
  });
  expect(embeds.filter((job) => job.kind === "message").length).toBeGreaterThanOrEqual(120);
  const dispatch = [...docs, ...embeds];
  expect(new Set(dispatch.map((j) => [j.organizationId, j.kind, j.id].join("/"))).size).toBe(dispatch.length);
  for (const job of dispatch)
    expect(Object.keys(job).sort()).toEqual(["id", "kind", "organizationId", "sourceVersion"]);
  for (const secret of ["sweepcanary", s.miaId, "report.pdf", "overview.md"])
    expect(JSON.stringify(dispatch)).not.toContain(secret);
  await core.jobs.drain("search.document");
  const cards = (
    await s.su.query("select id,organization_id from app.search_documents where source_kind='card'")
  ).rows;
  expect(cards).toHaveLength(3);
  const more = await jobs("search.embed");
  for (const card of cards)
    expect(more).toContainEqual({
      id: card.id,
      kind: "document",
      organizationId: card.organization_id,
      sourceVersion: 1,
    });
});
