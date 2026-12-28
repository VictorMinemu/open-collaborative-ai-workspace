import { afterAll, beforeAll, expect, it } from "vitest";
import { RedisBus } from "../../../lib/redis";
import { startTestRedis, type TestRedis } from "../../../testing-redis";
import { type FakeWeb, startFakeWeb, webTestEnv } from "../testing";
import { readSpecial, specialRoute } from "./special";
import { waybackFallback } from "./wayback";

let redis: TestRedis;
let bus: RedisBus;
let fake: FakeWeb;
beforeAll(async () => {
  redis = await startTestRedis();
  bus = await RedisBus.connect(redis.getConnectionUrl());
  fake = await startFakeWeb();
});
afterAll(async () => {
  await fake?.close();
  await bus?.close();
  await redis?.stop();
});
it.each([
  ["https://github.com/ocw/project", "Offline project handbook", "/src/github/repos/ocw/project/readme"],
  [
    "https://github.com/ocw/project/blob/main/path/README.md",
    "Offline project handbook",
    "/src/github_raw/ocw/project/main/path/README.md",
  ],
  [
    "https://github.com/ocw/project/issues/15",
    "Release checklist",
    "/src/github/repos/ocw/project/issues/15",
  ],
  ["https://github.com/ocw/project/pull/15", "Release checklist", "/src/github/repos/ocw/project/issues/15"],
  ["https://x.com/example/status/1", "new library catalogue", "/src/x_oembed/oembed"],
] as const)("reads %s using the fixed provider", async (url, expected, path) => {
  const page = await readSpecial({ env: webTestEnv(fake), bus }, url);
  expect(page?.text.toLowerCase()).toContain(expected.toLowerCase());
  expect(fake.requests.at(-1)?.path).toEqual(path);
});
it("reads the commit history from the API without authors' email addresses", async () => {
  const page = await readSpecial(
    { env: webTestEnv(fake), bus },
    "https://github.com/ocw/project/commits/main",
  );
  expect(page?.text).toBe(
    "- 1a2b3c4d5e 2026-12-26T18:00:00Z Ana Ruiz: fix(api): keep the queue order\n- 9f8e7d6c5b docs: add the handbook",
  );
  expect(fake.requests.at(-1)?.path).toMatch(/^\/src\/github\/repos\/ocw\/project\/commits/);
});
it("does not turn arbitrary links or encoded path traversal into provider requests", () => {
  for (const url of [
    "https://github.com.invalid/o/r",
    "https://github.com/o/r/blob/%2fprivate/test",
    "https://x.com/q/search",
    "https://x.com.example/p/status/1",
    "https://x.com/a/status/a",
    "https://github.com/ocw/project/actions",
  ])
    expect(specialRoute(url)).toBeNull();
});
it("labels the closest raw snapshot, or returns nothing when there is none", async () => {
  const core = { env: webTestEnv(fake), bus };
  const page = await waybackFallback(core, fake.page("blocked-403"));
  expect(page?.archivedAt.toISOString()).toBe("2024-01-02T12:00:00.000Z");
  expect(page?.text).toContain("1931");
  expect(fake.requests.at(-1)?.path).toContain("/web/20240102120000id_/");
  expect(await waybackFallback(core, fake.page("challenge.html"))).toBeNull();
});
it("never sends signed URL tokens to archive lookup", async () => {
  const before = fake.requests.length;
  expect(
    await waybackFallback({ env: webTestEnv(fake), bus }, `${fake.page("blocked-403")}?access_token=canary`),
  ).toBeNull();
  expect(fake.requests).toHaveLength(before);
});
