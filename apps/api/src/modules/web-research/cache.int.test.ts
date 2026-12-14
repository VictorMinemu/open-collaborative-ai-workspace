import { randomUUID } from "node:crypto";
import { RedisContainer } from "@testcontainers/redis";
import { expect, it } from "vitest";
import { RedisBus } from "../../lib/redis";
import {
  lastQuery,
  lookupSearch,
  readHistory,
  rememberRead,
  rememberSearch,
  searchCacheGet,
  searchCacheKey,
  searchCacheSet,
} from "./cache";

const scope = { kind: "task" as const, key: randomUUID() };
const meta = { kind: "quick_fact" as const, language: "es" as const, version: 2 };
const query = "Obras de Galdós";
it("separates tenants, settings, queries, scopes and minutes 11 through 15 without preserving snippets", async () => {
  const container = await new RedisContainer("redis:8").start();
  const bus = await RedisBus.connect(container.getConnectionUrl());
  try {
    const redis = bus.pub;
    const key = searchCacheKey("a", query, meta);
    expect(key).toBe(searchCacheKey("a", "OBRAS   de galdos", meta));
    expect(key).not.toContain(query);
    const item = {
      provider: "wikipedia" as const,
      title: "Publication",
      url: "https://example.org/article",
      host: "example.org",
      snippet: "short_lived_snippet",
    };
    const result = {
      providers: [{ provider: "wikipedia" as const, outcome: "answered" as const }],
      results: [item],
    };
    await searchCacheSet(redis, key, result);
    expect(await searchCacheGet(redis, key)).toEqual(result);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(600);
    expect(await searchCacheGet(redis, searchCacheKey("b", query, meta))).toBeNull();
    expect(await searchCacheGet(redis, searchCacheKey("a", query, { ...meta, version: 3 }))).toBeNull();
    const ids = ["S1", "S4"];
    await rememberSearch(redis, "a", scope, key, query, ids, result.providers);
    expect(await lastQuery(redis, "a", scope)).toBe(query);
    expect(await lastQuery(redis, "b", scope)).toBeNull();
    expect(await lookupSearch(redis, "a", { ...scope, key: randomUUID() }, key)).toBeNull();
    // Advance this result past its 10-minute retention, while a deep task can still be active.
    await redis.expire(key, 0);
    expect(await searchCacheGet(redis, key)).toBeNull();
    expect(await lookupSearch(redis, "a", scope, key)).toEqual({ ids, providers: result.providers });
    for (const k of await redis.keys("web:*")) {
      expect(k).not.toContain(query);
      expect(await redis.get(k)).not.toContain(item.snippet);
      if ((await redis.ttl(k)) > 600) expect(await redis.get(k)).not.toContain(query);
    }
    await rememberRead(redis, "a", scope, query, ["S1", "S2"]);
    await rememberRead(redis, "a", scope, query, ["S1", "S3"]);
    expect((await readHistory(redis, "a", scope, query)).sort()).toEqual(["S1", "S2", "S3"]);
    expect(await readHistory(redis, "a", scope, "other")).toEqual([]);
    expect(await readHistory(redis, "b", scope, query)).toEqual([]);
  } finally {
    await bus.close();
    await container.stop();
  }
});
