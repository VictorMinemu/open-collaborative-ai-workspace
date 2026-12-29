import { leaseSharedServer, type SharedSet, shareServers, startAllOrNone, testPort } from "@ocw/db/testing";
import { RedisContainer } from "@testcontainers/redis";
import { createClient } from "redis";

/** Provided by the integration project's global setup: one Redis per worker slot. */
export const SHARED_REDIS_KEY = "ocwTestRedisServers";

/** What a test needs of its Redis; a started container is one. */
export interface TestRedis {
  getConnectionUrl(): string;
  getHost(): string;
  getPort(): number;
  /** The container's id; a leased Redis has none of its own and throws. */
  getId(): string;
  stop(): Promise<unknown>;
}

export const newTestRedis = async () => new RedisContainer("redis:8").withExposedPorts(await testPort(6379));
export const startRedisContainer = async () => (await newTestRedis()).start();

/** The worker slot's shared Redis, emptied; a container of its own outside the integration run's global setup. */
export async function startTestRedis(): Promise<TestRedis> {
  return (await leaseTestRedis()) ?? startRedisContainer();
}

/** Starts `count` Redis servers once per integration run; `leaseTestRedis` hands them out. */
export async function startSharedTestRedis(count: number): Promise<SharedSet> {
  return shareServers(await startAllOrNone(Array.from({ length: count }, () => startRedisContainer())));
}

/**
 * This worker slot's shared Redis as good as new, held by this process alone until `stop()`: every key, cached script
 * and function removed, and any connection a finished file left open closed. Undefined when there is none to lease.
 */
export async function leaseTestRedis(): Promise<TestRedis | undefined> {
  const lease = await leaseSharedServer(SHARED_REDIS_KEY);
  if (!lease) return undefined;
  const { host, port } = lease.server;
  const url = `redis://${host}:${port}`;
  const client = createClient({ url, socket: { reconnectStrategy: false } });
  client.on("error", () => {});
  try {
    await client.connect();
    for (const type of ["normal", "pubsub"])
      await client.sendCommand(["CLIENT", "KILL", "TYPE", type, "SKIPME", "yes"]);
    await client.sendCommand(["FLUSHALL", "SYNC"]);
    await client.sendCommand(["SCRIPT", "FLUSH", "SYNC"]);
    await client.sendCommand(["FUNCTION", "FLUSH", "SYNC"]);
    await client.close();
  } catch (err) {
    client.destroy();
    lease.release();
    throw err;
  }
  return {
    getConnectionUrl: () => url,
    getHost: () => host,
    getPort: () => port,
    getId: () => {
      throw new Error("A shared test Redis has no container of its own: set OCW_TEST_PG_DEDICATED=1");
    },
    stop: async () => lease.release(),
  };
}
