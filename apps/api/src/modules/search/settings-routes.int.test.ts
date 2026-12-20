import { SearchSettingsView } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { fails, ok } from "../../testing-skills";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({
    index: true,
    env: { OCW_EMBEDDINGS_URL: tei.url, OCW_RERANKER_URL: tei.url },
  });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const settings = async (world: SearchWorld) =>
  SearchSettingsView.parse(await ok(world.sam.request("GET", "/api/v1/search/settings")));
it("requires provider.manage before looking up models or counts", async () => {
  await fails(s.ana.request("GET", "/api/v1/search/settings"), 403);
  expect(tei.requests).toHaveLength(0);
});
it("shows the server model and a bounded status, without endpoint URLs", async () => {
  const view = await settings(s);
  expect(view.meaning).toMatchObject({
    state: "working",
    embeddingsModel: tei.state.model,
    rerankerModel: tei.state.model,
  });
  expect(view.rateLimitPerMinute).toBe(s.stack.built.core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE);
  expect(view.meaning.checkedAt).toBeTruthy();
  expect(JSON.stringify(view)).not.toContain(tei.url);
  tei.state.status = 503;
  try {
    expect((await settings(s)).meaning.state).toBe("unreachable");
  } finally {
    tei.state.status = 200;
  }
});
it("works without meaning search and omits model details", async () => {
  const world = await startSearchWorld();
  try {
    const v = await settings(world);
    await fails(world.sam.request("POST", "/api/v1/search/reindex", {}), 422, "not_set_up");
    expect(v.meaning.state).toBe("not_set_up");
    expect(v.meaning.embeddingsModel).toBeUndefined();
    expect(v.backfill).toBeNull();
    expect(v.corpora.every((c) => c.meaning === null)).toBe(true);
  } finally {
    await world.stop();
  }
}, 180000);

const reindex = (world: SearchWorld) => world.sam.request("POST", "/api/v1/search/reindex", {});
it("reports words and meaning progress for this tenant alone, even in a service outage", async () => {
  const v = await settings(s);
  expect(v.corpora.map((c) => c.id)).toEqual(["messages", "cards", "files", "memory"]);
  expect(v.corpora.find((c) => c.id === "cards")).toEqual({
    id: "cards",
    words: 2,
    meaning: { indexed: 0, total: 2 },
  });
  expect(v.corpora.find((c) => c.id === "files")).toEqual({
    id: "files",
    words: 4,
    meaning: { indexed: 0, total: 4 },
  });
  const other = SearchSettingsView.parse(await ok(s.leo.request("GET", "/api/v1/search/settings")));
  expect(other.corpora.find((c) => c.id === "cards")?.words).toBe(1);
  expect(other.corpora.find((c) => c.id === "files")?.words).toBe(1);
  expect(JSON.stringify(v)).not.toContain(s.ids.miaSaved);
});
it("serializes concurrent reindex requests, audits only the successful one and rebuilds current vectors", async () => {
  await fails(s.ana.request("POST", "/api/v1/search/reindex", {}), 403);
  const calls = await Promise.all([reindex(s), reindex(s)]);
  expect(calls.map((r) => r.status).sort()).toEqual([202, 409]);
  await fails(calls.find((r) => r.status === 409)!, 409, "reindex_running");
  expect(await ok(calls.find((r) => r.status === 202)!, 202)).toEqual({ started: true });
  const jobs = (await s.su.query("select data from pgboss.job where name='search.backfill'")).rows;
  expect(jobs).toEqual([{ data: { organizationId: s.orgA, model: tei.state.model } }]);
  const audit = (
    await s.su.query("select actor_id,metadata from app.audit_events where action='search.reindex'")
  ).rows;
  expect(audit).toHaveLength(1);
  expect(audit[0].actor_id).toBe(s.samId);
  expect(JSON.stringify(audit)).not.toContain(tei.url);
  const { core } = s.stack.built;
  const before = await settings(s);
  const total = before.corpora.reduce((n, c) => n + c.meaning!.total, 0);
  expect(before.backfill).toEqual({ done: 0, total, paused: false });
  await core.jobs.drain("search.backfill");
  await fails(reindex(s), 409, "reindex_running");
  await core.jobs.drain("search.embed", { max: 2 });
  expect((await settings(s)).backfill).toMatchObject({ done: 2, total });
  tei.state.status = 503;
  try {
    const paused = await settings(s);
    expect(paused.backfill?.paused).toBe(true);
    expect(paused.meaning.since).toBeTruthy();
  } finally {
    tei.state.status = 200;
  }
  await core.jobs.drain("search.embed");
  const done = await settings(s);
  expect(done.backfill).toBeNull();
  for (const c of done.corpora) expect(c.meaning!.indexed).toBe(c.meaning!.total);
  const old = (await s.su.query("select id from app.search_chunks where message_id=$1", [s.ids.salesMessage]))
    .rows[0].id;
  await ok(reindex(s), 202);
  expect((await settings(s)).backfill?.done).toBe(0);
  await core.jobs.drain("search.backfill");
  expect(
    (await s.su.query("select id from app.search_chunks where message_id=$1", [s.ids.salesMessage])).rows[0]
      .id,
  ).toBe(old);
  await core.jobs.drain("search.embed");
  expect(
    (await s.su.query("select id from app.search_chunks where message_id=$1", [s.ids.salesMessage])).rows[0]
      .id,
  ).not.toBe(old);
});
