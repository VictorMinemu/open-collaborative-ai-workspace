import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, Id, MeResponse } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { setAudience } from "../../testing-workzone";

let stack: TestStack;
let manager: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const path = (id: string) => `/api/v1/work-sessions/${id}/follow`;

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  manager = new TestClient(stack.baseUrl);
  const setup = await manager.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Manager",
    email: "manager@example.test",
    password: "local-action-fixture",
    orgName: "Follows",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, manager, su);
  await grantSessionActions(manager, core.host.userId, [G.FULL_CONTROL], core.unitId);
}, 180_000);

afterAll(async () => {
  try {
    await core?.device.close();
  } finally {
    try {
      await su?.end();
    } finally {
      await stack?.stop();
    }
  }
});

async function start() {
  const { id, command } = await core.start();
  core.device.ack(command.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  return id;
}

const rows = async (id: string) =>
  (
    await su.query(
      "select user_id,epoch,revision,started_at,revoked_at from app.work_session_follows where organization_id=$1 and work_session_id=$2 order by user_id",
      [core.organizationId, id],
    )
  ).rows;

const recipients = async (id: string, organizationId = core.organizationId, userId?: string) =>
  stack.built.core.db.withTenant(
    { organizationId, userId },
    async (tx) =>
      (await tx.execute(sql`select user_id,epoch from app.work_session_followers(${id}::uuid)`)).rows,
  );

async function change(client: TestClient, id: string, following: boolean) {
  const res = await client.request(following ? "PUT" : "DELETE", path(id));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ sessionId: id, following });
}

it("opening or participating never creates a subscription", async () => {
  const id = await start();
  const { client, userId } = core.requester;
  const listener = await subscribeTopic(stack.baseUrl, client, `ws:${id}`);
  try {
    expect(listener.outcome).toBe("subscribed");
    expect(
      (
        await manager.request("PUT", `/api/v1/work-sessions/${id}/participants/${userId}/template`, {
          template: "viewer",
          expectedRevision: 0,
        })
      ).status,
    ).toBe(200);
    expect((await sessionView(client, id)).following).toBe(false);
    expect((await sessionView(manager, id)).following).toBe(false);
    expect(await rows(id)).toEqual([]);
  } finally {
    listener.close();
  }
}, 45_000);

it("a Viewer follows without gaining control", async () => {
  const id = await start();
  const { client, userId } = core.requester;
  const url = `/api/v1/work-sessions/${id}`;
  expect(
    (
      await manager.request("PUT", `${url}/participants/${userId}/template`, {
        template: "viewer",
        expectedRevision: 0,
      })
    ).status,
  ).toBe(200);
  const before = await sessionView(client, id);
  expect(before.viewerCan).not.toContain(G.PROMPT);
  const identity = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  const other = new TestClient(stack.baseUrl);
  const login = await other.request("POST", "/api/auth/sign-in/email", {
    email: identity.user.email,
    password: "yet-another-long-password",
  });
  expect(login.status).toBe(200);
  const user = await subscribeTopic(stack.baseUrl, other, `user:${userId}`);
  const shared = await subscribeTopic(stack.baseUrl, manager, `ws:${id}`);
  const peer = await subscribeTopic(stack.baseUrl, manager, `user:${core.host.userId}`);
  const changes = () =>
    user.frames.filter((frame) => frame.op === "eph" && frame.type === "work_session.access_changed");
  try {
    for (const sub of [user, shared, peer]) expect(sub.outcome).toBe("subscribed");
    await Promise.all([change(client, id, true), change(other, id, true)]);
    await user.waitFor(() => user.durable("session.followed").length === 1 && changes().length > 0);
    expect(user.durable("session.followed")[0]!.data).toEqual({
      type: "session.followed",
      sessionId: id,
      userId,
    });
    expect(changes().at(-1)).toMatchObject({ data: { sessionId: id } });
    const first = await rows(id);
    expect(first).toEqual([
      {
        user_id: userId,
        revision: 1,
        epoch: expect.any(String),
        started_at: expect.any(Date),
        revoked_at: null,
      },
    ]);
    expect(await recipients(id)).toEqual([{ user_id: userId, epoch: first[0].epoch }]);
    expect(await recipients(id, core.foreignOrg)).toEqual([]);
    expect(await recipients(id, core.organizationId, userId)).toEqual([]);
    expect(await recipients(id, core.organizationId, core.host.userId)).toEqual([]);
    expect((await sessionView(manager, id)).following).toBe(false);
    const view = await sessionView(other, id);
    expect(view.following).toBe(true);
    expect(view.viewerCan).toEqual(before.viewerCan);
    expect(view.session).not.toHaveProperty("following");
    expect((await client.request("POST", `${url}/prompts`, { body: randomUUID() })).status).toBe(403);
    const count = changes().length;
    await Promise.all([change(other, id, false), change(client, id, false)]);
    await user.waitFor(() => changes().length > count);
    expect((await sessionView(client, id)).following).toBe(false);
    expect(await rows(id)).toEqual([{ ...first[0], revision: 2, revoked_at: expect.any(Date) }]);
    expect(await recipients(id)).toEqual([]);
    await change(other, id, true);
    await user.waitFor(() => user.durable("session.followed").length === 2);
    const [next] = await rows(id);
    expect(next.revision).toBe(3);
    expect(next.epoch).not.toBe(first[0].epoch);
    expect(next.started_at.getTime()).toBeGreaterThan(first[0].started_at.getTime());
    const audit = await su.query(
      `select action,actor_kind,actor_id,user_id,organization_id,session_id,device_id,resource_type,resource_id,result,metadata,occurred_at is not null as timed
   from app.audit_events where action in ('work_session.followed','work_session.unfollowed') and session_id=$1 order by occurred_at`,
      [id],
    );
    expect(audit.rows).toEqual(
      ["work_session.followed", "work_session.unfollowed", "work_session.followed"].map((action) => ({
        action,
        actor_kind: "user",
        actor_id: userId,
        user_id: userId,
        organization_id: core.organizationId,
        session_id: id,
        device_id: core.deviceId,
        resource_type: "work_session",
        resource_id: id,
        result: "success",
        metadata: {},
        timed: true,
      })),
    );
    await Promise.all([change(client, id, false), change(other, id, true)]);
    const [final] = await rows(id);
    expect([4, 5]).toContain(final.revision);
    expect((await sessionView(other, id)).following).toBe(final.revoked_at === null);
    for (const sub of [shared, peer]) {
      expect(sub.durable("session.followed")).toEqual([]);
      expect(JSON.stringify(sub.frames)).not.toContain('"following"');
    }
  } finally {
    user.close();
    shared.close();
    peer.close();
  }
}, 45_000);

it("refuses hidden sessions, supplied actors and inactive readers", async () => {
  const id = await start();
  const { client } = core.requester;
  for (const method of ["PUT", "DELETE"] as const) {
    for (const member of [core.denied, core.outsider]) {
      const hidden = await member.client.request(method, path(id));
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual((await member.client.request(method, path(randomUUID()))).body);
    }
    expect((await new TestClient(stack.baseUrl).request(method, path(id))).status).toBe(401);
    expect([401, 403, 404]).toContain((await core.inactive.client.request(method, path(id))).status);
    expect((await client.request(method, path(id), { userId: core.host.userId })).status).toBe(400);
    expect((await client.request(method, `${path(id)}?userId=${core.host.userId}`)).status).toBe(400);
  }
  expect(await rows(id)).toEqual([]);
}, 45_000);

it("a regrant never renews a withdrawn subscription, including a short loss without any reads", async () => {
  const id = await start();
  const { client, userId } = core.requester;
  await change(manager, id, true);
  await change(client, id, true);
  const active = async () => (await recipients(id)).map((row) => row.user_id).sort();
  const onlyOwner = async () => {
    expect(await active()).toEqual([core.host.userId]);
    expect((await sessionView(client, id)).following).toBe(false);
    expect((await sessionView(manager, id)).following).toBe(true);
  };
  await setAudience(manager, id, { kind: "owner" });
  await setAudience(manager, id, { kind: "project" });
  await onlyOwner();
  await change(client, id, true);
  const deny = async (permission: string) => {
    const res = await manager.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: userId,
      scopeUnitId: core.unitId,
      permission,
      effect: "deny",
    });
    expect(res.status).toBe(200);
    return Id.parse(res.body!.id);
  };
  const lift = async (rule: string) =>
    expect((await manager.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
  const control = await deny(G.PROMPT);
  expect(await active()).toEqual([core.host.userId, userId].sort());
  await lift(control);
  await lift(await deny(G.VIEW));
  await onlyOwner();
  await change(client, id, true);
  const unit = `/api/v1/units/${core.unitId}/members`;
  expect((await manager.request("DELETE", `${unit}/${userId}`)).status).toBe(200);
  expect((await manager.request("POST", unit, { userId, role: "member" })).status).toBe(200);
  await onlyOwner();
}, 45_000);
