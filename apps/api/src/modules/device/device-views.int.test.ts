import { randomUUID } from "node:crypto";
import { Device } from "@ocw/contracts";
import { createTenantDb } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, expect, it, type MockInstance, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { connectWithProject, invite, pairDevice, shareDevice, startSession } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { activeSessionsByDevice, type ViewerFilter } from "../work-session";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let org: string;
let owner: TestClient;
let ownerId: string;
let peer: TestClient;
let peerId: string;
let outsider: TestClient;
let other: TestClient;
let host: FakeDevice;
let remote: FakeDevice;
let deviceId: string;
let repo: string;
let running: string;
let hidden: string;
let foreign: string;
let foreignDevice: string;

const title = "Restricted calendar notes";
const prompt = "Draft the private agenda";
const folder = "controlled-project";

async function list(as: TestClient) {
  const result = await as.request("GET", "/api/v1/devices");
  expect(result.status).toBe(200);
  // Inspect the wire response. Parsing through the client schema would strip unexpected fields.
  return result.body!.devices as Device[];
}

async function card(as: TestClient, id = deviceId) {
  const found = (await list(as)).find((device) => device.id === id);
  if (!found) throw new Error("missing device card");
  return found;
}

async function otherTenant(userId: string) {
  const id = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [id, id]);
  await su.query("delete from auth.member where user_id=$1", [userId]);
  await su.query("delete from app.org_members where user_id=$1", [userId]);
  await su.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
    id,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Other admin','admin')",
    [id, userId],
  );
  await su.query("update auth.session set active_organization_id=$1 where user_id=$2", [id, userId]);
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Administrator",
    email: "admin@example.test",
    password: "disposable-fixture-password",
    orgName: "Device readers",
  });
  expect(setup.status).toBe(200);
  org = (setup.body!.organization as { id: string }).id;
  adminId = (setup.body!.user as { id: string }).id;
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "owner@example.test",
    "Owner",
    "developer",
  ));
  ({ client: peer, userId: peerId } = await invite(stack, admin, "peer@example.test", "Peer", "developer"));
  ({ client: outsider } = await invite(stack, admin, "outsider@example.test", "Outsider", "developer"));
  const visitor = await invite(stack, admin, "other@example.test", "Other", "developer");
  await otherTenant(visitor.userId);
  other = visitor.client;

  const local = await pairDevice(stack, owner, "Shared host");
  deviceId = local.deviceId;
  ({ device: host, projectId: repo } = await connectWithProject(stack, owner, local.token, {
    localId: "lp_view",
    name: folder,
  }));
  await shareDevice(owner, deviceId, peerId, "acceptEdits");
  hidden = await startSession(owner, host, repo, { title, visibility: { kind: "owner" } });
  running = await startSession(owner, host, repo, { title: "Visible session" });
  const sent = await owner.request("POST", `/api/v1/work-sessions/${running}/prompts`, { body: prompt });
  expect(sent.status).toBe(200);
  const command = await host.command("prompt", running);
  host.ack(command.id);
  host.event(running, { type: "prompt.started", promptId: command.payload.promptId });
  await eventually(
    async () =>
      (await su.query("select status from app.work_sessions where id=$1", [running])).rows[0].status ===
      "running",
  );

  const distant = await pairDevice(stack, other, "Second host");
  foreignDevice = distant.deviceId;
  const laptop = await connectWithProject(stack, other, distant.token, {
    localId: "lp_foreign",
    name: "Foreign",
  });
  remote = laptop.device;
  foreign = await startSession(other, remote, laptop.projectId);
}, 180_000);

afterAll(async () => {
  try {
    await host?.close().catch(() => {});
    await remote?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

it("shows the owner the connected runtimes and just the active session identifiers and states", async () => {
  const device = await card(owner);
  expect(device.status).toBe("online");
  expect(device.lastSeenAt).toBeTruthy();
  expect(device.daemonVersion).toBe("0.0.0-test");
  expect(device.runtimes.map(({ id, version }) => [id, version])).toEqual([
    ["claude-code", "2.1.287"],
    ["codex", "0.160.0"],
  ]);
  expect(device.activeSessionCount).toBe(2);
  expect(device.activeSessions).toEqual(
    expect.arrayContaining([
      { id: running, status: "running" },
      { id: hidden, status: "idle" },
    ]),
  );
  expect(device.activeSessions).toHaveLength(2);
  expect(device.grants?.map((grant) => grant.principalId)).toEqual([peerId]);
  for (const data of [title, prompt, folder, foreign]) expect(JSON.stringify(device)).not.toContain(data);
});

it("filters the same device before counting for a grantee, an outsider and a second tenant", async () => {
  const teammate = await card(peer);
  expect(teammate.viewerCan).toContain("device.use");
  expect(teammate.grants).toBeUndefined();
  expect(teammate.activeSessions).toEqual([{ id: running, status: "running" }]);
  expect(teammate.activeSessionCount).toBe(1);
  expect(JSON.stringify(teammate)).not.toContain(hidden);
  const unrelated = await card(outsider);
  expect(unrelated.activeSessions).toEqual([]);
  expect(unrelated.activeSessionCount).toBe(0);
  for (const data of [running, hidden, foreign, prompt, title])
    expect(JSON.stringify(unrelated)).not.toContain(data);
  const otherDevices = await list(other);
  expect(otherDevices.map((device) => device.id)).toEqual([foreignDevice]);
  expect(otherDevices[0]?.activeSessions).toEqual([{ id: foreign, status: "idle" }]);
  expect(otherDevices[0]?.activeSessionCount).toBe(1);
  expect((await list(admin)).map((device) => device.id)).not.toContain(foreignDevice);
});

it("accepts older cards and refuses inconsistent counts or unrelated fields on an active session", async () => {
  const { activeSessions, activeSessionCount, ...legacy } = await card(peer);
  expect(Device.safeParse(legacy).success).toBe(true);
  expect(Device.safeParse({ ...legacy, activeSessions }).success).toBe(false);
  expect(Device.safeParse({ ...legacy, activeSessionCount }).success).toBe(false);
  expect(Device.safeParse({ ...legacy, activeSessions, activeSessionCount: 2 }).success).toBe(false);
  expect(
    Device.safeParse({
      ...legacy,
      activeSessionCount,
      activeSessions: [{ id: running, status: "running", title }],
    }).success,
  ).toBe(false);
});

it("keeps session references and counts off organization streams even after the device list is viewed", async () => {
  await card(admin);
  const data = await su.query("select payload from app.stream_events where stream_id=$1", [`org:${org}`]);
  expect(data.rows.length).toBeGreaterThan(0);
  const payloads = JSON.stringify(data.rows);
  for (const value of [running, hidden, title, prompt, "activeSessions", "activeSessionCount"])
    expect(payloads).not.toContain(value);
});

const detail = (as: TestClient, id: string) => as.request("GET", `/api/v1/work-sessions/${id}`);

async function deny(userId: string, permission: string) {
  const { rows } = await su.query(
    "insert into app.permission_rules (organization_id,subject_kind,subject_id,permission,effect) values ($1,'user',$2,$3,'deny') returning id",
    [org, userId, permission],
  );
  return () => su.query("delete from app.permission_rules where id=$1", [rows[0].id]);
}

it("separates update and revoke rights and audits each successful admin-only open, never a list", async () => {
  const audits = async () =>
    (
      await su.query(
        "select user_id, actor_id, device_id, resource_id, result from app.audit_events where organization_id=$1 and session_id=$2 and action='work_session.viewed_as_admin'",
        [org, hidden],
      )
    ).rows;
  const before = (await audits()).length;
  const view = await card(admin);
  expect(view.viewerCan).toContain("device.revoke");
  expect(view.viewerCan).not.toContain("device.update");
  expect(view.activeSessions).toContainEqual({ id: hidden, status: "idle" });
  expect((await card(owner)).viewerCan).toContain("device.update");
  const member = await card(peer);
  expect(member.viewerCan).not.toContain("device.update");
  expect(member.viewerCan).not.toContain("device.revoke");
  expect(member.runtimeMaintenance).toBeUndefined();
  expect(member.grants).toBeUndefined();
  expect((await detail(peer, hidden)).status).toBe(404);
  expect((await detail(owner, hidden)).status).toBe(200);
  expect(await audits()).toHaveLength(before);
  for (let i = 1; i <= 2; ++i) {
    expect((await detail(admin, hidden)).status).toBe(200);
    const events = await audits();
    expect(events).toHaveLength(before + i);
    expect(events.at(-1)).toEqual({
      user_id: adminId,
      actor_id: adminId,
      device_id: deviceId,
      resource_id: hidden,
      result: "success",
    });
  }
  const restoreRead = await deny(adminId, "work_session.read");
  try {
    const denied = await card(admin);
    expect(denied.viewerCan).toContain("device.revoke");
    expect(denied.activeSessions).toEqual([]);
    expect(denied.activeSessionCount).toBe(0);
    expect((await detail(admin, hidden)).status).toBe(404);
    expect(await audits()).toHaveLength(before + 2);
  } finally {
    await restoreRead();
  }
  const restoreRevoke = await deny(adminId, "device.revoke");
  try {
    const readOnly = await card(admin);
    expect(readOnly.viewerCan).not.toContain("device.revoke");
    expect(readOnly.viewerCan).not.toContain("device.update");
    expect(readOnly.grants).toBeUndefined();
    expect(readOnly.activeSessions).toContainEqual({ id: hidden, status: "idle" });
  } finally {
    await restoreRevoke();
  }
});

it("rechecks a previous grantee and a disabled module without removing usable shared hosts", async () => {
  expect((await card(peer)).activeSessions).toEqual([{ id: running, status: "running" }]);
  const revoked = await owner.request("DELETE", `/api/v1/devices/${deviceId}/grants/user/${peerId}`);
  expect(revoked.status).toBe(200);
  try {
    const former = await card(peer);
    expect(former.viewerCan).not.toContain("device.use");
    expect(former.activeSessions).toEqual([]);
    expect(former.activeSessionCount).toBe(0);
    expect((await detail(peer, running)).status).toBe(404);
  } finally {
    await shareDevice(owner, deviceId, peerId, "acceptEdits");
  }
  const toggle = (enabled: boolean) =>
    admin.request("PUT", "/api/v1/module-access", {
      module: "work_zone",
      scopeUnitId: null,
      subject: { kind: "user", userId: peerId },
      enabled,
    });
  expect((await toggle(false)).status).toBe(200);
  try {
    // Device hygiene survives a Work Zone module loss (ADR-0024).
    const denied = await card(peer);
    expect(denied.viewerCan).not.toContain("device.use");
    expect(denied.activeSessions).toEqual([]);
    expect(denied.activeSessionCount).toBe(0);
    expect(JSON.stringify(denied)).not.toContain(running);
    expect((await detail(peer, running)).status).toBe(404);
  } finally {
    expect((await toggle(true)).status).toBe(200);
  }
  expect((await card(peer)).activeSessions).toEqual([{ id: running, status: "running" }]);
  const restoreDevice = await deny(peerId, "device.read");
  try {
    const denied = await peer.request("GET", "/api/v1/devices");
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain(running);
  } finally {
    await restoreDevice();
  }
});

async function statesFixture() {
  const states = [
    "provisioning",
    "idle",
    "running",
    "waiting_approval",
    "host_offline",
    "completed",
    "failed",
    "archived",
  ] as const;
  const id = randomUUID();
  const project = randomUUID();
  const sessions = states.map((status) => ({ id: randomUUID(), status }));
  const conversations = sessions.map(() => randomUUID());
  await su.query(
    "insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash) values ($1,$2,$3,'Parked','linux',$4)",
    [id, org, ownerId, randomUUID()],
  );
  await su.query(
    "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1,$2,$3,'lp_parked','Parked')",
    [project, org, id],
  );
  await su.query(
    "insert into app.conversations (id,organization_id,kind,name) select c,$1,'work_session','Synthetic' from unnest($2::uuid[]) c",
    [org, conversations],
  );
  await su.query(
    `insert into app.work_sessions (id, organization_id, conversation_id, project_id, device_id, title, created_by, status)
     select s.id,$1,s.conversation,$2,$3,'Internal session',$4,s.status
     from unnest($5::uuid[],$6::uuid[],$7::text[]) as s(id,conversation,status)`,
    [org, project, id, ownerId, sessions.map((s) => s.id), conversations, states],
  );
  return { id, sessions };
}

it("counts parked sessions alongside the four other active states while preserving terminal history", async () => {
  const { id, sessions } = await statesFixture();
  const device = await card(owner, id);
  expect(device.status).toBe("offline");
  expect(device.activeSessionCount).toBe(5);
  expect(device.activeSessions).toHaveLength(5);
  expect(device.activeSessions).toEqual(expect.arrayContaining(sessions.slice(0, 5)));
  for (const old of sessions.slice(5)) {
    expect(JSON.stringify(device)).not.toContain(old.id);
    expect((await detail(owner, old.id)).status).toBe(200);
  }
  await su.query("update app.work_sessions set status='completed' where device_id=$1", [id]);
  expect(await card(owner, id)).toMatchObject({ activeSessions: [], activeSessionCount: 0 });
});

it("rechecks retained workspace sources even for a device owner in the original reader set", async () => {
  const { id, sessions } = await statesFixture();
  const session = sessions[1]!;
  await su.query(
    "insert into app.workspace_mcp_audience (organization_id,user_id,work_session_id) values ($1,$2,$3)",
    [org, ownerId, session.id],
  );
  await su.query("update app.work_sessions set mcp_bound=true where id=$1", [session.id]);
  expect((await card(owner, id)).activeSessions).toContainEqual(session);
  expect((await card(admin, id)).activeSessions).not.toContainEqual(session);
  // An original reader cannot see even the count once a retained source disappears.
  await su.query(
    "insert into app.workspace_mcp_sources (organization_id,work_session_id,source_kind,source_id,source_version,source_type) values ($1,$2,'conversation',$3,'1','messages')",
    [org, session.id, randomUUID()],
  );
  const restricted = await card(owner, id);
  expect(restricted.activeSessions).not.toContainEqual(session);
  expect(restricted.activeSessionCount).toBe(4);
  expect((await detail(owner, session.id)).status).toBe(404);
});

it("uses one audience query for multiple devices and ignores revoked or viewerless candidates", async () => {
  const { id, sessions } = await statesFixture();
  const counted = createTenantDb(stack.db.appUrl);
  const spies: MockInstance[] = [];
  counted.pool.on("connect", (client) => spies.push(vi.spyOn(client, "query")));
  const sent = () => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
  const read = (userId: string | null) =>
    counted.withTenant({ organizationId: org, userId }, async (tx) => {
      const decider = await createPermissionService(stack.built.core).usersDecider(tx, [ownerId]);
      const filter: ViewerFilter = async (items, permission, resource) =>
        items.filter((item) =>
          decider.allowed([ownerId], permission, () => resource(item)).includes(ownerId),
        );
      const before = sent();
      const byDevice = await activeSessionsByDevice(tx, ownerId, [id, deviceId, foreignDevice], filter);
      return { byDevice, queries: sent() - before };
    });
  try {
    const { byDevice, queries } = await read(ownerId);
    expect(queries).toBe(1);
    expect(byDevice.get(deviceId)).toHaveLength(2);
    expect(byDevice.get(id)).toHaveLength(5);
    expect(byDevice.has(foreignDevice)).toBe(false);
    // Revocation can commit between the device lookup and the projection, before the lifecycle sweep.
    await su.query("update app.devices set revoked_at=now() where id=$1", [id]);
    const refreshed = (await read(ownerId)).byDevice;
    expect.soft(refreshed.has(id)).toBe(false);
    expect(refreshed.get(deviceId)).toHaveLength(2);
    expect((await detail(owner, sessions[0]!.id)).status).toBe(200);
    expect((await read(null)).byDevice.size).toBe(0);
  } finally {
    for (const spy of spies) spy.mockRestore();
    await counted.close();
  }
});
