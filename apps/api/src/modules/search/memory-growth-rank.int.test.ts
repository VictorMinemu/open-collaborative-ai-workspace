import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startGrowthWorld({ env: { OCW_EMBEDDINGS_URL: tei.url } });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const create = (path: string, content: string) =>
  s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, { path, content });
const disable = () =>
  s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.miaId]);

import { createEmbeddingsClient } from "../../lib/embeddings";
import { startTestInference } from "../../testing-search-tei";
import { handleSearchEmbed } from "./embed-jobs";
import { hybridSearch } from "./hybrid";
import { prepareEmbedding } from "./meaning";
import { readableSet } from "./readable";

it("excludes the removed person from word and vector candidate sets, even when indexed", async () => {
  const { core, memory } = s.stack.built;
  const file = await ok(create(`people/${s.miaId}.md`, "entrega de paquetes"));
  await handleSearchEmbed(core, createEmbeddingsClient(core.env), {
    organizationId: s.orgA,
    kind: "memory_file",
    id: file.id,
    sourceVersion: 1,
  });
  expect(
    (await s.su.query("select count(*)::int n from app.search_chunks where memory_file_id=$1", [file.id]))
      .rows[0].n,
  ).toBe(1);
  const run = async (q: string) => {
    const embedding = await prepareEmbedding(createEmbeddingsClient(core.env), q);
    return core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
      const readable = await readableSet(tx, core, { userId: s.anaId, memory });
      const result = await hybridSearch(tx, core, { q, readable, kinds: ["memory"], limit: 10, embedding });
      return result.hits.map((row) => row.id);
    });
  };
  expect(await run("entrega")).toContain(file.id);
  expect(await run("delivery")).toContain(file.id);
  await disable();
  expect(await run("entrega")).not.toContain(file.id);
  expect(await run("delivery")).not.toContain(file.id);
});
