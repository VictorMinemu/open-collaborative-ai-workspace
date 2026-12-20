import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { DEDICATED_ENV } from "@ocw/db/testing";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer } from "@testcontainers/redis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RedisBus } from "./lib/redis";
import { startTestStack } from "./testing";
import { startConnectorsStack } from "./testing-connectors";

/**
 * WINDOWS #213 / #225: the test stacks never leave containers running, whatever fails.
 *
 * Why Ryuk did not reap the ~200 leaked `redis:8` containers: testcontainers-node (12.1) reuses the newest running Ryuk
 * container on the host, across processes, and Ryuk prunes only once every client has disconnected from it. Parallel
 * `pnpm verify` runs in several worktrees kept at least one client connected for hours, so nothing was ever reaped.
 * That is testcontainers' design, not our configuration (no `TESTCONTAINERS_*` or `.testcontainers.properties` is set
 * here); the fix is that our stacks stop what they start themselves, in `finally`, and clean up a half-built start.
 */

const run = promisify(execFile);

/** Whether a container still runs (testcontainers removes a stopped one, so "missing" counts as stopped). */
async function running(id: string): Promise<boolean> {
  try {
    const { stdout } = await run("docker", ["inspect", "-f", "{{.State.Running}}", id]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** Records the id of every Postgres and Redis container this test starts. */
function recordStarts(): string[] {
  const ids: string[] = [];
  const pgStart = PostgreSqlContainer.prototype.start;
  vi.spyOn(PostgreSqlContainer.prototype, "start").mockImplementation(async function (
    this: PostgreSqlContainer,
  ) {
    const started = await pgStart.call(this);
    ids.push(started.getId());
    return started;
  });
  const redisStart = RedisContainer.prototype.start;
  vi.spyOn(RedisContainer.prototype, "start").mockImplementation(async function (this: RedisContainer) {
    const started = await redisStart.call(this);
    ids.push(started.getId());
    return started;
  });
  return ids;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// These tests start, fail and stop real containers: they never use the integration run's shared servers.
const dedicated = process.env[DEDICATED_ENV];
beforeAll(() => {
  process.env[DEDICATED_ENV] = "1";
});
afterAll(() => {
  if (dedicated === undefined) delete process.env[DEDICATED_ENV];
  else process.env[DEDICATED_ENV] = dedicated;
});

/** The id of a stack's dedicated database container. */
function dbId(stack: { db: { container?: { getId(): string } } }): string {
  if (!stack.db.container) throw new Error("Expected a dedicated database container");
  return stack.db.container.getId();
}

describe("TestStack (WINDOWS #213)", () => {
  // The engine can create a container and still time out while publishing its ports.
  // Throw at that boundary after a real start so we can observe cleanup independently of Ryuk.
  it.each([1, 2])(
    "retires each unpublished database before at most one replacement (%i failures)",
    async (failures) => {
      const pgStart = PostgreSqlContainer.prototype.start;
      const started: Awaited<ReturnType<typeof pgStart>>[] = [];
      const priorRunning: boolean[] = [];
      const fail = new Error(
        "Timed out after 10000ms while waiting for container ports to be bound to the host",
      );
      vi.spyOn(PostgreSqlContainer.prototype, "start").mockImplementation(async function (
        this: PostgreSqlContainer,
      ) {
        for (const prior of started) priorRunning.push(await running(prior.getId()));
        const db = await pgStart.call(this);
        started.push(db);
        if (started.length <= failures) throw fail;
        return db;
      });
      let stack: Awaited<ReturnType<typeof startTestStack>> | undefined;
      try {
        if (failures === 1) {
          stack = await startTestStack();
          expect(dbId(stack)).toBe(started[1]?.getId());
          expect(await running(dbId(stack))).toBe(true);
        } else {
          await expect(startTestStack()).rejects.toBe(fail);
        }
        expect(started.length).toBe(2);
        expect(priorRunning).toEqual([false]);
        for (const item of started.slice(0, failures)) expect(await running(item.getId())).toBe(false);
      } finally {
        await stack?.stop();
        for (const item of started) if (await running(item.getId())) await item.stop();
      }
    },
  );

  it.each([1, 2])(
    "retires an unreachable published Redis port before API startup (%i failures)",
    async (failures) => {
      const redisStart = RedisContainer.prototype.start;
      const started: Awaited<ReturnType<typeof redisStart>>[] = [];
      const priorRunning: boolean[] = [];
      const unavailable = new Set<string>();
      // Docker may report a running Redis and a mapped port that still refuses host connections.
      vi.spyOn(RedisContainer.prototype, "start").mockImplementation(async function (this: RedisContainer) {
        for (const prior of started) priorRunning.push(await running(prior.getId()));
        const redis = await redisStart.call(this);
        started.push(redis);
        if (started.length <= failures) {
          const listener = createServer().listen(0, "127.0.0.1");
          await once(listener, "listening");
          const address = listener.address();
          await new Promise<void>((resolve) => listener.close(() => resolve()));
          if (!address || typeof address === "string") throw new Error("No test port");
          vi.spyOn(redis, "getHost").mockReturnValue("127.0.0.1");
          vi.spyOn(redis, "getPort").mockReturnValue(address.port);
          unavailable.add(redis.getConnectionUrl());
        }
        return redis;
      });
      const connect = RedisBus.connect;
      vi.spyOn(RedisBus, "connect").mockImplementation(async (url) => {
        // Stop a regression before the production client enters its reconnect loop.
        if (unavailable.has(url)) throw new Error("API received an unreachable Redis endpoint");
        return connect(url);
      });
      let stack: Awaited<ReturnType<typeof startTestStack>> | undefined;
      try {
        if (failures === 1) {
          stack = await startTestStack();
          expect(stack.redis.getId()).toBe(started[1]?.getId());
          expect((await fetch(`${stack.baseUrl}/health`)).ok).toBe(true);
        } else {
          await expect(startTestStack()).rejects.toThrow(/published Redis port/);
        }
        expect(started).toHaveLength(2);
        expect(priorRunning).toEqual([false]);
        for (const item of started.slice(0, failures)) expect(await running(item.getId())).toBe(false);
      } finally {
        await stack?.stop();
        for (const item of started) if (await running(item.getId())) await item.stop();
      }
    },
  );

  it("does not retry a readiness failure or a database error", async () => {
    const failure = new Error("Timed out after 10000ms while waiting for database readiness");
    const spy = vi.spyOn(PostgreSqlContainer.prototype, "start").mockRejectedValue(failure);
    await expect(startTestStack()).rejects.toBe(failure);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("stop() stops both containers even when the app's close throws, and still reports the failure", async () => {
    const stack = await startTestStack();
    const ids = [dbId(stack), stack.redis.getId()];
    expect(await Promise.all(ids.map(running))).toEqual([true, true]);
    const close = stack.built.close;
    stack.built.close = async () => {
      await close();
      throw new Error("close failed");
    };
    await expect(stack.stop()).rejects.toThrow("close failed");
    expect(await Promise.all(ids.map(running))).toEqual([false, false]);
  });

  it("a start that fails after its containers are up stops them before it throws", async () => {
    const ids = recordStarts();
    // An invalid environment fails in loadEnv, after both containers started.
    await expect(startTestStack({ env: { OCW_ENCRYPTION_KEY: "too-short" } })).rejects.toThrow();
    // Postgres and Redis, plus any start the stack retired and replaced on a loaded engine: none left running.
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect((await Promise.all(ids.map(running))).every((up) => !up)).toBe(true);
  });
});

describe("ConnectorsStack (WINDOWS #225)", () => {
  it("stop() closes the fake MCP server even when the stack's stop throws", async () => {
    const s = await startConnectorsStack();
    const stopStack = s.stack.stop;
    s.stack.stop = async () => {
      await stopStack();
      throw new Error("stack stop failed");
    };
    await expect(s.stop()).rejects.toThrow("stack stop failed");
    await expect(fetch(`http://127.0.0.1:${s.fakePort}/`)).rejects.toThrow();
    expect(await Promise.all([dbId(s.stack), s.stack.redis.getId()].map(running))).toEqual([false, false]);
  });

  it("a start that fails after the stack is up stops its containers and restores the global fetch", async () => {
    const realFetch = globalThis.fetch;
    const ids = recordStarts();
    // The organization setup is refused with another setup token: startConnectorsStack throws after its stack started.
    await expect(
      startConnectorsStack({ env: { OCW_SETUP_TOKEN: "another-setup-token-0123456789" } }),
    ).rejects.toThrow();
    // Postgres and Redis, plus any start the stack retired and replaced on a loaded engine: none left running.
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect((await Promise.all(ids.map(running))).every((up) => !up)).toBe(true);
    expect(globalThis.fetch).toBe(realFetch);
  });
});
