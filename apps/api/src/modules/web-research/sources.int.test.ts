import { createHash, randomUUID } from "node:crypto";
import { createTenantDb, type TenantDb, type Tx } from "@ocw/db";
import { startAllOrNone, startTestDatabase, type TestDatabase } from "@ocw/db/testing";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { RedisBus } from "../../lib/redis";
import { startTestRedis, type TestRedis } from "../../testing-redis";
import { pageCacheGet, pageCacheSet, pageTtlFor } from "./reader/page-cache";
import { readWebTargets } from "./reader/read";
import { runWebSearch } from "./search";
import { loadWebResearchSettings, saveWebResearchSettings } from "./settings";
import { allocateSourceIds, markSourceRead, markSourcesCited, resolveSourceTargets } from "./sources";
import { providerHealth, recordProviderOutcome } from "./stats";
import { type FakeWeb, startFakeWeb, webTestEnv } from "./testing";
import type { WebSearchScope } from "./types";

const org = randomUUID(),
  other = randomUUID(),
  user = randomUUID();
const task: WebSearchScope = { kind: "task", key: randomUUID() };
const article = { url: "https://www.example.org/guide", title: "Guide", provider: "wikipedia" as const };
let server: TestDatabase;
let redis: TestRedis;
let fake: FakeWeb;
let bus: RedisBus;
let db: TenantDb;
const tx = <T>(f: (t: Tx) => Promise<T>, organizationId = org) => db.withTenant({ organizationId }, f);
beforeAll(async () => {
  [server, redis] = await startAllOrNone([startTestDatabase(), startTestRedis()]);
  const admin = new pg.Client({ connectionString: server.superuserUrl });
  await admin.connect();
  try {
    await admin.query(
      "insert into auth.organization (id,name,slug) values ($1,'first','first'),($2,'second','second')",
      [org, other],
    );
    await admin.query("insert into auth.user(id,name,email) values($1,'Owner','owner@example.test')", [user]);
  } finally {
    await admin.end();
  }
  db = createTenantDb(server.appUrl, { max: 6 });
  bus = await RedisBus.connect(redis.getConnectionUrl());
  fake = await startFakeWeb();
});
afterAll(async () => {
  await fake?.close();
  await bus?.close();
  await db?.close();
  await redis?.stop();
  await server?.stop();
});
it("allocates scoped source ids once per normalized URL under concurrent claims and refuses cross-scope access", async () => {
  const first = await tx((t) =>
    allocateSourceIds(t, task, [article, { ...article, url: `${article.url}?utm_source=a` }]),
  );
  expect(first.map((row) => row.n)).toEqual([1, 1]);
  const more = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      tx((t) => allocateSourceIds(t, task, [{ ...article, url: `https://news.test/${i}` }, article])),
    ),
  );
  expect(new Set(more.map((rows) => rows[0]?.n))).toHaveLength(6);
  expect(more.every((rows) => rows[1]?.n === 1)).toBe(true);
  expect((await tx((t) => resolveSourceTargets(t, task, ["S1"])))[0]?.title).toBe("Guide");
  for (const scope of [
    { ...task, key: randomUUID() },
    { kind: "turn" as const, key: task.key },
  ])
    await expect(tx((t) => resolveSourceTargets(t, scope, ["S1"]))).rejects.toMatchObject({
      code: "unknown_source",
    });
  await expect(tx((t) => resolveSourceTargets(t, task, ["S1"]), other)).rejects.toMatchObject({
    code: "unknown_source",
  });
  await expect(
    tx((t) => resolveSourceTargets(t, task, ["https://fresh.example/doc", "S8"])),
  ).rejects.toMatchObject({ code: "unknown_source" });
});
it("keeps seven-day provider and engine counts and read and cited hits scoped and idempotent", async () => {
  const core = { db };
  await recordProviderOutcome(core, org, "wikipedia", "answered");
  await recordProviderOutcome(core, org, "searxng", "blocked", "bing");
  await tx(async (t) => {
    await t.execute(
      sql`insert into app.web_provider_stats(organization_id,day,provider,calls,errors) values (${org},current_date-7,'wikipedia',99,99)`,
    );
    for (let i = 0; i < 2; i++) {
      await markSourceRead(t, task, 1, "read");
      await markSourcesCited(t, task, [1, 1]);
    }
  });
  const stats = await tx((t) => providerHealth(t));
  expect(stats.find((s) => s.provider === "wikipedia")).toMatchObject({
    calls: 1,
    answered: 1,
    readHits: 1,
    citedHits: 1,
  });
  expect(stats.find((s) => s.engine === "bing")).toMatchObject({ blocked: 1 });
  expect(await tx((t) => providerHealth(t), other)).toEqual([]);
});
it("stores cache rows per organization and caps UTF-8 output", async () => {
  const page = {
    url: article.url,
    finalUrl: article.url,
    host: "example.org",
    title: "Guide",
    text: "é".repeat(300000),
    contentType: "text/plain",
    outcome: "read" as const,
  };
  await tx((t) => pageCacheSet(t, page));
  expect(await tx((t) => pageCacheGet(t, page.url), other)).toBeNull();
  const cached = await tx((t) => pageCacheGet(t, page.url));
  expect(Buffer.byteLength(cached?.text ?? "")).toBe(400000);
  expect(Date.parse(cached?.expiresAt ?? "") - Date.parse(cached?.fetchedAt ?? "")).toBe(86400000);
  expect(pageTtlFor("developer.mozilla.org")).toBe(7);
  expect(pageTtlFor("foo.readthedocs.io")).toBe(7);
  expect(pageTtlFor("readthedocs.io.badhost.test")).toBe(1);
});
it("honors organization settings and rejects a stale update", async () => {
  const env = webTestEnv(fake);
  const before = await tx((t) => loadWebResearchSettings(t));
  expect(before).toMatchObject({ firstEngine: "duckduckgo", disabledProviders: [], version: 1 });
  const update = () =>
    tx((t) => saveWebResearchSettings(t, env, { version: 1, firstEngine: "searxng" }, user));
  expect(await update()).toMatchObject({ firstEngine: "searxng", version: 2 });
  await expect(update()).rejects.toMatchObject({ statusCode: 409 });
  expect(await tx((t) => loadWebResearchSettings(t), other)).toEqual(before);
});
it("uses real local providers once per query, remints per scope and reuses ids even after the result lease expires", async () => {
  const core = { env: webTestEnv(fake), db, bus };
  const input = {
    orgId: org,
    scope: { kind: "task" as const, key: randomUUID() },
    queries: ["¿Quién fue Clara Campoamor?", "¿QUIÉN fue   Clara Campoamor?"],
  };
  const start = fake.requests.length;
  const result = await runWebSearch(core, input);
  expect(result.results[0]).toMatchObject({ sourceId: "S1", provider: "wikipedia" });
  expect(result.block).toContain("already searched");
  expect(fake.requests.length).toBe(start + 1);
  const scope = { ...input.scope, key: randomUUID() };
  await tx((t) => allocateSourceIds(t, scope, [article]));
  expect((await runWebSearch(core, { ...input, scope })).results[0]?.sourceId).toBe("S2");
  expect(fake.requests.length).toBe(start + 1);
  const keys = await bus.pub.keys(`web:results:${org}:*`);
  for (const key of keys) await bus.pub.expire(key, 0);
  const expired = await runWebSearch(core, input);
  expect(expired.results[0]).toMatchObject({ sourceId: "S1", snippet: "" });
  expect(expired.block).toContain("already searched");
  expect(fake.requests.length).toBe(start + 1);
  await runWebSearch(core, { ...input, orgId: other });
  expect(fake.requests.length).toBe(start + 2);
});
it("reads an allocated id only within the scope, serves fresh cache hits, honors robots and isolates organizations", async () => {
  const core = { env: webTestEnv(fake), db, bus };
  const scope = { kind: "turn" as const, key: randomUUID() };
  const options = { scope, respectRobots: false };
  const first = { orgId: org, targets: [fake.page("doc.md")] };
  const before = fake.requests.length;
  const result = await readWebTargets(core, first, options);
  expect(result.pages[0]).toMatchObject({ sourceId: "S1", outcome: "read" });
  expect(result.block).toContain("Offline project handbook");
  expect((await readWebTargets(core, { ...first, targets: ["S1"] }, options)).pages[0]?.outcome).toBe("read");
  expect(fake.requests.length).toBe(before + 1);
  await expect(readWebTargets(core, { orgId: other, targets: ["S1"] }, options)).rejects.toMatchObject({
    code: "unknown_source",
  });
  await readWebTargets(core, { ...first, orgId: other }, options);
  expect(fake.requests.length).toBe(before + 2);
  const restricted = { orgId: org, targets: [fake.page("robots-disallow/")] };
  expect((await readWebTargets(core, restricted, options)).pages[0]?.outcome).toBe("read");
  expect(
    (await readWebTargets(core, restricted, { ...options, respectRobots: true })).pages[0]?.outcome,
  ).toBe("disallowed_by_robots");
});

it("reads GitHub history through the API on an unattended turn and keeps the refused page unread", async () => {
  const core = { env: webTestEnv(fake), db, bus };
  const origin = createHash("sha256").update("https://github.com").digest("hex");
  await bus.pub.set(`web:robots:${org}:${origin}`, "User-agent: *\nDisallow: /*/*/commits/\n");
  const options = { scope: { kind: "turn" as const, key: randomUUID() }, respectRobots: true };
  const read = async (url: string) =>
    (await readWebTargets(core, { orgId: org, targets: [url] }, options)).pages[0];
  expect((await read("https://github.com/ocw/project/commits/main"))?.outcome).toBe("read");
  expect((await read("https://github.com/ocw/project/commits/main/src"))?.outcome).toBe(
    "disallowed_by_robots",
  );
  const before = fake.requests.length;
  expect((await read("https://github.com/ocw/project/commits/main"))?.outcome).toBe("read");
  expect(fake.requests.length).toBe(before + 1);
  // When the API has no answer, the page itself stays refused.
  expect((await read("https://github.com/ocw/private/commits/main"))?.outcome).toBe("disallowed_by_robots");
});

it("ranks twelve passages across two reads of six hosts without fetching past targets again", async () => {
  const env = webTestEnv(fake);
  const core = { env, db, bus };
  const targets = ["a", "b", "c", "d", "e", "f"].map((prefix) => {
    const host = `${prefix}.search.test`;
    env.OCW_EGRESS_TEST_HOSTS.set(host, "127.0.0.1");
    env.OCW_WEB_TEST_HTTP_HOSTS.add(host);
    return fake.page("doc.md").replace("127.0.0.1", host);
  });
  const scope = { kind: "task" as const, key: randomUUID() };
  const read = (urls: string[], question = "How do we release?") =>
    readWebTargets(core, { orgId: org, targets: urls, question }, { scope, respectRobots: false });
  const start = fake.requests.length;
  const first = await read(targets.slice(0, 3));
  expect(first.pages.map((p) => p.passages)).toEqual([2, 2, 2]);
  const all = await read(targets.slice(3));
  expect(all.block.match(/\[S\d+\]/gu)).toHaveLength(12);
  expect(all.morePassages).toBe(6);
  expect(fake.requests.length - start).toBe(6);
  const unrelated = await read(["S1"], "Who reviews this?");
  expect(unrelated.block).not.toContain("[S2]");
});
it("labels archived copies, returns a browser requirement and never shares a live browser snapshot", async () => {
  const core = { env: webTestEnv(fake), db, bus };
  const scope = { kind: "turn" as const, key: randomUUID() };
  const options = { scope, respectRobots: false };
  const archived = { orgId: org, targets: [fake.page("blocked-403")] };
  const result = await readWebTargets(core, archived, options);
  expect(result.pages[0]?.outcome).toBe("archived");
  expect(result.block).toContain("archived copy of ");
  expect((await readWebTargets(core, archived, options)).pages).toEqual(result.pages);
  const input = { orgId: org, targets: [fake.page("js-only.html")] };
  const snapshot = await readWebTargets(core, input, {
    ...options,
    browserFallback: async () => ({ title: "Only this turn", text: "Private snapshot" }),
  });
  expect(snapshot.block).toContain("Private snapshot");
  const noBrowser = await readWebTargets(core, input, { ...options, scope: { ...scope, key: randomUUID() } });
  expect(noBrowser.pages[0]?.outcome).toBe("needs_browser");
  expect(noBrowser.block).not.toContain("Private snapshot");
});
it("refuses to turn off the only usable provider and rejects web calls on an air-gapped server", async () => {
  const env = webTestEnv(fake);
  env.OCW_WEB_DIRECT_SOURCES = "off";
  await expect(
    tx((t) =>
      saveWebResearchSettings(t, env, { version: 2, providers: { duckduckgo: false, searxng: false } }, user),
    ),
  ).rejects.toMatchObject({ code: "last_provider" });
  env.OCW_WEB_RESEARCH = "off";
  const core = { env, db, bus };
  const start = fake.requests.length;
  await expect(runWebSearch(core, { orgId: org, scope: task, queries: ["place"] })).rejects.toMatchObject({
    code: "web_research_off",
  });
  await expect(
    readWebTargets(core, { orgId: org, targets: ["S1"] }, { scope: task, respectRobots: false }),
  ).rejects.toMatchObject({ code: "web_research_off" });
  expect(fake.requests.length).toBe(start);
});
