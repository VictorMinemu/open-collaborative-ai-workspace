import pg from "pg";
import { type BuiltApp, buildApp } from "./app";
import { startTestStack, TestClient, type TestStack, type TestStackOptions } from "./testing";
import { eventually } from "./testing-device";

interface DeviceGate {
  waitForWaiters(count?: number): Promise<void>;
  release(): Promise<void>;
}

export interface DeviceReplicas extends TestStack {
  peer: { built: BuiltApp; baseUrl: string };
  clientOnPeer(client: TestClient): TestClient;
  withLockedDevice<T>(deviceId: string, fn: (gate: DeviceGate) => Promise<T>): Promise<T>;
}

/** Block real tenant transactions on a fixture row. Include indirect waiters queued behind
 * another transaction waiting for the row. No sleep or timing assumption decides the race. */
async function withLockedDevice<T>(
  stack: TestStack,
  id: string,
  fn: (gate: DeviceGate) => Promise<T>,
): Promise<T> {
  const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
  let released = false;
  async function release() {
    if (released) return;
    await holder.query("rollback");
    released = true;
  }
  try {
    await holder.query("begin");
    const { rows } = await holder.query(
      "select pg_backend_pid() as pid from app.devices where id=$1 for update",
      [id],
    );
    if (rows.length !== 1) throw new Error("Missing fixture device");
    const pid: number = rows[0].pid;
    return await fn({
      release,
      async waitForWaiters(count = 1) {
        await eventually(async () => {
          await holder.query("select pg_stat_clear_snapshot()");
          const blocked = await holder.query(
            `with recursive waiting(pid) as (
              select $1::int
              union
              select a.pid from pg_stat_activity a join waiting w on w.pid=any(pg_blocking_pids(a.pid))
            ) select count(*)::int - 1 as n from waiting`,
            [pid],
          );
          return blocked.rows[0].n >= count;
        });
      },
    });
  } finally {
    try {
      await release();
    } finally {
      await holder.end();
    }
  }
}

/** Two independent listeners, pools and Redis clients over one isolated database and bus. */
export async function startDeviceReplicas(options: TestStackOptions = {}): Promise<DeviceReplicas> {
  const stack = await startTestStack(options);
  let second: BuiltApp | undefined;
  async function stop() {
    second?.app.server.closeAllConnections();
    try {
      await second?.close();
    } finally {
      await stack.stop();
    }
  }
  try {
    const { env: _, logStream, ...hooks } = options;
    second = await buildApp(stack.env, {
      ...hooks,
      secretStore: stack.built.core.secretStore,
      ...(logStream ? { logger: true, logStream } : { logger: false }),
    });
    const baseUrl = await second.app.listen({ host: "127.0.0.1", port: 0 });
    return {
      ...stack,
      peer: { built: second, baseUrl },
      stop,
      clientOnPeer(source) {
        const client = new TestClient(baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
        client.cookies = new Map(source.cookies);
        return client;
      },
      withLockedDevice: <T>(id: string, fn: (gate: DeviceGate) => Promise<T>) =>
        withLockedDevice(stack, id, fn),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
