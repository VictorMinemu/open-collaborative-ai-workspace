import { RedisContainer } from "@testcontainers/redis";
import { expect, it } from "vitest";
import { RedisBus } from "../../../lib/redis";
import { startFakeWeb, webTestEnv } from "../testing";
import { fetchPage } from "./fetch";
import { robotsAllows } from "./robots";

it("honors robots per hop in scheduled reads, leaves direct reads interactive, caches one day per organization", async () => {
  const server = await new RedisContainer("redis:8").start();
  const bus = await RedisBus.connect(server.getConnectionUrl());
  const fake = await startFakeWeb();
  try {
    const core = { env: webTestEnv(fake), bus };
    const target = fake.page("robots-disallow/");
    const allowed = (url: string) => robotsAllows(core, "org-a", url);
    expect(await fetchPage(core, target, { allowed })).toMatchObject({
      ok: false,
      code: "disallowed_by_robots",
    });
    expect(await fetchPage(core, target)).toMatchObject({ ok: true });
    expect(await allowed(fake.page("doc.md"))).toBe(true);
    expect(await allowed(target)).toBe(false);
    expect(fake.requests.filter((r) => r.path === "/robots.txt")).toHaveLength(1);
    expect(await robotsAllows(core, "org-b", target)).toBe(false);
    expect(fake.requests.filter((r) => r.path === "/robots.txt")).toHaveLength(2);
    const keys = await bus.pub.keys("web:robots:*");
    expect(keys).toHaveLength(2);
    expect(await bus.pub.ttl(keys[0] ?? "")).toBeGreaterThan(86380);
  } finally {
    await fake.close();
    await bus.close();
    await server.stop();
  }
});
