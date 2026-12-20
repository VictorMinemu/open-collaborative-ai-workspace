import { randomUUID } from "node:crypto";
import { EventTypes, WORK_SESSION_GRAINS as G, WorkSessionDiff, WorkSessionList } from "@ocw/contracts";
import { sql as query } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";

let stack: TestStack;
let admin: TestClient;
let sql: pg.Client;
let world: Awaited<ReturnType<typeof workSessionCore>>;
let peer: FakeDevice;
let id: string;
let projectLocalId: string;
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const branch = "private-review";
const path = "review/changes.ts";
const patch = `diff --git a/${path} b/${path}\n+synthetic review\n`;
const hidden = [branch, path, headSha, baseSha, "synthetic review"];
const root = "/api/v1/work-sessions";
const url = () => `${root}/${id}/diff`;
beforeAll(async () => {
  stack = await startTestStack();
  sql = new pg.Client({ connectionString: stack.db.superuserUrl });
  await sql.connect();
  admin = new TestClient(stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/v1/setup", {
        token: TEST_SETUP_TOKEN,
        name: "Owner",
        email: "owner@diff.test",
        password: "synthetic-fixture-only",
        orgName: "Review checks",
      })
    ).status,
  ).toBe(200);
  world = await workSessionCore(stack, admin, sql);
  await world.device.close();
  peer = await FakeDevice.connect(stack.baseUrl, world.token, [], { recovery: true });
  await deviceBarrier(peer);
  projectLocalId = await stack.built.core.db.withTenant(
    { organizationId: world.organizationId, userId: world.host.userId },
    async (tx) => {
      const { rows } = await tx.execute(query`select local_id from app.projects where id=${world.projectId}`);
      expect(rows).toHaveLength(1);
      return String(rows[0]!.local_id);
    },
  );
  id = await startSession(
    admin,
    peer,
    world.projectId,
    { visibility: { kind: "project" } },
    { checkout: true },
  );
  await deviceBarrier(peer);
}, 180_000);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await peer?.close();
  await sql?.end();
  await stack?.stop();
});

const frame = (requestId: string, over: Record<string, unknown> = {}) => ({
  type: "diff.result",
  sessionId: id,
  requestId,
  projectLocalId,
  baseState: "commit",
  baseSha,
  headSha,
  branch,
  git: true,
  dirty: true,
  conflict: false,
  truncated: false,
  files: [{ path, status: "modified", additions: 1, deletions: 0 }],
  patch,
  ...over,
});
async function ask(client = admin) {
  const response = client.request("GET", url());
  const cmd = await peer.command("diff.request", id);
  expect(cmd.payload).toEqual({ projectLocalId });
  return { response, requestId: cmd.id };
}
async function grant() {
  const rules = await grantSessionActions(admin, world.teammate.userId, [G.DIFF_VIEW], world.unitId);
  const rule = rules.get(G.DIFF_VIEW)!;
  return async () =>
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
}
async function commands() {
  return stack.built.core.db.withTenant(
    { organizationId: world.organizationId, userId: null },
    async (tx) => {
      const { rows } = await tx.execute(
        query`select id,status from app.device_commands where work_session_id=${id} and kind='diff.request' order by id`,
      );
      return rows;
    },
  );
}
function privateOnly(value: unknown) {
  for (const token of hidden) expect(JSON.stringify(value)).not.toContain(token);
}

it("returns only a correlated authorized checkout and never puts the projection on the shared stream", async () => {
  const { requestId, response } = await ask();
  peer.send(frame(randomUUID(), { branch: "wrong-command" }));
  peer.send(frame(requestId));
  peer.ack(requestId);
  await deviceBarrier(peer);
  const result = await response;
  expect(result.status).toBe(200);
  expect(WorkSessionDiff.parse(result.body)).toMatchObject({
    baseState: "commit",
    baseSha,
    headSha,
    git: true,
    dirty: true,
    conflict: false,
    branch,
    patch,
  });
  const { session } = await sessionView(admin, id);
  expect(session).toMatchObject({ branch, diffStat: { files: 1, additions: 1, deletions: 0 } });
  const stream = await stack.built.core.db.withTenant(
    { organizationId: world.organizationId, userId: world.host.userId },
    (tx) =>
      tx.execute(
        query`select payload from app.stream_events where stream_id=${`ws:${id}`} and type=${EventTypes.workSessionUpdated}`,
      ),
  );
  expect(stream.rows.length).toBeGreaterThan(0);
  for (const row of stream.rows) expect(row.payload).toMatchObject({ branch: null, diffStat: null });
  privateOnly(stream.rows);
});

it("a still-readable session loses DIFF_VIEW before the host replies", async () => {
  const reader = world.teammate.client;
  const remove = await grant();
  const { requestId, response } = await ask(reader);
  await remove();
  peer.send(frame(requestId, { branch: "after-withdrawal" }));
  peer.ack(requestId);
  await deviceBarrier(peer);
  const result = await response;
  expect(result.status).toBe(404);
  privateOnly(result.body);
  expect((await sessionView(reader, id)).session).toMatchObject({ id, branch: null, diffStat: null });
  const list = WorkSessionList.parse((await reader.request("GET", root)).body);
  expect(list.sessions.find((r) => r.id === id)).toMatchObject({ branch: null, diffStat: null });
  privateOnly(list);
  const previous = await commands();
  const refusals: unknown[] = [];
  const other: unknown[] = [];
  const listen = (topic: string, events: unknown[]) =>
    stack.built.core.realtime.listen(topic, (frame) => {
      if ((frame.op === "ev" || frame.op === "eph") && frame.type === EventTypes.permissionDenied)
        events.push(frame.data);
    });
  const subscriptions = await Promise.all([
    listen(`user:${world.teammate.userId}`, refusals),
    listen(`user:${world.outsider.userId}`, other),
    listen(`ws:${id}`, other),
  ]);
  try {
    expect((await world.outsider.client.request("GET", url())).status).toBe(404);
    expect((await reader.request("GET", url())).status).toBe(404);
    await eventually(async () => refusals.length > 0);
    expect(refusals).toEqual([
      { sessionId: id, action: G.DIFF_VIEW, denialId: expect.any(String), reason: "not_allowed" },
    ]);
    expect(other).toEqual([]);
    expect(await commands()).toEqual(previous);
  } finally {
    await Promise.all(subscriptions.map((stop) => stop()));
  }
});

it("historical changes never repopulate a downgraded viewer", async () => {
  const reader = world.teammate.client;
  const actor = { organizationId: world.organizationId, userId: world.teammate.userId };
  const core = stack.built.core;
  const topic = `ws:${id}`;
  const remove = await grant();
  const granted = await sessionView(reader, id);
  expect(granted.viewerCan).toContain(G.DIFF_VIEW);
  expect(granted.session.branch).toBe(branch);
  const legacy = {
    branch,
    files: frame("old").files,
    headSha,
    truncated: false,
    at: new Date().toISOString(),
  };
  const seq = await core.db.withTenant({ ...actor, userId: null }, (tx) =>
    core.realtime.appendEvent(tx, topic, EventTypes.workSessionChanges, legacy),
  );
  await remove();
  const after = await sessionView(reader, id);
  expect(after.session).toMatchObject({ id, branch: null, diffStat: null });
  expect(after.viewerCan).not.toContain(G.DIFF_VIEW);
  const replay = await core.realtime.replay(actor, topic, seq - 1);
  expect(replay.events.find((e) => e.seq === seq)?.data).toEqual({ invalidated: true });
  privateOnly(replay.events);
  const release = await grant();
  try {
    const restored = await sessionView(reader, id);
    expect(restored.viewerCan).toContain(G.DIFF_VIEW);
    const fresh = await ask(reader);
    peer.send(frame(fresh.requestId, { branch: "current-review" }));
    peer.ack(fresh.requestId);
    expect((await fresh.response).body).toMatchObject({ branch: "current-review" });
    const later = await core.realtime.replay(actor, topic, seq - 1);
    expect(later.events.find((e) => e.seq === seq)?.data).toEqual({ invalidated: true });
  } finally {
    await release();
  }
});

it("rechecks DIFF_VIEW immediately before writing a held request to the signed host", async () => {
  const remove = await grant();
  const hub = stack.built.deviceHub;
  const before = (await commands()).length;
  const hold = vi.spyOn(hub, "requestFlush").mockResolvedValue(undefined);
  const response = world.teammate.client.request("GET", url());
  try {
    await eventually(async () => (await commands()).length === before + 1);
  } finally {
    hold.mockRestore();
    await remove();
  }
  await hub.requestFlush(world.deviceId);
  await deviceBarrier(peer);
  const delivered = peer.pending("diff.request");
  for (const cmd of delivered) peer.ack(String(cmd.id), false, "unavailable");
  const refused = await response;
  expect(delivered).toHaveLength(0);
  expect(refused.status).toBe(404);
  privateOnly(refused.body);
});

it("rejects a reply for another session and ignores its delayed replacement", async () => {
  const { requestId, response } = await ask();
  peer.send(frame(requestId, { sessionId: randomUUID() }));
  await deviceBarrier(peer);
  expect((await response).status).toBe(409);
  peer.send(frame(requestId, { branch: "late-result" }));
  await deviceBarrier(peer);
  expect((await sessionView(admin, id)).session.branch).not.toBe("late-result");
});

it("audits a successful checkout read with identities and no Git content", async () => {
  const { requestId, response } = await ask();
  peer.send(frame(requestId));
  peer.ack(requestId);
  await deviceBarrier(peer);
  expect((await response).status).toBe(200);
  const result = await stack.built.core.db.withTenant(
    { organizationId: world.organizationId, userId: null },
    (tx) =>
      tx.execute(query`select actor_kind, actor_id, user_id,device_id,session_id,organization_id,resource_type,resource_id,metadata,result,occurred_at
 from app.audit_events where action='work_session.diff_viewed' and session_id=${id} and metadata->>'commandId'=${requestId}`),
  );
  expect(result.rows).toEqual([
    {
      actor_kind: "user",
      actor_id: world.host.userId,
      user_id: world.host.userId,
      device_id: world.deviceId,
      session_id: id,
      organization_id: world.organizationId,
      resource_type: "work_session",
      resource_id: id,
      metadata: { commandId: requestId },
      result: "success",
      occurred_at: expect.anything(),
    },
  ]);
  privateOnly(result.rows);
});

it("a malicious rename cannot escape through the second patch path", async () => {
  const before = (await sessionView(admin, id)).session;
  for (const head of [
    "diff --git a/old b/%2e%2e/private",
    "rename to src/%2fprivate",
    'diff --git "a/safe file" "b/\\300\\257private"',
    "Binary files a/old and b/new and b/private differ",
  ]) {
    const { requestId, response } = await ask();
    peer.send(frame(requestId, { patch: `${patch}${head}\n`, branch: "rejected" }));
    peer.ack(requestId, false, "checkout_unavailable");
    const result = await response;
    expect(result.status).toBe(409);
    privateOnly(result.body);
    expect(await peer.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
    await deviceBarrier(peer);
    expect((await sessionView(admin, id)).session).toMatchObject({
      branch: before.branch,
      diffStat: before.diffStat,
    });
  }
});
