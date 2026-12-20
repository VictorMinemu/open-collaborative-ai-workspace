import { randomUUID } from "node:crypto";
import { DEVICE_LINK_PROTOCOL_VERSION, DeviceList } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { connectWithProject, pairDevice, startSession } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let holder: pg.Client;

beforeAll(async () => {
  stack = await startTestStack();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Runtime operator",
    email: "shutdown@example.test",
    password: "a-test-only-password",
    orgName: "Workshop",
  });
  expect(setup.status).toBe(200);
  holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
}, 180_000);

afterAll(async () => {
  await holder?.end();
  await stack?.stop();
});

async function twoSessions(name: string) {
  const { deviceId, token } = await pairDevice(stack, owner, name);
  const { device, projectId } = await connectWithProject(stack, owner, token, { localId: "checkout", name });
  const first = await startSession(owner, device, projectId, { title: `${name} 1` });
  const second = await startSession(owner, device, projectId, { title: `${name} 2` });
  return { deviceId, token, device, first, second };
}

it("keeps serving the live socket if a rejected peer queued a second, compatible hello", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Live channel");
  const live = await FakeDevice.connect(stack.baseUrl, token);
  const checkLive = async () => {
    const requestId = randomUUID();
    live.send({ type: "heartbeat" });
    live.send({ type: "drain", requestId });
    expect(await live.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
      type: "drain.ack",
      requestId,
    });
  };
  try {
    await checkLive();
    const rejected = await FakeDevice.openPaired(stack.baseUrl, token);
    try {
      const closed = new Promise<number>((resolve) => rejected.ws.once("close", resolve));
      const hello = {
        type: "hello",
        protocolVersion: DEVICE_LINK_PROTOCOL_VERSION,
        device: { name: "Stale peer", platform: "darwin", daemonVersion: "0.0.0-test" },
        runtimes: [{ id: "codex", installed: true, version: "0.160.0", loggedIn: false }],
      };
      rejected.send({ ...hello, protocolVersion: DEVICE_LINK_PROTOCOL_VERSION + 1 });
      rejected.send(hello);
      expect(await closed).toBe(4426);
      expect(rejected.frames).toMatchObject([{ type: "error", code: "protocol_version" }]);
      const response = await owner.request("GET", "/api/v1/devices");
      expect(response.status).toBe(200);
      const view = DeviceList.parse(response.body).devices.find((row) => row.id === deviceId);
      expect(view?.status).toBe("online");
      expect(live.closed).toBe(false);
      await checkLive();
    } finally {
      await rejected.close();
    }
  } finally {
    await live.close();
  }
});

async function holdCompletion(
  { device, first, second }: Awaited<ReturnType<typeof twoSessions>>,
  requestId: string,
  whileBlocked: () => Promise<void>,
) {
  await holder.query("begin");
  try {
    const held = await holder.query("select id from app.work_sessions where id=$1 for update", [first]);
    expect(held.rowCount).toBe(1);
    device.event(first, { type: "session.state", status: "completed" });
    device.event(second, { type: "session.state", status: "completed" });
    device.send({ type: "drain", requestId });
    await eventually(async () => {
      const waiting = await holder.query(`select exists(select 1 from pg_locks where not granted
        and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`);
      return waiting.rows[0].blocked;
    });
    await whileBlocked();
  } finally {
    await holder.query("rollback");
  }
}

async function status(sessionId: string) {
  const { rows } = await holder.query("select status from app.work_sessions where id=$1", [sessionId]);
  return rows[0]?.status;
}

it("acknowledges a shutdown marker on the same socket only after both terminal events commit", async () => {
  const pair = await twoSessions("Ordered");
  const { device, first, second } = pair;
  const requestId = randomUUID();
  try {
    await holdCompletion(pair, requestId, async () => {
      expect(device.frames.some((f) => f.type === "drain.ack")).toBe(false);
      expect(await status(second)).toBe("idle");
    });
    const ack = await device.next((f) => f.type === "drain.ack" || f.type === "error");
    expect(ack).toEqual({ type: "drain.ack", requestId });
    await device.close();
    expect(await status(first)).toBe("completed");
    expect(await status(second)).toBe("completed");
  } finally {
    await device.close();
  }
});

async function freshDrain(current: FakeDevice, old: FakeDevice, previousId: string) {
  const requestId = randomUUID();
  current.send({ type: "drain", requestId });
  expect(await current.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
  expect(current.frames.some((f) => f.requestId === previousId)).toBe(false);
  expect(old.frames.some((f) => f.type === "drain.ack")).toBe(false);
}

it("discards both pending ends and the old marker if replacement won before the device lock", async () => {
  const { device, token, first, second } = await twoSessions("Replacement first");
  const requestId = randomUUID();
  const handler = stack.built.deviceHub.sessionHandler!;
  const original = handler.onEvent.bind(handler);
  let entered = false;
  let left = false;
  const gate = Promise.withResolvers<void>();
  const pause = vi.spyOn(handler, "onEvent").mockImplementationOnce(async (...args) => {
    entered = true;
    try {
      await gate.promise;
      return await original(...args);
    } finally {
      left = true;
    }
  });
  let replacement: FakeDevice | undefined;
  try {
    device.event(first, { type: "session.state", status: "completed" });
    device.event(second, { type: "session.state", status: "completed" });
    device.send({ type: "drain", requestId });
    await eventually(async () => entered);
    replacement = await FakeDevice.connect(stack.baseUrl, token, [first, second]);
    await eventually(async () => device.closed);
    gate.resolve();
    await eventually(async () => left);
    await freshDrain(replacement, device, requestId);
    expect(await status(first)).toBe("idle");
    expect(await status(second)).toBe("idle");
  } finally {
    gate.resolve();
    pause.mockRestore();
    await Promise.all([device.close(), replacement?.close()]);
  }
});

it("commits a terminal write that owns the device lock before welcoming the replacement", async () => {
  const pair = await twoSessions("Event first");
  const { device, first, second, token } = pair;
  const requestId = randomUUID();
  let replacement: Promise<FakeDevice> | undefined;
  try {
    await holdCompletion(pair, requestId, async () => {
      expect(await status(first)).toBe("idle");
      expect(await status(second)).toBe("idle");
      // The event is waiting behind our session lock. A second connection
      // must now wait for that event's device lock, before it can replace it.
      const waiting = await holder.query(`select distinct pid from pg_locks where granted and
      relation='app.devices'::regclass and mode in ('RowShareLock','RowExclusiveLock')
      and pg_backend_pid()=any(pg_blocking_pids(pid))`);
      expect(waiting.rowCount).toBe(1);
      const pid: number = waiting.rows[0].pid;
      replacement = FakeDevice.connect(stack.baseUrl, token, [second]);
      await eventually(async () => {
        const wait = await holder.query(
          `select exists(select 1 from pg_locks l where not l.granted and
       $1::int=any(pg_blocking_pids(l.pid)) and exists(select from pg_locks d where d.pid=l.pid and
       d.relation='app.devices'::regclass)) as waiting`,
          [pid],
        );
        return wait.rows[0].waiting;
      });
      expect(device.closed).toBe(false);
      expect(device.frames.some((f) => f.type === "drain.ack")).toBe(false);
    });
    if (!replacement) throw new Error("Missing replacement");
    const current = await replacement;
    await eventually(async () => device.closed);
    await freshDrain(current, device, requestId);
    expect(await status(first)).toBe("completed");
    expect(await status(second)).toBe("idle");
    const observed = await holder.query(
      `select count(*)::int as n from app.stream_events where
    stream_id='ws:' || $1::text and payload->'event'->>'type'='session.state'
    and payload->'event'->>'status'='completed'`,
      [first],
    );
    expect(observed.rows[0].n).toBe(1);
  } finally {
    await device.close();
    if (replacement) await (await replacement).close();
  }
});
