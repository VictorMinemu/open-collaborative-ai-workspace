import { randomUUID } from "node:crypto";
import {
  type DeviceProof,
  DeviceSocketChallenge,
  SocketChallengeFrame,
  SocketProofFrame,
  WORK_BROWSER_FRAME_KIND,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { sha256Hex } from "../../lib/crypto";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { pairSignedDevice, type SignedTestDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite } from "../../testing-workzone";

let stack: DeviceReplicas;
let admin: TestClient;
let secondOwner: TestClient;
let db: pg.Client;
let machine: SignedTestDevice;
let token: string;
const clients = new Set<FakeDevice>();
const messages: string[] = [];
const hello = {
  type: "hello",
  protocolVersion: 1,
  resume: 1,
  eventReceipts: 1,
  device: { name: "Socket fixture", platform: "linux" },
  runtimes: [{ id: "codex", installed: true, version: "0.160.0", loggedIn: true }],
};
const answer = (challenge: DeviceSocketChallenge, proof: DeviceProof = machine.prove(challenge)) => ({
  type: "socket.proof",
  challengeId: challenge.challengeId,
  proof,
});
const closed = (d: FakeDevice) => new Promise<number>((resolve) => d.ws.once("close", resolve));

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startDeviceReplicas({
    env: { LOG_LEVEL: "debug" },
    logStream: { write: (line) => void messages.push(line) },
  });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Socket operator",
    email: "socket@example.test",
    password: "a-test-only-password",
    orgName: "Socket fixtures",
  });
  expect(setup.status).toBe(200);
  // Use distinct approved owners so each stays within the real review limit.
  secondOwner = (await invite(stack, admin, "workstation@example.test", "Workstation owner", "developer"))
    .client;
  machine = await pairSignedDevice(stack, admin);
  token = (await stack.built.core.identity.signDeviceAccessToken(machine.claims)).token;
}, 180_000);
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients) await client.close();
  clients.clear();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  try {
    await db?.end();
  } finally {
    await stack?.stop();
  }
});

async function pending(jwt = token, url = stack.baseUrl) {
  const client = await FakeDevice.open(url, jwt);
  clients.add(client);
  await eventually(async () => client.frames.length > 0 || client.closed);
  if (client.closed) throw new Error("Socket closed before proof");
  const frame = await client.next(() => true);
  expect(frame.type).toBe("socket.challenge");
  const result = DeviceSocketChallenge.safeParse(frame.challenge);
  if (!result.success) throw new Error("Invalid socket challenge");
  return { client, challenge: result.data };
}
async function attached(url = stack.baseUrl, who = machine, jwt = token) {
  const client = await FakeDevice.openSigned(url, jwt, who);
  clients.add(client);
  client.send(hello);
  expect((await client.next(() => true)).type).toBe("welcome");
  client.send({ type: "resume", sessions: [] });
  expect((await client.next(() => true)).type).toBe("resume.ack");
  await drain(client);
  return client;
}

async function drain(client: FakeDevice) {
  const requestId = randomUUID();
  client.send({ type: "drain", requestId });
  const reply = await client.next((frame) => frame.type === "drain.ack" || frame.type === "error");
  expect(reply.type === "drain.ack" && reply.requestId === requestId).toBe(true);
}

async function row(who = machine) {
  const { rows } = await db.query("select status, current_connection_id as id from app.devices where id=$1", [
    who.claims.deviceId,
  ]);
  return rows[0];
}

it("binds a one-use proof to the verified JWT, configured origin and real upgraded connection", async () => {
  const { client, challenge } = await pending();
  const { deviceId, organizationId, generation, keyId } = machine.claims;
  expect(
    challenge.organizationId === organizationId &&
      challenge.deviceId === deviceId &&
      challenge.generation === generation &&
      challenge.fingerprint === keyId &&
      challenge.ownerUserId === machine.ownerUserId &&
      challenge.clientId === machine.clientId &&
      challenge.origin === new URL(stack.env.OCW_PUBLIC_API_URL).origin &&
      challenge.jwtDigest === sha256Hex(token),
  ).toBe(true);
  expect(challenge.expiresAt > Date.now() && challenge.expiresAt <= Date.now() + 10_000).toBe(true);
  expect(stack.built.deviceHub.isConnectedHere(deviceId)).toBe(false);
  expect((await row()).id === null).toBe(true);
  const proof = answer(challenge);
  client.send(proof);
  client.send(hello);
  expect((await client.next(() => true)).type).toBe("welcome");
  expect((await row()).id === challenge.connectionId).toBe(true);
  expect((await row()).status).toBe("offline");
  expect(client.frames.length).toBe(0);
  client.send({ type: "resume", sessions: [] });
  expect((await client.next(() => true)).type).toBe("resume.ack");
  await drain(client);
  expect((await row()).status).toBe("online");
  const done = closed(client);
  client.send(proof);
  expect(await done).toBe(4426);
  const logs = messages.join("");
  expect(
    [token, challenge.nonce, challenge.fingerprint, proof.proof.signature].some((value) =>
      logs.includes(value),
    ),
  ).toBe(false);
});

it.each([-250, 250])(
  "keeps socket negotiation within the runtime deadline at %i ms offset",
  async (offset) => {
    const issued = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(issued);
    try {
      const { client, challenge } = await pending();
      const received = issued + offset + 20;
      expect(challenge.expiresAt > received && challenge.expiresAt <= received + 10_000).toBe(true);
      client.send(answer(challenge));
      client.send(hello);
      expect((await client.next(() => true)).type).toBe("welcome");
    } finally {
      clock.mockRestore();
    }
  },
);

it("refuses a JWT alone, early input, wrong proofs and unsupported hellos without evicting a healthy link", async () => {
  const active = await attached();
  const id = (await row()).id;
  for (const attempt of [
    "hello",
    "binary",
    "other",
    "version",
    "malformed",
    "oversize",
    "wrong-origin",
    "wrong-digest",
    "unknown-challenge",
  ]) {
    const { client, challenge } = await pending();
    const done = closed(client);
    if (attempt === "binary") await client.sendBinary(new Uint8Array([1, 2, 3]));
    else if (attempt === "hello") client.send(hello);
    else if (attempt === "version") {
      client.send(answer(challenge));
      client.send({ ...hello, protocolVersion: 2 });
    } else if (attempt === "other") {
      const another = await pending();
      client.send(answer(challenge, machine.prove(another.challenge)));
      await another.client.close();
    } else if (attempt === "unknown-challenge")
      client.send({ ...answer(challenge), challengeId: randomUUID() });
    else if (attempt === "wrong-origin")
      client.send(answer({ ...challenge, origin: "https://invalid.example.test" }));
    else if (attempt === "wrong-digest")
      client.send(answer({ ...challenge, jwtDigest: sha256Hex("different") }));
    else if (attempt === "oversize") client.ws.send(" ".repeat(4096) + JSON.stringify(answer(challenge)));
    else client.send({ ...answer(challenge), extra: true });
    expect([4403, 4426].includes(await done), attempt).toBe(true);
    expect(
      client.frames.some((f) => f.type !== "error"),
      attempt,
    ).toBe(false);
    expect((await row()).id === id, attempt).toBe(true);
    await drain(active);
  }
});

it("refuses a browser origin and invalid tokens before WebSocket upgrade", async () => {
  const attempted = (jwt: string, origin?: string) =>
    new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${stack.baseUrl.replace(/^http/, "ws")}/runtime/ws`, {
        headers: { authorization: `Bearer ${jwt}`, ...(origin ? { origin } : {}) },
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("error", reject);
      ws.once("open", () => {
        ws.close();
        resolve(101);
      });
    });
  expect(await attempted(token, "https://invalid.example.test")).toBe(401);
  expect(await attempted(`${token}invalid`)).toBe(401);
});

it("never lets a delayed signed hello displace an admitted replacement", async () => {
  const prior = await pairSignedDevice(stack, secondOwner);
  const first = await stack.built.core.identity.signDeviceAccessToken(prior.claims);
  const old = await FakeDevice.openSigned(stack.baseUrl, first.token, prior);
  clients.add(old);
  // The pending socket can now be retired before the delayed hello arrives.
  const done = closed(old);
  const upgraded = await pairSignedDevice(stack, secondOwner, {
    intent: "replace_lost_key",
    deviceId: prior.claims.deviceId,
  });
  const jwt = (await stack.built.core.identity.signDeviceAccessToken(upgraded.claims)).token;
  const active = await attached(stack.baseUrl, upgraded, jwt);
  if (old.ws.readyState === WebSocket.OPEN) old.send(hello);
  expect(await done).toBe(4403);
  expect(active.closed).toBe(false);
  await drain(active);
});

it("retires the previous replica's signed holder after owner-approved replacement", async () => {
  const prior = await pairSignedDevice(stack, secondOwner);
  const first = await stack.built.core.identity.signDeviceAccessToken(prior.claims);
  const old = await attached(stack.baseUrl, prior, first.token);
  const done = closed(old);
  const upgraded = await pairSignedDevice(stack, secondOwner, {
    intent: "replace_lost_key",
    deviceId: prior.claims.deviceId,
  });
  const jwt = (await stack.built.core.identity.signDeviceAccessToken(upgraded.claims)).token;
  const active = await attached(stack.peer.baseUrl, upgraded, jwt);
  // If the notification goes missing the next application frame must still be refused.
  if (!old.closed) old.send({ type: "drain", requestId: randomUUID() });
  await eventually(async () => old.closed || old.frames.some((f) => f.type === "drain.ack"));
  expect(old.closed).toBe(true);
  expect(await done).toBe(4403);
  await drain(active);
});

it("uses a fresh connection id on replica handover and clears only the lost holder after grace", async () => {
  const first = await attached();
  const prior = (await row()).id;
  const retired = closed(first);
  const next = await attached(stack.peer.baseUrl);
  expect(await retired).toBe(4409);
  expect((await row()).id !== prior).toBe(true);
  await drain(next);
  next.ws.terminate();
  await eventually(async () => (await row()).status === "offline");
  expect((await row()).id === null).toBe(true);
});

it("a key replaced during proof cannot displace the new generation", async () => {
  const old = await pairSignedDevice(stack, admin);
  const jwt = (await stack.built.core.identity.signDeviceAccessToken(old.claims)).token;
  const { client, challenge } = await pending(jwt);
  const done = closed(client);
  const next = await pairSignedDevice(stack, admin, {
    intent: "replace_lost_key",
    deviceId: old.claims.deviceId,
  });
  const fresh = (await stack.built.core.identity.signDeviceAccessToken(next.claims)).token;
  const live = await attached(stack.peer.baseUrl, next, fresh);
  if (client.ws.readyState === WebSocket.OPEN) {
    client.send(answer(challenge, old.prove(challenge)));
    client.send(hello);
  }
  expect(await done).toBe(4403);
  expect(client.frames.length).toBe(0);
  await expect(FakeDevice.open(stack.baseUrl, jwt)).rejects.toThrow("HTTP 401");
  await drain(live);
});

it("checks proof expiry after an actual lock wait and preserves the active owner", async () => {
  const active = await attached();
  const previous = (await row()).id;
  const { client, challenge } = await pending();
  const done = closed(client);
  await stack.withLockedDevice(machine.claims.deviceId, async (gate) => {
    client.send(answer(challenge));
    client.send(hello);
    await gate.waitForWaiters();
    const now = Date.now;
    const shift = challenge.expiresAt - now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + shift);
    try {
      await gate.release();
      expect(await done).toBe(4401);
    } finally {
      clock.mockRestore();
    }
  });
  expect((await row()).id === previous).toBe(true);
  await drain(active);
});

it("closes a silent connection at the verified JWT deadline and rejects an expired upgrade", async () => {
  const credential = await stack.built.core.identity.signDeviceAccessToken(machine.claims);
  const now = Date.now;
  const shift = Date.parse(credential.expiresAt) - now() - 2_500;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + shift);
  try {
    const client = await attached(stack.baseUrl, machine, credential.token);
    expect(await closed(client)).toBe(4401);
    clock.mockReturnValue(Date.parse(credential.expiresAt));
    await expect(FakeDevice.open(stack.baseUrl, credential.token)).rejects.toThrow("HTTP 401");
  } finally {
    clock.mockRestore();
  }
});

it("refuses signed browser traffic after a missed revocation notice", async () => {
  const prior = await pairSignedDevice(stack, admin);
  const first = await stack.built.core.identity.signDeviceAccessToken(prior.claims);
  const client = await attached(stack.baseUrl, prior, first.token);
  const binary = vi.spyOn(stack.built.deviceHub.browserHandler!, "onBinary").mockImplementation(() => {});
  await db.query("update app.devices set revoked_at=now() where id=$1", [prior.claims.deviceId]);
  const done = closed(client);
  await client.sendBinary(Buffer.alloc(12));
  await eventually(async () => client.closed || binary.mock.calls.length > 0);
  expect(binary.mock.calls.length).toBe(0);
  expect(await done).toBe(4403);
});

it("preserves a burst of independent signed browser snapshots in receive order", async () => {
  const binary = vi
    .spyOn(stack.built.deviceHub.browserHandler!, "onBinary")
    .mockImplementation(() => new Promise<void>(() => {}));
  const client = await attached();
  await stack.withLockedDevice(machine.claims.deviceId, async (gate) => {
    for (let i = 0; i < 30; i++) {
      const frame = Buffer.alloc(100 * 1024, i);
      frame[0] = WORK_BROWSER_FRAME_KIND;
      await client.sendBinary(frame);
    }
    await gate.waitForWaiters();
    await gate.release();
  });
  await drain(client);
  await eventually(async () => binary.mock.calls.length === 30);
  expect(binary.mock.calls.map(([, bytes]) => bytes[1])).toEqual(Array.from({ length: 30 }, (_, i) => i));
});

it("keeps the binary fast path independent but rechecks the authoritative row after a missed replacement notice", async () => {
  const hub = stack.built.deviceHub;
  const binary = vi.spyOn(hub.browserHandler!, "onBinary");
  const active = await attached();
  await active.sendBinary(Buffer.alloc(12));
  await eventually(async () => binary.mock.calls.length === 1);
  await db.query("update app.devices set current_connection_id=$2 where id=$1", [
    machine.claims.deviceId,
    randomUUID(),
  ]);
  const done = closed(active);
  await active.sendBinary(Buffer.alloc(13));
  await eventually(async () => active.closed || binary.mock.calls.length > 1);
  expect(binary.mock.calls.length).toBe(1);
  expect(await done).toBe(4409);
});

it("does not send a prepared command after the generation changed without a bus notice", async () => {
  const hub = stack.built.deviceHub;
  const { deviceId, organizationId } = machine.claims;
  const client = await attached();
  // Prepare holds the device row. Pause the following hydration outside
  // that transaction so the replacement can win before the final send.
  const lock = Promise.withResolvers<void>();
  const prepare = vi.spyOn(hub.sessionHandler!, "prepareCommand").mockResolvedValueOnce({});
  const hydrate = vi.spyOn(hub.sessionHandler!, "hydrateCommand").mockImplementationOnce(async () => {
    await lock.promise;
    return {};
  });
  const done = closed(client);
  let id: string | undefined;
  try {
    const queued = stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
      hub.enqueue(tx, { deviceId, workSessionId: null, kind: "diff.request", payload: {} }),
    );
    await eventually(async () => hydrate.mock.calls.length === 1);
    await db.query("update app.devices set current_connection_id=$2 where id=$1", [deviceId, randomUUID()]);
    lock.resolve();
    id = await queued;
    await eventually(async () => client.closed || client.pending("diff.request").length > 0);
    expect(client.pending("diff.request").length).toBe(0);
    expect(await done).toBe(4409);
  } finally {
    lock.resolve();
    hydrate.mockRestore();
    prepare.mockRestore();
    if (id) await db.query("delete from app.device_commands where id=$1", [id]);
  }
});

it("does not settle an acknowledgement from a stale connection even if the command exists", async () => {
  const { deviceId, organizationId } = machine.claims;
  const hub = stack.built.deviceHub;
  const client = await attached();
  const id = await stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
    hub.enqueue(tx, { deviceId, workSessionId: null, kind: "diff.request", payload: {} }),
  );
  try {
    await client.command("diff.request");
    const done = closed(client);
    await db.query("update app.devices set current_connection_id=$2 where id=$1", [deviceId, randomUUID()]);
    client.ack(id);
    const status = async () =>
      (await db.query("select status from app.device_commands where id=$1", [id])).rows[0]?.status;
    await eventually(async () => client.closed || (await status()) === "acked");
    expect(await status()).toBe("sent");
    expect(await done).toBe(4409);
  } finally {
    await db.query("delete from app.device_commands where id=$1", [id]);
  }
});

it("loads the link and proof schemas in either order and refuses extra frame fields", async () => {
  for (const first of ["pairing", "link"]) {
    vi.resetModules();
    if (first === "link") await import("../../../../../packages/contracts/src/device-link");
    const pairing = await import("../../../../../packages/contracts/src/device-pairing");
    const link = await import("../../../../../packages/contracts/src/device-link");
    expect(link.DEVICE_LINK_PROTOCOL_VERSION).toBe(pairing.DEVICE_LINK_PROTOCOL_VERSION);
    expect(link.SocketChallengeFrame).toBeDefined();
  }
  const { challenge } = await pending();
  expect(SocketChallengeFrame.safeParse({ type: "socket.challenge", challenge }).success).toBe(true);
  expect(SocketChallengeFrame.safeParse({ type: "socket.challenge", challenge, extra: true }).success).toBe(
    false,
  );
  expect(SocketProofFrame.safeParse(answer(challenge)).success).toBe(true);
  expect(SocketProofFrame.safeParse({ ...answer(challenge), extra: true }).success).toBe(false);
});

it("rejects an abandoned handshake at the deadline", async () => {
  const { client } = await pending();
  expect(await closed(client)).toBe(4401);
  expect(client.frames.length).toBe(0);
}, 15_000);
