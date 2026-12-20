import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import {
  connectWithProject,
  invite,
  pairDevice,
  setAudience,
  shareDevice,
  startSession,
} from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let holder: pg.Client;

beforeAll(async () => {
  stack = await startTestStack();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Runtime operator",
    email: "replay@example.test",
    password: "a-test-only-password",
    orgName: "Command replay fixtures",
  });
  expect(setup.status).toBe(200);
  holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
}, 180_000);

afterAll(async () => {
  await holder?.end();
  await stack?.stop();
});

async function barrier(peer: FakeDevice) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

async function sent(name: string) {
  const { token, deviceId } = await pairDevice(stack, owner, name);
  const { device, projectId } = await connectWithProject(stack, owner, token, { localId: "project", name });
  const sessionId = await startSession(owner, device, projectId);
  await barrier(device);
  const queued = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
    body: "Synthetic prompt",
  });
  expect(queued.status).toBe(200);
  const command = await device.command("prompt", sessionId);
  return { token, deviceId, device, sessionId, id: command.id };
}

async function result(id: string) {
  const { rows } = await holder.query(
    "select status,error,acked_at from app.device_commands where id=$1 for update",
    [id],
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function holdAcknowledgement(device: FakeDevice, id: string, blocked: (pid: number) => Promise<void>) {
  await holder.query("begin");
  try {
    // SHARE permits SELECT FOR UPDATE. The old socket must wait again at UPDATE.
    await holder.query("lock table app.device_commands in share mode");
    device.ack(id);
    const pid = await eventually(async () => {
      const { rows } =
        await holder.query(`select pid from pg_locks where relation='app.device_commands'::regclass
          and not granted and mode='RowExclusiveLock' and pg_backend_pid()=any(pg_blocking_pids(pid))`);
      return rows[0]?.pid as number | undefined;
    });

    await blocked(pid);
  } finally {
    await holder.query("rollback");
  }
}
function admit(peer: FakeDevice) {
  peer.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    device: { name: "Current peer", platform: "darwin" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
  });
}

it("commits the first acknowledgement before a competing replacement can replay the same command", async () => {
  const { device, token, sessionId, id } = await sent("First acknowledgement");
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    await holdAcknowledgement(device, id, async (pid) => {
      admit(peer);
      await eventually(async () => {
        const wait = await holder.query(
          `select exists(select 1 from pg_locks l where not l.granted and
       $1::int=any(pg_blocking_pids(l.pid)) and exists(select from pg_locks d where d.pid=l.pid and
       d.relation='app.devices'::regclass)) as waiting`,
          [pid],
        );
        return wait.rows[0].waiting;
      });
      expect(peer.pending("welcome")).toEqual([]);
      expect(device.closed).toBe(false);
    });
    expect(await peer.next(() => true)).toMatchObject({ type: "welcome", resume: 1 });
    await eventually(async () => device.closed);
    peer.send({ type: "resume", sessions: [sessionId] });
    await barrier(peer);
    expect(peer.pending("prompt")).toEqual([]);
    expect(await result(id)).toEqual({ status: "acked", error: null, acked_at: expect.any(Date) });
  } finally {
    await device.close();
    await peer.close();
  }
});

it("rolls back an acknowledgement interrupted by disconnect after the row lock, then replays the same command once", async () => {
  const { deviceId, device, token, sessionId, id } = await sent("Interrupted");
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  const completed = vi.spyOn(stack.built.deviceHub.sessionHandler!, "onCommandResult");
  try {
    await holdAcknowledgement(device, id, async () => {
      device.ws.terminate();
      await eventually(async () => !stack.built.deviceHub.isConnectedHere(deviceId));
    });
    admit(peer);
    expect(await peer.next(() => true)).toMatchObject({ type: "welcome", resume: 1 });
    expect(await result(id)).toEqual({ status: "sent", error: null, acked_at: null });
    expect(completed).not.toHaveBeenCalled();
    peer.send({ type: "resume", sessions: [sessionId] });
    expect((await peer.command("prompt", sessionId)).id).toBe(id);
    peer.ack(id, false, "synthetic failure");
    peer.ack(id);
    await barrier(peer);
    expect(await result(id)).toEqual({
      status: "failed",
      error: "synthetic failure",
      acked_at: expect.any(Date),
    });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(peer.pending("prompt")).toEqual([]);
  } finally {
    completed.mockRestore();
    await device.close();
    await peer.close();
  }
});

it("keeps the refusal and its prompt atomic across replacement, then dispatches the next author once", async () => {
  const { deviceId, device, token, sessionId, id } = await sent("Atomic refusal");
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  const handler = stack.built.deviceHub.sessionHandler!;
  const apply = handler.onCommandResult.bind(handler);
  const { promise, resolve } = Promise.withResolvers<void>();
  let entered = false;
  const completion = vi.spyOn(handler, "onCommandResult").mockImplementationOnce(async (...args) => {
    entered = true;
    await promise;
    return apply(...args);
  });
  const outcome = async () => {
    const { rows } = await holder.query(
      `select c.status as command, p.status as prompt from app.device_commands c
       join app.work_prompts p on p.id::text=c.payload->>'promptId' and p.work_session_id=c.work_session_id
       where c.id=$1`,
      [id],
    );
    return rows;
  };
  try {
    const member = await invite(stack, owner, "next-author@example.test", "Second author", "developer");
    await grantSessionActions(owner, member.userId, [G.QUEUE]);
    await shareDevice(owner, deviceId, member.userId);
    await setAudience(owner, sessionId, { kind: "people", userIds: [member.userId] });
    const next = await member.client.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
      body: "Second author's prompt",
    });
    expect(next.status).toBe(200);
    expect(next.body!.id).toBeTruthy();
    device.ack(id, false, "synthetic failure");
    await eventually(async () => entered);
    // A separate reader must not see the receipt while its session effect is pending.
    expect(await outcome()).toEqual([{ command: "sent", prompt: "dispatched" }]);
    device.ws.terminate();
    await eventually(async () => !stack.built.deviceHub.isConnectedHere(deviceId));
    resolve();
    admit(peer);
    expect(await peer.next(() => true)).toMatchObject({ type: "welcome", resume: 1 });
    expect(await outcome()).toEqual([{ command: "sent", prompt: "dispatched" }]);
    peer.send({ type: "resume", sessions: [sessionId] });
    expect((await peer.command("prompt", sessionId)).id).toBe(id);
    peer.ack(id, false, "synthetic failure");
    peer.ack(id, false, "duplicate");
    const second = await peer.command("prompt", sessionId);
    expect(second.payload.promptId).toBe(next.body!.id);
    peer.ack(second.id);
    await barrier(peer);
    expect(await outcome()).toEqual([{ command: "failed", prompt: "failed" }]);
    expect((await result(id)).error).toBe("synthetic failure");
    expect(peer.pending("prompt")).toEqual([]);
    const { rows } = await holder.query(
      "select id from app.device_commands where work_session_id=$1 and payload->>'promptId'=$2 and kind='prompt'",
      [sessionId, next.body!.id],
    );
    expect(rows).toEqual([{ id: second.id }]);
  } finally {
    resolve();
    completion.mockRestore();
    await device.close();
    await peer.close();
  }
});

it("ignores foreign and unknown acknowledgements and retains the first committed outcome", async () => {
  const { device, id } = await sent("Owned");
  const { token } = await pairDevice(stack, owner, "Other");
  const foreign = await FakeDevice.connect(stack.baseUrl, token);
  const completed = vi.spyOn(stack.built.deviceHub.sessionHandler!, "onCommandResult");
  try {
    foreign.ack(id, false, "foreign refusal");
    await barrier(foreign);
    device.ack(randomUUID());
    await barrier(device);
    expect(await result(id)).toEqual({ status: "sent", error: null, acked_at: null });
    expect(completed).not.toHaveBeenCalled();
    device.ack(id);
    await barrier(device);
    const first = await result(id);
    expect(first).toEqual({ status: "acked", error: null, acked_at: expect.any(Date) });
    device.ack(id, false, "late refusal");
    await barrier(device);
    expect(await result(id)).toEqual(first);
    expect(completed).toHaveBeenCalledTimes(1);
  } finally {
    completed.mockRestore();
    await foreign.close();
    await device.close();
  }
});
