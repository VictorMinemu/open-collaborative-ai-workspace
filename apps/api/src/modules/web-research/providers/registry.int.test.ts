import { WEB_PROVIDER_IDS } from "@ocw/contracts";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisBus } from "../../../lib/redis";
import { type FakeWeb, startFakeWeb, webTestEnv } from "../testing";
import { providers } from "./registry";

describe("real egress into local fixtures", () => {
  let server: StartedRedisContainer;
  let bus: RedisBus;
  let fake: FakeWeb;
  beforeAll(async () => {
    server = await new RedisContainer("redis:8").start();
    bus = await RedisBus.connect(server.getConnectionUrl());
    fake = await startFakeWeb();
  });
  afterAll(async () => {
    await fake?.close();
    await bus?.close();
    await server?.stop();
  });
  it.each(WEB_PROVIDER_IDS)("reads only the %s endpoint and gets a normalized answer", async (id) => {
    const provider = providers[id];
    const from = fake.requests.length;
    const output = await provider.search({ env: webTestEnv(fake), bus }, "Clara Campoamor", {
      language: "es",
      kind: provider.kinds[0] ?? "general",
    });
    expect(output.outcome).toBe("answered");
    expect(output.results[0]).toMatchObject({
      url: expect.stringMatching(/^https?:/u),
      title: expect.any(String),
      snippet: expect.any(String),
    });
    expect(fake.requests.slice(from).every((req) => req.path.startsWith(`/src/${id}/`))).toBe(true);
    expect(fake.requests.length).toBeGreaterThan(from);
  });
  it("reports 429 and DDG challenges without retries, disables the direct layer without a call", async () => {
    const env = webTestEnv(fake);
    const opts = { language: "es", kind: "general" } as const;
    const before = fake.requests.length;
    expect(await providers.wikipedia.search({ env, bus }, "zqblocked", opts)).toMatchObject({
      outcome: "blocked",
      retryAfterMs: 900000,
    });
    expect(await providers.duckduckgo.search({ env, bus }, "zqblocked", opts)).toMatchObject({
      outcome: "blocked",
    });
    expect(
      await providers.wikipedia.search({ env: { ...env, OCW_WEB_DIRECT_SOURCES: "off" }, bus }, "term", opts),
    ).toMatchObject({ outcome: "off" });
    expect(fake.requests).toHaveLength(before + 2);
  });
});
