import { randomUUID } from "node:crypto";
import { createTenantDb, type TenantDb } from "@ocw/db";
import { startAllOrNone, startTestDatabase, type TestDatabase } from "@ocw/db/testing";
import type { StartedRedisContainer } from "@testcontainers/redis";
import pg from "pg";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { RedisBus } from "../../../lib/redis";
import { startRedisContainer } from "../../../testing-redis";
import { runWebSearch } from "../search";
import { type FakeWeb, startFakeWeb, webTestEnv } from "../testing";

export function chainFixture() {
  const org = randomUUID(),
    other = randomUUID();
  let server: TestDatabase, redis: StartedRedisContainer, bus: RedisBus, db: TenantDb, fake: FakeWeb;
  beforeAll(async () => {
    [server, redis] = await startAllOrNone([startTestDatabase(), startRedisContainer()]);
    const admin = new pg.Client({ connectionString: server.superuserUrl });
    await admin.connect();
    try {
      await admin.query(
        "insert into auth.organization (id,name,slug) values ($1,'first','first'),($2,'second','second')",
        [org, other],
      );
    } finally {
      await admin.end();
    }
    db = createTenantDb(server.appUrl, { max: 6 });
    bus = await RedisBus.connect(redis.getConnectionUrl());
    fake = await startFakeWeb();
  });
  // Each file owns its Redis instance. Keep quota and cooldown proof independent of test order.
  beforeEach(async () => {
    const keys = await bus.pub.keys("web:*");
    if (keys.length) await bus.pub.del(keys);
  });
  function environment() {
    const env = webTestEnv(fake);
    // Simulate distinct publishers on the same loopback server. The per-host cap still applies.
    for (const [id, base] of env.OCW_WEB_TEST_ORIGINS) {
      const host = `${id.replaceAll("_", "-")}.source.test`;
      env.OCW_EGRESS_TEST_HOSTS.set(host, "127.0.0.1");
      env.OCW_WEB_TEST_HTTP_HOSTS.add(host);
      env.OCW_WEB_TEST_ORIGINS.set(id, base.replace("127.0.0.1", host));
    }
    return env;
  }
  afterAll(async () => {
    await fake?.close();
    await bus?.close();
    await db?.close();
    await redis?.stop();
    await server?.stop();
  });
  return {
    org,
    other,
    get redis() {
      return bus.pub;
    },
    paths: (provider: string) =>
      fake.requests.filter(({ path }) => path.startsWith(`/src/${provider}/`)).map(({ path }) => path),
    search: (query: string, orgId = org, interactive = false) =>
      runWebSearch(
        { env: environment(), db, bus },
        { orgId, scope: { kind: "turn", key: randomUUID() }, queries: [query], interactive },
      ),
  };
}
