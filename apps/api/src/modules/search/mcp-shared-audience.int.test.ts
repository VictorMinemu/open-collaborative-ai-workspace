import { SharedFileList } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { startTestInference } from "../../testing-search-tei";
import { incomingApi, makeNote, sendShare, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { countWordMatches, hybridSearch, type SearchInput } from "./hybrid";
import { prepareEmbedding } from "./meaning";
import { projectReadable, readableShared } from "./shared-candidates";
import { handleSharedIndex } from "./shared-index";

const env: Record<string, string> = {};
let fake: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  fake = await startTestInference();
  env.OCW_EMBEDDINGS_URL = fake.url;
});
afterAll(async () => {
  await fake?.close();
});
const get = sharingFixture(env);

it("never treats a recipient's Shared item as a Saved target in MCP word or meaning results", async () => {
  const f = get();
  const { core, storage } = f.stack.built;
  const client = createEmbeddingsClient(core.env);
  const file = await makeNote(f.sam, "Roadmap.txt", "", "Delivery routes are ready.");
  await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }));
  const item = SharedFileList.parse(await ok(f.alex.request("GET", incomingApi))).items.find(
    (entry) => entry.name === "Roadmap.txt",
  );
  if (!item) throw new Error("The recipient must see the shared document");
  const { itemId, version, generation } = item.ref;
  await handleSharedIndex(core, storage, client, { organizationId: f.orgA, itemId, version, generation });
  const embedding = await prepareEmbedding(client, "entrega");
  expect(embedding).not.toBeNull();

  await core.db.withTenant({ organizationId: f.orgA, userId: f.alexId }, async (tx) => {
    const readable = {
      conversationIds: [],
      memoryScopeIds: [],
      memoryFileIds: [],
      ownerUserId: f.alexId,
      ...projectReadable(await readableShared(tx, core, f.alexId)),
    };
    const words: SearchInput = { readable, q: "delivery", kinds: ["file"], limit: 2 };
    const meaning: SearchInput = { ...words, q: "entrega", embedding };
    expect(await countWordMatches(tx, words)).toBe(1);
    expect(await countWordMatches(tx, meaning)).toBe(0);
    for (const input of [words, meaning]) {
      const positive = await hybridSearch(tx, core, input);
      expect(positive.hits.map((hit) => hit.details.sharedRef)).toEqual([item.ref]);
      // Even an accidentally reused human readable set conveys no Shared authority.
      for (const saved of [null, [itemId]]) {
        const scoped = { ...input, mcp: { alone: true, saved, attachments: [] } };
        expect(await countWordMatches(tx, scoped)).toBe(0);
        expect((await hybridSearch(tx, core, scoped)).hits).toEqual([]);
      }
    }
  });
});
