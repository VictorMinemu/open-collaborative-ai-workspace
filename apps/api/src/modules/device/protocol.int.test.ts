import { randomUUID } from "node:crypto";
import {
  DeviceToServerFrame as ContractDeviceFrame,
  ServerToDeviceFrame as ContractServerFrame,
  DeviceList,
  Id,
  WorkSessionDetail,
} from "@ocw/contracts";
import { DEVICE_LINK_PROTOCOL_VERSION, DeviceToServerFrame, ServerToDeviceFrame } from "@ocw/protocol";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let admin: TestClient;

beforeAll(async () => {
  stack = await startTestStack();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Workspace administrator",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Protocol fixtures",
  });
  expect(setup.status).toBe(200);
  ({ client: owner } = await invite(stack, admin, "owner@example.test", "Device owner", "developer"));
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

async function deviceView(deviceId: string) {
  const response = await owner.request("GET", "/api/v1/devices");
  expect(response.status).toBe(200);
  return DeviceList.parse(response.body).devices.find((device) => device.id === deviceId);
}

function hello() {
  return DeviceToServerFrame.parse({
    type: "hello",
    protocolVersion: DEVICE_LINK_PROTOCOL_VERSION,
    device: { name: "Protocol peer", platform: "darwin", daemonVersion: "0.0.0-test" },
    runtimes: [{ id: "codex", installed: true, version: "0.160.0", loggedIn: false }],
  });
}

function closeCode(device: FakeDevice) {
  return new Promise<number>((resolve) => device.ws.once("close", resolve));
}

async function heartbeat(device: FakeDevice) {
  device.send(DeviceToServerFrame.parse({ type: "heartbeat" }));
  // The marker follows the heartbeat in the ordered stream. An error must fail this check.
  const requestId = randomUUID();
  device.send(DeviceToServerFrame.parse({ type: "drain", requestId }));
  const reply = await device.next((f) => f.type === "drain.ack" || f.type === "error");
  expect(ServerToDeviceFrame.parse(reply)).toEqual({ type: "drain.ack", requestId });
}

it("shares both wire validators and disconnects a developer's paired device on owner revocation", async () => {
  expect(DeviceToServerFrame).toBe(ContractDeviceFrame);
  expect(ServerToDeviceFrame).toBe(ContractServerFrame);
  const { deviceId, token } = await pairDevice(stack, owner, "Protocol peer");
  const jwt = await FakeDevice.exchange(stack.baseUrl, token);
  const device = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    device.send(hello());
    const welcome = await device.next((f) => f.type === "welcome" || f.type === "error");
    expect(ServerToDeviceFrame.parse(welcome)).toMatchObject({ type: "welcome", deviceId, drain: 1 });
    await heartbeat(device);
    expect(await deviceView(deviceId)).toMatchObject({ status: "online", lastSeenAt: expect.any(String) });

    const closed = closeCode(device);
    expect((await owner.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
    expect(await closed).toBe(4403);
    expect(await deviceView(deviceId)).toBeUndefined();
    await expect(FakeDevice.open(stack.baseUrl, jwt).then((peer) => peer.close())).rejects.toThrow(
      "HTTP 401",
    );
    await expect(FakeDevice.exchange(stack.baseUrl, token).then(() => undefined)).rejects.toThrow("HTTP 401");
  } finally {
    await device.close();
  }
});

it("refuses an unsupported version without publishing the device online", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Offline peer");
  const device = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    const before = await deviceView(deviceId);
    expect(before?.status).toBe("offline");
    const closed = closeCode(device);
    device.send({ ...hello(), protocolVersion: DEVICE_LINK_PROTOCOL_VERSION + 1 });
    expect(await closed).toBe(4426);
    expect(device.frames).toMatchObject([{ type: "error", code: "protocol_version" }]);
    expect(await deviceView(deviceId)).toEqual(before);
  } finally {
    await device.close();
  }
});

it("keeps the live link when a rejected peer has already queued a valid hello", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Current peer");
  const active = await FakeDevice.connect(stack.baseUrl, token);
  try {
    await heartbeat(active);
    const peer = await FakeDevice.openPaired(stack.baseUrl, token);
    try {
      const closed = closeCode(peer);
      peer.send({ ...hello(), protocolVersion: DEVICE_LINK_PROTOCOL_VERSION + 1 });
      peer.send(hello());
      expect(await closed).toBe(4426);
      expect(peer.frames).toMatchObject([{ type: "error", code: "protocol_version" }]);
      expect(await deviceView(deviceId)).toMatchObject({ status: "online" });
      expect(active.closed).toBe(false);
      await heartbeat(active);
    } finally {
      await peer.close();
    }
  } finally {
    await active.close();
  }
});

it("closes a duplicate hello without accepting a second handshake", async () => {
  const { token } = await pairDevice(stack, admin, "Duplicate peer");
  const device = await FakeDevice.connect(stack.baseUrl, token);
  try {
    await heartbeat(device);
    const closed = closeCode(device);
    device.send(hello());
    expect(await closed).toBe(4426);
    expect(device.frames.some((f) => f.type === "welcome")).toBe(false);
  } finally {
    await device.close();
  }
});

it("accepts pre-extension frames over device authentication and closes normally without a marker", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Legacy peer");
  const userJwt = await owner.token();
  await expect(FakeDevice.open(stack.baseUrl, userJwt).then((peer) => peer.close())).rejects.toThrow(
    "HTTP 401",
  );
  const legacy = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    // This peer predates inventory, capabilities, per-event sequence numbers and ordered shutdown.
    legacy.send({
      type: "hello",
      protocolVersion: 1,
      device: { name: "Legacy peer", platform: "darwin" },
      runtimes: [{ id: "claude-code", installed: true, version: null, loggedIn: true }],
    });
    const welcome = ServerToDeviceFrame.parse(await legacy.next(() => true));
    expect(welcome).toMatchObject({ type: "welcome", deviceId });
    legacy.send({ type: "heartbeat" });
    legacy.send({
      type: "projects.sync",
      projects: [{ localId: "legacy", name: "Legacy project", gitRemote: null, defaultBranch: "main" }],
    });
    const sync = ServerToDeviceFrame.parse(
      await legacy.next((f) => f.type === "projects.ack" || f.type === "error"),
    );
    if (sync.type !== "projects.ack" || !sync.projects[0]) throw new Error("Missing project acknowledgement");
    const created = await owner.request("POST", "/api/v1/work-sessions", {
      projectId: sync.projects[0].projectId,
    });
    expect(created.status).toBe(200);
    const sessionId = Id.parse(created.body?.id);
    const start = ServerToDeviceFrame.parse(
      await legacy.next((f) => f.type === "command" || f.type === "error"),
    );
    if (start.type !== "command") throw new Error("Missing start command");
    expect(start).toMatchObject({ kind: "session.start", sessionId });
    legacy.send({ type: "ack", commandId: start.id });
    legacy.send({ type: "event", sessionId, event: { type: "session.started", runtime: "claude-code" } });
    legacy.send({ type: "event", sessionId, event: { type: "session.state", status: "idle" } });
    await eventually(async () => {
      const response = await owner.request("GET", `/api/v1/work-sessions/${sessionId}`);
      return WorkSessionDetail.parse(response.body).session.status === "idle";
    });
    const closed = closeCode(legacy);
    legacy.ws.close(1000);
    expect(await closed).toBe(1000);
  } finally {
    await legacy.close();
  }

  const fresh = await FakeDevice.connect(stack.baseUrl, token);
  try {
    await heartbeat(fresh);
    expect(await deviceView(deviceId)).toMatchObject({ status: "online" });
  } finally {
    await fresh.close();
  }
});

it("keeps the active link through invalid handshakes and lets a valid replacement survive the stale close", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Reconnect");
  const active = await FakeDevice.connect(stack.baseUrl, token);
  try {
    for (const invalid of [
      { ...hello(), protocolVersion: "1" },
      { type: "welcome", deviceId, organizationId: randomUUID() },
      { type: "heartbeat" },
    ]) {
      const rejected = await FakeDevice.openPaired(stack.baseUrl, token);
      try {
        const closed = closeCode(rejected);
        rejected.send(invalid);
        expect(await closed).toBe(4426);
        await heartbeat(active);
      } finally {
        await rejected.close();
      }
    }
    const replacement = await FakeDevice.openPaired(stack.baseUrl, token);
    try {
      const replaced = closeCode(active);
      replacement.send(hello());
      const welcome = ServerToDeviceFrame.parse(await replacement.next(() => true));
      expect(welcome).toMatchObject({ type: "welcome", deviceId, drain: 1 });
      expect(await replaced).toBe(4409);
      await heartbeat(replacement);
      expect(await deviceView(deviceId)).toMatchObject({ status: "online", daemonVersion: "0.0.0-test" });
    } finally {
      await replacement.close();
    }
  } finally {
    await active.close();
  }
});
