import type { TestProject } from "vitest/node";
import { SHARED_REDIS_KEY, startSharedTestRedis } from "../../apps/api/src/testing-redis.ts";
import {
  DEDICATED_ENV,
  SHARED_SERVERS_KEY,
  startAllOrNone,
  startSharedTestServers,
} from "../../packages/db/src/testing.ts";
import { integrationWorkers } from "./integration-workers.ts";
import { prepareServer, RECORDING_SETTINGS } from "./used-database-recorder.mjs";

/** Parses `--maxWorkers` / `--max-workers` and exact `.int.test.ts` file args from CLI argv. */
function requestedContainerCap(argv: readonly string[], configuredMax: number): number {
  let cap = configuredMax;
  const positionals: string[] = [];
  const FLAGS_WITH_VALUE = new Set([
    "--project",
    "-p",
    "--reporter",
    "--outputFile",
    "--output-file",
    "--config",
    "-c",
    "--root",
    "-r",
    "--testNamePattern",
    "-t",
    "--maxWorkers",
    "--max-workers",
    "--maxConcurrency",
    "--max-concurrency",
    "--changed",
    "--shard",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === "--maxWorkers" || a === "--max-workers") {
      const n = Number(argv[i + 1]);
      if (Number.isSafeInteger(n) && n >= 1) cap = Math.min(cap, n);
      i += 1;
      continue;
    }
    if (a.startsWith("--maxWorkers=") || a.startsWith("--max-workers=")) {
      const n = Number(a.slice(a.indexOf("=") + 1));
      if (Number.isSafeInteger(n) && n >= 1) cap = Math.min(cap, n);
      continue;
    }
    if (FLAGS_WITH_VALUE.has(a)) {
      if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    if (a === "run" && positionals.length === 0) continue;
    positionals.push(a);
  }
  // If every filter arg is a concrete `.int.test.ts` file (not a dir or glob), never start more containers than files.
  if (
    positionals.length > 0 &&
    positionals.every((p) => p.endsWith(".int.test.ts") && !/[*?[\]{}]/.test(p))
  ) {
    cap = Math.min(cap, positionals.length);
  }
  return Math.max(1, cap);
}

/**
 * One migrated PostgreSQL server and one Redis per integration worker slot, started once for the run. Each test file
 * clones the template database of its slot and empties the slot's Redis, instead of starting containers and applying
 * every migration itself. Set OCW_TEST_PG_DEDICATED=1 to give every file its own containers again.
 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  if (process.env[DEDICATED_ENV] === "1") return undefined;
  const base = integrationWorkers();
  const count = requestedContainerCap(process.argv.slice(2), base);
  const usedDir = process.env.OCW_VERIFY_USED_DIR;
  const recording = usedDir
    ? {
        settings: RECORDING_SETTINGS,
        ready: (url: string, index: number) => prepareServer(url, index === 0 ? usedDir : undefined),
      }
    : {};
  const [servers, redis] = await startAllOrNone([
    startSharedTestServers(count, recording),
    startSharedTestRedis(count),
  ]);
  const provide = project.provide as (key: string, value: string) => void;
  provide(SHARED_SERVERS_KEY, servers.env);
  provide(SHARED_REDIS_KEY, redis.env);
  return async () => {
    await Promise.all([servers.stop(), redis.stop()]);
  };
}
