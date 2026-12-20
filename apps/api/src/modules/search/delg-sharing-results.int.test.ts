import { SearchFilesResult, SearchOverview, SharedFileList } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { startTestInference } from "../../testing-search-tei";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { handleSharedIndex } from "./shared-index";

const env: Record<string, string> = {};
let fake: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  fake = await startTestInference();
  env.OCW_EMBEDDINGS_URL = fake.url;
  env.OCW_RERANKER_URL = fake.url;
});
afterAll(async () => {
  await fake?.close();
});
const get = sharingFixture(env);
it("filters before local ranking and rechecks after a wait, on every page and in best matches", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  const client = createEmbeddingsClient(core.env);
  const add = async (who: typeof f.alex, id: string, name: string) => {
    const file = await makeNote(f.sam, name, "", "Delivery routes are ready.");
    const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id }));
    const item = SharedFileList.parse(await ok(who.request("GET", incomingApi))).items.find(
      (x) => x.name === name,
    );
    if (!item) throw new Error("Expected projection");
    const { itemId, version, generation } = item.ref;
    await handleSharedIndex(core, storage, client, { organizationId: f.orgA, itemId, version, generation });
    return grant;
  };
  const a = await add(f.alex, f.alexId, "October.txt");
  await add(f.alex, f.alexId, "September.txt");
  await add(f.victor, f.victorId, "Unseen.txt");
  const path = "/api/v1/search/files?q=entrega&limit=1";
  const initial = SearchFilesResult.parse(await ok(f.alex.request("GET", path)));
  expect(initial.meaning).toBe(true);
  expect(initial.sharedFiles).toHaveLength(1);
  if (!initial.nextCursor) throw new Error("Missing file cursor");
  const next = `${path}&cursor=${encodeURIComponent(initial.nextCursor)}`;
  expect((await f.victor.request("GET", next)).status).toBe(400);
  const second = SearchFilesResult.parse(await ok(f.alex.request("GET", next)));
  expect(second.sharedFiles?.[0]?.ref.itemId).not.toEqual(initial.sharedFiles?.[0]?.ref.itemId);
  fake.state.beforeReply = async (endpoint) => {
    if (endpoint.endsWith("/rerank")) {
      fake.state.beforeReply = undefined;
      await ok(f.sam.request("POST", `${shareApi}/revoke`, a));
    }
  };
  const overview = SearchOverview.parse(await ok(f.alex.request("GET", "/api/v1/search?q=entrega")));
  expect(overview.sharedFiles?.map((x) => x.name)).toEqual(["September.txt"]);
  expect(JSON.stringify(overview)).not.toMatch(/October|Unseen/);
  const reranked = fake.requests.filter((r) => r.path.endsWith("/rerank"));
  expect(reranked.length).toBeGreaterThan(0);
  expect(JSON.stringify(reranked)).not.toContain("Unseen");
  expect((await f.alex.request("GET", next)).status).toBe(400);
}, 120000);
