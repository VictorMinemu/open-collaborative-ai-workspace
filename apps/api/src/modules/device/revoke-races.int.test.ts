import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { pairSignedDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite, shareDevice } from "../../testing-workzone";

let stack: DeviceReplicas;
let admin: TestClient;
let adminId: string;
let owner: TestClient;
let peer: TestClient;
let peerId: string;
let foreign: TestClient;
let db: pg.Client;
const clients = new Set<FakeDevice>();

beforeAll(async () => {
  stack = await startDeviceReplicas();
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Device admin",
    email: "admin@example.test",
    password: "disposable-fixture-password",
    orgName: "Device revoke",
  });
  expect(setup.status).toBe(200);
  adminId = (setup.body!.user as { id: string }).id;
  ({ client: owner } = await invite(stack, admin, "owner@example.test", "Device owner", "developer"));
  ({ client: peer, userId: peerId } = await invite(
    stack,
    admin,
    "peer@example.test",
    "Teammate",
    "developer",
  ));
  const visitor = await invite(stack, admin, "foreign@example.test", "Visitor", "developer");
  const user = visitor.userId;
  const org = randomUUID();
  await db.query("insert into auth.organization (id,name,slug) values ($1,'Other',$2)", [org, org]);
  await db.query("delete from auth.member where user_id=$1", [user]);
  await db.query("delete from app.org_members where user_id=$1", [user]);
  await db.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
    org,
    user,
  ]);
  await db.query(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Other admin','admin')",
    [org, user],
  );
  await db.query("update auth.session set active_organization_id=$1 where user_id=$2", [org, user]);
  foreign = visitor.client;
}, 180_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...clients].map((c) => c.close()));
  clients.clear();
});
afterAll(async () => {
  try {
    await db?.end();
  } finally {
    await stack?.stop();
  }
});

async function roundTrip(client: FakeDevice) {
  const requestId = randomUUID();
  client.send({ type: "drain", requestId });
  const res = await client.next((f) => f.type === "drain.ack");
  expect(res.type === "drain.ack" && res.requestId === requestId).toBe(true);
}

async function target() {
  const device = await pairSignedDevice(stack, owner);
  const { deviceId: id, organizationId, generation } = device.claims;
  const { token } = await stack.built.core.identity.signDeviceAccessToken(device.claims);
  const socket = await FakeDevice.openSigned(stack.peer.baseUrl, token, device);
  clients.add(socket);
  socket.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    eventReceipts: 1,
    device: { name: "Revoke fixture", platform: "linux" },
    runtimes: [{ id: "codex", installed: true, version: "0.160.0", loggedIn: true }],
  });
  await socket.next((f) => f.type === "welcome");
  socket.send({ type: "resume", sessions: [] });
  await socket.next((f) => f.type === "resume.ack");
  await roundTrip(socket);
  async function pending(url: string) {
    const c = await FakeDevice.open(url, token);
    clients.add(c);
    const res = await c.next(() => true);
    expect(res.type).toBe("socket.challenge");
    return c;
  }
  const read = async () =>
    (
      await db.query(
        `select key_generation as generation,current_connection_id as connection,
 revoked_at is not null as revoked,status,(select count(*)::int from app.audit_events where action='device.revoked' and device_id=$1) as audits from app.devices where id=$1`,
        [id],
      )
    ).rows[0];
  const revoke = async (who: TestClient) => (await who.request("DELETE", `/api/v1/devices/${id}`)).status;
  return { id, organizationId, generation, socket, pending, read, revoke, token };
}

function trackClose(client: FakeDevice) {
  const result = { code: 0 };
  client.ws.once("close", (code) => {
    result.code = code;
  });
  return result;
}

for (const role of ["owner", "administrator"] as const) {
  it(`revokes on behalf of the ${role} and closes live and pending sockets on both listeners`, async () => {
    const t = await target();
    const a = await t.pending(stack.baseUrl);
    const b = await t.pending(stack.peer.baseUrl);
    const codes = [t.socket, a, b].map(trackClose);
    expect(await t.read()).toMatchObject({
      revoked: false,
      generation: t.generation,
      connection: expect.any(String),
      audits: 0,
    });
    const actor = role === "owner" ? owner : admin;
    expect(await t.revoke(stack.clientOnPeer(actor))).toBe(200);
    expect(await t.read()).toMatchObject({
      revoked: true,
      generation: t.generation + 1,
      connection: null,
      status: "offline",
      audits: 1,
    });
    await eventually(async () => codes.every((c) => c.code !== 0), 4000);
    expect(codes.map((c) => c.code)).toEqual([4403, 4403, 4403]);
    expect(await t.revoke(actor)).toBe(409);
    await expect(FakeDevice.open(stack.baseUrl, t.token)).rejects.toThrow();
    expect((await t.read()).audits).toBe(1);
  });
}

it("preserves the live authority after a use-only grant, explicit revoke denial or foreign tenant attempt", async () => {
  const t = await target();
  await shareDevice(owner, t.id, peerId, "acceptEdits");
  const before = await t.read();
  expect(await t.revoke(peer)).toBe(403);
  expect(await t.revoke(foreign)).toBe(404);
  const deny = await db.query(
    "insert into app.permission_rules (organization_id,subject_kind,subject_id,permission,effect) values ($1,'user',$2,'device.revoke','deny') returning id",
    [t.organizationId, adminId],
  );
  try {
    expect(await t.revoke(admin)).toBe(403);
    await roundTrip(t.socket);
    expect(await t.read()).toEqual(before);
  } finally {
    await db.query("delete from app.permission_rules where id=$1", [deny.rows[0].id]);
  }
});

it("serializes competing owner and admin deletes to one audit and one generation change", async () => {
  const t = await target();
  const codes = await stack.withLockedDevice(t.id, async (gate) => {
    const first = t.revoke(owner);
    await gate.waitForWaiters();
    const second = t.revoke(stack.clientOnPeer(admin));
    await gate.waitForWaiters(2);
    await gate.release();
    return Promise.all([first, second]);
  });
  expect(codes.sort()).toEqual([200, 409]);
  expect(await t.read()).toMatchObject({
    generation: t.generation + 1,
    revoked: true,
    connection: null,
    audits: 1,
  });
});

it("reconciles a silent remote link when the committed revocation cannot be published", async () => {
  const t = await target();
  const closed = trackClose(t.socket);
  const bus = stack.built.core.bus;
  const publish = bus.publish.bind(bus);
  let dropped = 0;
  vi.spyOn(bus, "publish").mockImplementation(async (channel, msg) => {
    if (channel === `ocw:device:${t.id}`) {
      dropped++;
      throw new Error("Fixture bus unavailable");
    }
    return publish(channel, msg);
  });
  expect(await t.revoke(owner)).toBe(200);
  expect(dropped).toBeGreaterThan(0);
  await eventually(async () => closed.code !== 0, 9000);
  expect(closed.code).toBe(4403);
  expect((await t.read()).audits).toBe(1);
}, 15000);
