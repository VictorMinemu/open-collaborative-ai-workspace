import { randomUUID } from "node:crypto";
import { DeviceList } from "@ocw/contracts";
import { DeviceToServerFrame, RuntimeInfo } from "@ocw/protocol";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let member: TestClient;

beforeAll(async () => {
  stack = await startTestStack();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Device owner",
    email: "operator@example.test",
    password: "a-test-only-password",
    orgName: "Demo",
  });
  expect(setup.status).toBe(200);
  ({ client: member } = await invite(stack, owner, "observer@example.test", "Observer", "developer"));
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

// Matches the captured hello in daemon.test.ts. No account or adapter options cross the link.
const report = {
  id: "claude-code",
  installed: true,
  version: "9.9.9",
  loggedIn: true,
  steer: 1,
  capabilities: {
    supportsSteer: true,
    supportsResume: true,
    supportsImages: false,
    supportsPermissionModes: ["default", "acceptEdits", "plan"],
  },
};

async function runtimes(deviceId: string) {
  const answer = await member.request("GET", "/api/v1/devices");
  expect(answer.status).toBe(200);
  return DeviceList.parse(answer.body).devices.find((d) => d.id === deviceId)?.runtimes;
}

async function applied(device: FakeDevice) {
  const requestId = randomUUID();
  device.send({ type: "drain", requestId });
  expect(await device.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

it("shows a remote member the advertised features and refreshes them without changing legacy peers", async () => {
  const { deviceId, token } = await pairDevice(stack, owner, "Demo device");
  expect((await owner.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: true })).status).toBe(200);
  const device = await FakeDevice.openPaired(stack.baseUrl, token);
  try {
    device.send({
      type: "hello",
      protocolVersion: 1,
      device: { name: "Demo device", platform: "darwin" },
      runtimes: [report],
    });
    expect(await device.next(() => true)).toMatchObject({ type: "welcome", deviceId, drain: 1 });
    expect(await runtimes(deviceId)).toStrictEqual([report]);

    const refreshed = {
      ...report,
      steer: undefined,
      capabilities: { ...report.capabilities, supportsSteer: false, supportsImages: true },
    };
    const refresh = { type: "capabilities", catalogs: [], fullAccessOptIn: false, runtimeInfo: [refreshed] };
    device.send(refresh);
    await applied(device);
    expect(await runtimes(deviceId)).toEqual([refreshed]);
    device.capabilities([]);
    await applied(device);
    expect(await runtimes(deviceId)).toEqual([refreshed]);

    device.send({ ...refresh, runtimeInfo: [{ ...refreshed, steer: 1 }] });
    expect(await device.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
    expect(await runtimes(deviceId)).toEqual([refreshed]);

    device.maintenance({ runtimeInfo: [report] });
    await applied(device);
    expect(await runtimes(deviceId)).toStrictEqual([report]);
  } finally {
    await device.close();
  }
});

it("preserves old runtime entries and refuses mismatched steering or malformed capability fields", () => {
  const legacy = { id: "codex", installed: true, version: null, loggedIn: false };
  expect(RuntimeInfo.parse(legacy)).toStrictEqual(legacy);
  expect(RuntimeInfo.parse({ ...legacy, steer: 1 })).toStrictEqual({ ...legacy, steer: 1 });
  for (const invalid of [
    { ...report, steer: undefined },
    { ...report, installed: false },
    ...[
      { supportsSteer: false },
      { supportsImages: undefined },
      { supportsResume: "yes" },
      { supportsPermissionModes: ["plan", "plan"] },
      { supportsPermissionModes: ["other"] },
      { supportsPermissionModes: Array(6).fill("plan") },
      { workspaceMcp: true },
      { supportsAccounts: ["proxy"] },
    ].map((overrides) => ({ ...report, capabilities: { ...report.capabilities, ...overrides } })),
  ]) {
    expect(RuntimeInfo.safeParse(invalid).success).toBe(false);
    expect(
      DeviceToServerFrame.safeParse({
        type: "capabilities",
        catalogs: [],
        fullAccessOptIn: false,
        runtimeInfo: [invalid],
      }).success,
    ).toBe(false);
  }
});
