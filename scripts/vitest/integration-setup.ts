import type { TestProject } from "vitest/node";
import { DEDICATED_ENV, SHARED_SERVERS_KEY, startSharedTestServers } from "../../packages/db/src/testing.ts";
import { integrationWorkers } from "./integration-workers.ts";

/**
 * One migrated PostgreSQL server per integration worker slot, started once for the run. Each test file clones the
 * template database of its slot instead of starting a container and applying every migration itself. Set
 * OCW_TEST_PG_DEDICATED=1 to give every file its own container again.
 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  if (process.env[DEDICATED_ENV] === "1") return undefined;
  const servers = await startSharedTestServers(integrationWorkers());
  (project.provide as (key: string, value: string) => void)(SHARED_SERVERS_KEY, servers.env);
  return () => servers.stop();
}
