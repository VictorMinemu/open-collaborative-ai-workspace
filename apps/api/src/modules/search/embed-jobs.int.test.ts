import { AgentChannelSearchResponse, SearchMessagesResult, SearchOverview } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { type SearchWorld, searchCall, searchTurn, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { ok } from "../../testing-skills";
import { handleSearchEmbed } from "./embed-jobs";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ index: true, env: { OCW_EMBEDDINGS_URL: tei.url } });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const post = async (body: string): Promise<string> =>
  (await ok(s.ana.request("POST", `/api/v1/conversations/${s.conv.ventas}/messages`, { body }))).id;
const edit = async (id: string, body: string) =>
  ok(s.ana.request("PATCH", `/api/v1/messages/${id}`, { body }));
const chunks = async (id: string) =>
  (
    await s.su.query(
      `select model_id,source_version,text,public.vector_dims(embedding) as dim
  from app.search_chunks where message_id=$1 order by chunk_no`,
      [id],
    )
  ).rows;
const jobs = async (id: string) =>
  (
    await s.su.query(
      `select data from pgboss.job where name='search.embed' and data->>'id'=$1 order by created_on`,
      [id],
    )
  ).rows.map((r) => r.data);
it("enqueues only ids with each write, embeds at 1024 dimensions and finds a synonym through the bot route", async () => {
  const id = await post("entrega jueves");
  expect(await jobs(id)).toEqual([{ organizationId: s.orgA, id, sourceVersion: 1, kind: "message" }]);
  expect(tei.requests).toHaveLength(0);
  await s.stack.built.core.jobs.drain("search.embed");
  expect(await chunks(id)).toEqual([
    { model_id: tei.state.model, source_version: 1, text: "entrega jueves", dim: 1024 },
  ]);
  const result = AgentChannelSearchResponse.parse(
    await ok(searchCall(s, "/search", { ...(await searchTurn(s)), query: "delivery", kinds: ["message"] })),
  );
  expect(result.hits.find((h) => h.id === id)?.snippet).toBe("entrega jueves");
  expect(tei.requests.some((r) => r.body.inputs?.[0] === "passage: entrega jueves")).toBe(true);
  expect(tei.requests.some((r) => r.body.inputs?.[0] === "query: delivery")).toBe(true);
  const overview = SearchOverview.parse(await ok(s.ana.request("GET", "/api/v1/search?q=delivery")));
  expect(overview.meaning).toBe(true);
  expect(overview.bestMatches?.some((h) => h.kind === "message" && h.hit.messageId === id)).toBe(true);
  const matches = SearchMessagesResult.parse(
    await ok(s.ana.request("GET", `/api/v1/search/messages?q=delivery&in=${s.conv.ventas}`)),
  );
  expect(matches.meaning).toBe(true);
  expect(matches.hits.map((h) => h.messageId)).toEqual([id]);
  await edit(id, "rescheduled next week");
  expect(await chunks(id)).toEqual([]);
  expect((await jobs(id)).at(-1)).toEqual({ organizationId: s.orgA, id, sourceVersion: 2, kind: "message" });
  await s.stack.built.core.jobs.drain("search.embed");
  expect(await chunks(id)).toEqual([
    { model_id: tei.state.model, source_version: 2, text: "rescheduled next week", dim: 1024 },
  ]);
  await ok(s.ana.request("DELETE", `/api/v1/messages/${id}`));
  expect(await chunks(id)).toEqual([]);
});
it("discards a late response to a previous revision, then writes only the new text", async () => {
  const id = await post("superseded content");
  tei.state.beforeReply = async (path) => {
    if (!path.endsWith("/embed")) return;
    tei.state.beforeReply = undefined;
    await edit(id, "replacement content");
  };
  const { jobs } = s.stack.built.core;
  expect(await jobs.drain("search.embed", { max: 1 })).toBe(1);
  expect(await chunks(id)).toEqual([]);
  await jobs.drain("search.embed");
  expect(await chunks(id)).toEqual([
    { model_id: tei.state.model, source_version: 2, text: "replacement content", dim: 1024 },
  ]);
});
it("a stale job, wrong organization or deleted source never sends old text to the service", async () => {
  const id = await post("stale first version");
  await edit(id, "redacted version");
  await ok(s.ana.request("DELETE", `/api/v1/messages/${id}`));
  const { jobs, db } = s.stack.built.core;
  await db.withTenant({ organizationId: s.orgB, userId: null }, (tx) =>
    jobs.sendInTx(tx, "search.embed", {
      organizationId: s.orgB,
      kind: "message",
      id: s.ids.salesMessage,
      sourceVersion: 1,
    }),
  );
  tei.requests.length = 0;
  await jobs.drain("search.embed");
  expect(tei.requests.flatMap((r) => r.body.inputs ?? [])).toEqual([]);
  expect(await chunks(id)).toEqual([]);
});
it("without the profile neither posting nor editing queues a job", async () => {
  const world = await startSearchWorld();
  try {
    const { id } = await ok(
      world.ana.request("POST", `/api/v1/conversations/${world.conv.ventas}/messages`, {
        body: "words only",
      }),
    );
    await ok(world.ana.request("PATCH", `/api/v1/messages/${id}`, { body: "words still work" }));
    expect((await world.su.query("select data from pgboss.job where name='search.embed'")).rows).toEqual([]);
  } finally {
    await world.stop();
  }
}, 180000);

it("embeds board records and memory, replacing an old model only after a successful response", async () => {
  const { core } = s.stack.built;
  const doc = (
    await s.su.query("select id from app.search_documents where card_message_id=$1", [s.ids.boardCard])
  ).rows[0].id;
  const client = createEmbeddingsClient(core.env);
  const embed = async (id: string, kind: "document" | "memory_file") =>
    handleSearchEmbed(core, client, { organizationId: s.orgA, id, kind, sourceVersion: 1 });
  const models = async () =>
    (
      await s.su.query("select model_id from app.search_chunks where document_id=$1 or memory_file_id=$2", [
        doc,
        s.ids.teamMemory,
      ])
    ).rows.map((r) => r.model_id);
  const initial = tei.state.model;
  await embed(doc, "document");
  await embed(s.ids.teamMemory, "memory_file");
  expect(await models()).toEqual([initial, initial]);
  tei.state.model = "next/model";
  tei.state.status = 503;
  await expect(embed(doc, "document")).rejects.toThrow();
  expect(await models()).toEqual([initial, initial]);
  tei.state.status = 200;
  await embed(doc, "document");
  await embed(s.ids.teamMemory, "memory_file");
  expect(await models()).toEqual(["next/model", "next/model"]);
  tei.state.model = initial;
});
