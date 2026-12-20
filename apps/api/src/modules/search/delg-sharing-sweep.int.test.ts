import { SharedFile } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { startTestInference } from "../../testing-search-tei";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";
import { handleSharedIndex, pendingSharedIndex } from "./shared-index";
import { handleSearchSweep } from "./sweep";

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
it("does not duplicate a slow shared file job on a later sweep, but repairs a failed attempt", async () => {
  const f = get();
  const { core } = f.stack.built;
  const file = await makeNote(f.sam, "Waiting.txt", "", "Waiting for extraction.");
  const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }));
  const { ref } = SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]);
  const args = [f.orgA, ref.itemId];
  const target = "name='file_share.index' and data->>'organizationId'=$1 and data->>'itemId'=$2";
  const outstanding = async () =>
    (
      await f.su.query(
        `select 1 from pgboss.job where ${target} and state in ('created','retry','active')`,
        args,
      )
    ).rowCount;
  try {
    expect(await outstanding()).toBe(1);
    await f.su.query(
      `update pgboss.job set singleton_on=singleton_on-interval '2 minutes' where ${target}`,
      args,
    );
    await handleSearchSweep(core, null);
    expect(await outstanding()).toBe(1);
    await f.su.query(`update pgboss.job set state='failed' where ${target}`, args);
    expect(await outstanding()).toBe(0);
    await handleSearchSweep(core, null);
    expect(await outstanding()).toBe(1);
  } finally {
    await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
  }
});
it("recovers a missed job, preserves lexical results through an outage and never publishes a late replacement model", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  const file = await makeNote(f.sam, "Inventory.txt", "", "Delivery for the sign writers.");
  const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }));
  const {
    ref: { itemId, generation, version },
  } = SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]);
  const job = { organizationId: f.orgA, itemId, generation, version };
  const vectors = () => f.su.query("select model_id,text from app.file_share_chunks");
  expect(await pendingSharedIndex(core, "")).toContainEqual(job);
  fake.state.status = 503;
  const client = createEmbeddingsClient(core.env);
  await handleSharedIndex(core, storage, client, job);
  expect((await f.su.query("select body from app.file_share_documents")).rows[0]?.body).toContain("Delivery");
  expect((await vectors()).rowCount).toBe(0);
  fake.state.status = 200;
  const model = await client?.modelInfo();
  if (!model) throw new Error("Local model unavailable");
  expect(await pendingSharedIndex(core, model)).toContainEqual(job);
  await handleSharedIndex(core, storage, client, job);
  expect((await vectors()).rows[0]?.model_id).toBe(model);
  expect(await pendingSharedIndex(core, model)).not.toContainEqual(job);
  fake.state.model = "fixture/replacement";
  const next = createEmbeddingsClient(core.env);
  expect(await pendingSharedIndex(core, fake.state.model)).toContainEqual(job);
  fake.state.beforeReply = async (path) => {
    if (path.endsWith("/embed")) {
      fake.state.beforeReply = undefined;
      await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
    }
  };
  await handleSharedIndex(core, storage, next, job);
  expect((await vectors()).rows).toEqual([]);
  expect(await pendingSharedIndex(core, fake.state.model)).toEqual([]);
}, 120000);
