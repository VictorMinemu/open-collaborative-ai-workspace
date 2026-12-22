import type { TestProject } from "vitest/node";
import { SHARED_REDIS_KEY, startSharedTestRedis } from "../../apps/api/src/testing-redis.ts";
import {
  DEDICATED_ENV,
  DISABLE_FIXTURE_TEMPLATES_KEY,
  SHARED_SERVERS_KEY,
  startAllOrNone,
  startSharedTestServers,
} from "../../packages/db/src/testing.ts";
import { integrationWorkers } from "./integration-workers.ts";

/**
 * One migrated PostgreSQL server and one Redis per integration worker slot, started once for the run. Each test file
 * clones the template database of its slot and empties the slot's Redis, instead of starting containers and applying
 * every migration itself. Set OCW_TEST_PG_DEDICATED=1 to give every file its own containers again.
 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  if (process.env[DEDICATED_ENV] === "1") return undefined;
  const base = integrationWorkers();
  const count = project.name === "integration-isolated" ? Math.min(4, base) : base;
  const [servers, redis] = await startAllOrNone([startSharedTestServers(count), startSharedTestRedis(count)]);
  const provide = project.provide as (key: string, value: string) => void;
  provide(SHARED_SERVERS_KEY, servers.env);
  provide(SHARED_REDIS_KEY, redis.env);
  if (project.name === "integration-isolated") provide(DISABLE_FIXTURE_TEMPLATES_KEY, "1");
  return async () => {
    await Promise.all([servers.stop(), redis.stop()]);
  };
}
