import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisBus } from "../../lib/redis";
import {
  cooldownUntil,
  dailyBudgetLeft,
  recordProviderLimit,
  setCooldown,
  takeProviderToken,
} from "./limits";

describe("public provider quotas on Redis", () => {
  let server: StartedRedisContainer;
  let bus: RedisBus;
  beforeAll(async () => {
    server = await new RedisContainer("redis:8").start();
    bus = await RedisBus.connect(server.getConnectionUrl());
  });
  afterAll(async () => {
    await bus?.close();
    await server?.stop();
  });
  it("atomically limits an installation across callers and enforces UTC daily budgets", async () => {
    const rate = { perSecond: 2, dailyBudget: 3 };
    const results = await Promise.all(
      Array.from({ length: 9 }, () => takeProviderToken(bus.pub, "github", rate)),
    );
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(await dailyBudgetLeft(bus.pub, "github", 3)).toBe(1);
    expect(await takeProviderToken(bus.pub, "github", { dailyBudget: 3 })).not.toBeNull();
    expect(await takeProviderToken(bus.pub, "github", { dailyBudget: 3 })).toBeNull();
  });
  it("leases concurrency per request and never releases another caller's permit", async () => {
    const enter = () => takeProviderToken(bus.pub, "crossref", { concurrent: 1 });
    const first = await enter();
    expect(first).not.toBeNull();
    expect(await enter()).toBeNull();
    await first?.();
    const second = await enter();
    expect(second).not.toBeNull();
    await first?.();
    expect(await enter()).toBeNull();
    await second?.();
  });
  it("rests only the affected org and provider without shortening a longer timeout", async () => {
    const start = Date.now();
    await setCooldown(bus.pub, "tenant-a", "boe", "blocked");
    await setCooldown(bus.pub, "tenant-a", "boe", "error");
    await setCooldown(bus.pub, "tenant-a", "github", "timeout");
    await setCooldown(bus.pub, "tenant-b", "github", "blocked", 4000);
    const until = async (org: string, id: "boe" | "github") => (await cooldownUntil(bus.pub, org, id)) ?? 0;
    expect(await until("tenant-a", "boe")).toBeGreaterThanOrEqual(start + 900000);
    expect(await until("tenant-b", "boe")).toBe(0);
    expect(await until("tenant-a", "github")).toBeGreaterThanOrEqual(start + 300000);
    expect(await until("tenant-b", "github")).toBeLessThanOrEqual(Date.now() + 4000);
  });
});

describe("provider-declared backoff", () => {
  it("backs off across tenants and accounts for the smallest remote quota", async () => {
    const server = await new RedisContainer("redis:8").start();
    const bus = await RedisBus.connect(server.getConnectionUrl());
    try {
      await recordProviderLimit(bus.pub, "stackexchange", 300, 8, 7000);
      expect(await dailyBudgetLeft(bus.pub, "stackexchange", 300)).toBe(8);
      await recordProviderLimit(bus.pub, "stackexchange", 300, 25, 1000);
      expect(await dailyBudgetLeft(bus.pub, "stackexchange", 300)).toBe(8);
      expect(await takeProviderToken(bus.pub, "stackexchange", { dailyBudget: 300 })).toBeNull();
    } finally {
      await bus.close();
      await server.stop();
    }
  });
});
