import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { handleSearchEmbed } from "./embed-jobs";
import { hybridSearch } from "./hybrid";
import { prepareEmbedding } from "./meaning";
import { readableSet } from "./readable";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
let doc: string;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ index: true, env: { OCW_EMBEDDINGS_URL: tei.url } });
  doc = (await s.su.query("select id from app.search_documents where saved_file_id=$1", [s.ids.miaSaved]))
    .rows[0].id;
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
function embed(id: string, kind: "document" | "memory_file", organizationId = s.orgA) {
  const { core } = s.stack.built;
  return handleSearchEmbed(core, createEmbeddingsClient(core.env), {
    organizationId,
    kind,
    id,
    sourceVersion: 1,
  });
}
const chunks = (userId: string | null, organizationId = s.orgA) =>
  s.stack.built.core.db.withTenant(
    { organizationId, userId },
    async (tx) =>
      (
        await tx.execute(sql`select owner_user_id,document_id,memory_file_id from app.search_chunks
   where document_id=${doc} or memory_file_id=${s.ids.miaMemory}`)
      ).rows,
  );
it("only the true owner's lens can write and see the saved-file and personal-memory vectors", async () => {
  await embed(doc, "document", s.orgB);
  await embed(s.ids.miaMemory, "memory_file", s.orgB);
  expect(tei.requests.flatMap((r) => r.body.inputs ?? [])).toEqual([]);
  expect(await chunks(s.miaId)).toEqual([]);
  await embed(doc, "document");
  await embed(s.ids.miaMemory, "memory_file");
  expect(await chunks(s.miaId)).toEqual(
    expect.arrayContaining([
      { owner_user_id: s.miaId, document_id: doc, memory_file_id: null },
      { owner_user_id: s.miaId, document_id: null, memory_file_id: s.ids.miaMemory },
    ]),
  );
  for (const id of [s.samId, s.anaId, null]) expect(await chunks(id)).toEqual([]);
  expect(await chunks(s.leoId, s.orgB)).toEqual([]);
  const { core, memory } = s.stack.built;
  const q = "notaword";
  const embedding = await prepareEmbedding(createEmbeddingsClient(core.env), q);
  for (const userId of [s.anaId, s.miaId, s.samId]) {
    const hits = await core.db.withTenant({ userId, organizationId: s.orgA }, async (tx) => {
      const readable = await readableSet(tx, core, { userId, memory });
      return (await hybridSearch(tx, core, { readable, embedding, q, kinds: ["file", "memory"], limit: 10 }))
        .hits;
    });
    expect(hits.map((h) => h.id).sort()).toEqual(
      userId === s.miaId ? [s.ids.miaSaved, s.ids.miaMemory].sort() : [],
    );
  }
});
it("deleting Saved and editing memory during inference leaves no stale vectors", async () => {
  tei.state.beforeReply = async (path) => {
    if (!path.endsWith("/embed")) return;
    tei.state.beforeReply = undefined;
    await s.su.query("delete from app.saved_files where id=$1", [s.ids.miaSaved]);
  };
  await embed(doc, "document");
  tei.state.beforeReply = async (path) => {
    if (!path.endsWith("/embed")) return;
    tei.state.beforeReply = undefined;
    await s.su.query("update app.memory_files set content='newer',bytes=5,version=version+1 where id=$1", [
      s.ids.miaMemory,
    ]);
  };
  await embed(s.ids.miaMemory, "memory_file");
  expect(await chunks(s.miaId)).toEqual([]);
});
