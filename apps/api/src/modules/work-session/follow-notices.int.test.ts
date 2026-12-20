import { randomUUID } from "node:crypto";
import {
  DeviceToServerFrame,
  WORK_SESSION_GRAINS as G,
  MeResponse,
  NoticeCount,
  NoticeList,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { writeFollowNotice } from "../../lib/notices";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { eventually, FakeDevice } from "../../testing-device";
import { mobileUser, registerInstallation } from "../../testing-native-notices";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { runNativeAlert, runUnsnooze } from "../notice";

let stack: TestStack;
let manager: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const path = (id: string) => `/api/v1/work-sessions/${id}`;
const inbox = "/api/v1/me/notices";

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  manager = new TestClient(stack.baseUrl);
  const setup = await manager.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Manager",
    email: "manager@example.test",
    password: "local-notice-fixture",
    orgName: "Session updates",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, manager, su);
  await grantSessionActions(manager, core.host.userId, [G.FULL_CONTROL, G.APPROVE, G.COMMENT], core.unitId);
}, 180_000);

afterAll(async () => {
  try {
    await core?.device.close();
  } finally {
    try {
      await su?.end();
    } finally {
      await stack?.stop();
      vi.unstubAllEnvs();
    }
  }
});

async function change(client: TestClient, id: string, following = true) {
  const res = await client.request(following ? "PUT" : "DELETE", `${path(id)}/follow`);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ sessionId: id, following });
}

async function start() {
  // Reconnect swaps the signed peer. Read from the current connection.
  const response = await manager.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    visibility: { kind: "project" },
    title: "Synthetic private task",
  });
  expect(response.status).toBe(200);
  const id = String(response.body!.id);
  const command = await core.device.command("session.start", id);
  core.device.ack(command.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  const { userId, client } = core.requester;
  expect(
    (
      await manager.request("PUT", `${path(id)}/participants/${userId}/template`, {
        template: "viewer",
        expectedRevision: 0,
      })
    ).status,
  ).toBe(200);
  await change(client, id);
  return id;
}

async function prompt(id: string) {
  const sent = await manager.request("POST", `${path(id)}/prompts`, {
    operationId: randomUUID(),
    body: "Synthetic private task",
  });
  expect(sent.status).toBe(200);
  const command = await core.device.command("prompt", id);
  core.device.ack(command.id);
  const promptId = String(command.payload.promptId);
  core.device.event(id, { type: "prompt.started", promptId });
  await deviceBarrier(core.device);
  return promptId;
}

async function complete(id: string, promptId: string) {
  core.device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  await deviceBarrier(core.device);
}

async function rows(id: string, userId = core.requester.userId, organizationId = core.organizationId) {
  return stack.built.core.db.withTenant(
    { organizationId, userId },
    async (tx) =>
      (
        await tx.execute<{
          id: string;
          kind: string;
          event: string;
          source: string;
          epoch: string;
          silent: boolean;
        }>(sql`
      select n.id,n.kind, split_part(n.dedupe_key,':',2) as event, n.source_ref_id as source,
       split_part(n.dedupe_key,':',4) as epoch,n.silent from app.notices n
       where n.organization_id=${organizationId} and n.user_id=${userId} and n.link_ref_id=${id}
       order by n.created_at,n.id`)
      ).rows,
  );
}

async function notices(client: TestClient) {
  const result = await client.request("GET", inbox);
  expect(result.status).toBe(200);
  return NoticeList.parse(result.body).items;
}

it("a Viewer receives one waiting notice but cannot decide", async () => {
  const id = await start();
  const { client, userId } = core.requester;
  await change(manager, id);
  expect((await sessionView(client, id)).viewerCan).not.toContain(G.APPROVE);
  const promptId = await prompt(id);
  const approvalId = randomUUID();
  const request = {
    type: "approval.requested",
    approvalId,
    tool: "Edit",
    summary: "Private summary",
    paths: ["secret-label.txt"],
  } as const;
  const user = await subscribeTopic(stack.baseUrl, client, `user:${userId}`);
  const shared = await subscribeTopic(stack.baseUrl, manager, `ws:${id}`);
  try {
    for (const sub of [user, shared]) expect(sub.outcome).toBe("subscribed");
    for (let i = 0; i < 2; i++) {
      core.device.event(id, request);
      await deviceBarrier(core.device);
    }
    expect(await rows(id, core.host.userId)).toMatchObject([{ kind: "approval.waiting", event: approvalId }]);
    const decisionPath = `${path(id)}/approvals/${approvalId}`;
    expect((await client.request("POST", decisionPath, { decision: "once" })).status).toBe(403);
    const waiting = await rows(id);
    expect(waiting).toMatchObject([
      { kind: "work_session.follow", event: "waiting_approval", source: approvalId, silent: false },
    ]);
    const noticeId = waiting[0]!.id;
    expect(waiting[0]!.epoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(await rows(id, core.teammate.userId)).toEqual([]);
    expect(await rows(id, core.outsider.userId, core.foreignOrg)).toEqual([]);
    const own = (await notices(client)).find((n) => n.id === noticeId);
    expect(own).toMatchObject({
      title: "A session you follow has an update",
      body: null,
      link: { kind: "work_session", sessionId: id },
    });
    expect(JSON.stringify(own)).not.toMatch(/Private summary|secret-label|Synthetic private task/);
    await user.waitFor(() => user.durable("notice.created").length === 1);
    expect(user.durable("notice.created")[0]!.data).toEqual({
      kind: "work_session.follow",
      silent: false,
      noticeId,
    });
    expect(shared.durable("notice.created")).toEqual([]);
    expect((await manager.request("POST", decisionPath, { decision: "once" })).status).toBe(200);
    const resolved = await core.device.command("approval.resolve", id);
    core.device.ack(resolved.id);
    core.device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
    await complete(id, promptId);
    await complete(id, promptId);
    await hidden(client, noticeId);
    expect((await rows(id)).filter((r) => r.event === "prompt_completed")).toMatchObject([
      { source: promptId },
    ]);
    expect((await rows(id, core.host.userId)).filter((r) => r.kind === "work_session.follow")).toMatchObject([
      { event: "prompt_completed", source: promptId },
    ]);
  } finally {
    user.close();
    shared.close();
    await change(client, id, false);
    await change(manager, id, false);
  }
}, 45_000);

it("six authorized sources, one observation each", async () => {
  const id = await start();
  const other = await start();
  const { userId, client } = core.requester;
  await change(core.teammate.client, id);
  // Only a human with both comment and read may register a mention.
  const comment = (actor: TestClient, body: Record<string, unknown>) =>
    actor.request("POST", `${path(id)}/comments`, body);
  const post = {
    operationId: randomUUID(),
    text: "Please check this change",
    mentionUserIds: [userId, userId.toUpperCase(), userId],
  };
  expect((await comment(client, post)).status).toBe(403);
  for (const person of [core.outsider, core.denied])
    expect((await comment(person.client, post)).status).toBe(404);
  for (const mentionUserIds of [
    [core.inactive.userId],
    [core.outsider.userId],
    [core.denied.userId],
    [randomUUID()],
  ]) {
    expect((await comment(manager, { ...post, mentionUserIds })).status).toBe(400);
  }
  for (const bad of [
    { text: " " },
    { text: "x".repeat(2001) },
    { operationId: null },
    { userId },
    { mentionUserIds: Array(21).fill(userId) },
  ]) {
    expect((await comment(manager, { ...post, ...bad })).status).toBe(400);
  }
  expect(
    (await comment(manager, { operationId: randomUUID(), text: "@Requester", mentionUserIds: [] })).status,
  ).toBe(200);
  expect(await rows(id)).toEqual([]);
  const [first, second] = await Promise.all([comment(manager, post), comment(manager, post)]);
  expect(first.status).toBe(200);
  expect(second).toMatchObject({ status: 200, body: first.body });
  const commentId = String(first.body!.commentId);
  expect(first.body).toMatchObject({ sessionId: id, commentId });
  expect((await comment(manager, { ...post, text: "Edited" })).status).toBe(409);
  expect(await rows(id)).toMatchObject([{ event: "mention", source: commentId }]);
  expect(await rows(id, core.teammate.userId)).toEqual([]);
  const replay = await subscribeTopic(stack.baseUrl, client, `ws:${id}`, 0);
  try {
    const posted = replay.durable("session.comment").map((f) => f.data);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({
      type: "session.comment",
      sessionId: id,
      commentId,
      userId: core.host.userId,
      text: post.text,
      mentionUserIds: [userId],
    });
    expect(posted[1]).not.toHaveProperty("following");
    expect(
      DeviceToServerFrame.safeParse({ type: "event", sessionId: id, localSeq: 1, event: posted[1] }).success,
    ).toBe(false);
  } finally {
    replay.close();
  }
  const audit = await su.query(
    "select actor_id,user_id,device_id,organization_id,session_id,result,metadata from app.audit_events where action='work_session.commented' and resource_id=$1",
    [commentId],
  );
  expect(audit.rows).toEqual([
    {
      actor_id: core.host.userId,
      user_id: core.host.userId,
      device_id: core.deviceId,
      organization_id: core.organizationId,
      session_id: id,
      result: "success",
      metadata: { operationId: post.operationId, mentionUserIds: [userId] },
    },
  ]);
  const promptId = await prompt(id);
  const approvalId = randomUUID();
  core.device.event(id, {
    type: "approval.requested",
    approvalId,
    tool: "Edit",
    paths: [],
    summary: "Review",
  });
  await deviceBarrier(core.device);
  core.device.event(id, { type: "approval.resolved", approvalId, decision: "expired" });
  await complete(id, promptId);
  expect((await rows(id)).map((r) => r.event)).toEqual(["mention", "waiting_approval", "prompt_completed"]);
  // Distinct session parks share a host occurrence, a later disconnect does not.
  const all = async () => [...(await rows(id)), ...(await rows(other))];
  const offline = async () => (await all()).filter((r) => r.event === "device_disconnected");
  for (let i = 1; i <= 2; i++) {
    const seq = core.device.seq;
    await core.device.close();
    await eventually(async () => (await sessionView(client, id)).session.status === "host_offline");
    expect(await offline()).toHaveLength(i);
    expect(
      (await rows(id, core.teammate.userId)).filter((r) => r.event === "device_disconnected"),
    ).toHaveLength(i);
    core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id, other], { steer: 1 });
    core.device.seq = seq;
    await deviceBarrier(core.device);
    expect((await sessionView(client, id)).session.status).toBe("idle");
  }
  expect(new Set((await offline()).map((r) => r.source)).size).toBe(2);
  for (const [session, status] of [
    [id, "completed"],
    [other, "failed"],
  ] as const) {
    core.device.event(session, { type: "session.state", status });
    core.device.event(session, { type: "session.state", status });
  }
  await deviceBarrier(core.device);
  expect((await all()).map((r) => r.event).sort()).toEqual([
    "device_disconnected",
    "device_disconnected",
    "mention",
    "prompt_completed",
    "task_completed",
    "task_failed",
    "waiting_approval",
  ]);
  const authorized = (await notices(client))
    .filter((n) => n.link?.kind === "work_session" && [id, other].includes(n.link.sessionId))
    .map((n) => n.follow?.event)
    .sort();
  expect(authorized).toEqual([
    "device_disconnected",
    "device_disconnected",
    "mention",
    "prompt_completed",
    "task_completed",
    "task_failed",
  ]);
  expect((await all()).filter((r) => r.event.startsWith("task_")).every((r) => r.source !== promptId)).toBe(
    true,
  );
}, 60_000);

async function count(client: TestClient) {
  const result = await client.request("GET", `${inbox}/count`);
  expect(result.status).toBe(200);
  return NoticeCount.parse(result.body).unseen;
}
async function deliverPrompt(id: string) {
  const promptId = await prompt(id);
  await complete(id, promptId);
  return promptId;
}
async function hidden(client: TestClient, id: string) {
  const result = await client.request("GET", `${inbox}/${id}`);
  expect(result.status).toBe(404);
  expect(result.body).toEqual((await client.request("GET", `${inbox}/${randomUUID()}`)).body);
  expect((await client.request("PATCH", `${inbox}/${id}`, { state: "seen" })).status).toBe(404);
  expect((await notices(client)).some((n) => n.id === id)).toBe(false);
}
it("unfollow or access loss defeats pending delivery and old links", async () => {
  const { client, userId } = core.sponsor;
  const before = await count(client);
  const id = await start();
  await change(client, id);
  await change(core.teammate.client, id);
  const sourceId = await deliverPrompt(id);
  const [first] = await rows(id, userId);
  if (!first) throw new Error("Missing committed notice");
  expect(await count(client)).toBe(before + 1);
  const visible = await client.request("GET", `${inbox}/${first.id}`);
  expect(visible.status).toBe(200);
  expect(visible.body).not.toHaveProperty("epoch");
  await hidden(core.outsider.client, first.id);
  await hidden(core.teammate.client, first.id);
  await change(client, id, false);
  await change(client, id);
  await hidden(client, first.id);
  expect(await count(client)).toBe(before);
  expect((await client.request("POST", `${inbox}/clear-all`)).body).toEqual({ count: 0 });
  await deliverPrompt(id);
  const second = (await rows(id, userId))[1]!;
  expect(second.epoch).not.toBe(first.epoch);
  // A live follow with a syntactically valid but unrelated occurrence is insufficient.
  const other = await start();
  await change(client, other);
  const epoch = (
    await su.query("select epoch from app.work_session_follows where user_id=$1 and work_session_id=$2", [
      userId,
      other,
    ])
  ).rows[0].epoch;
  const stale = await stack.built.core.db.withTenant(
    { organizationId: core.organizationId, userId: null },
    (tx) =>
      writeFollowNotice(tx, stack.built.core.notices!, {
        sessionId: other,
        userId,
        sourceId: randomUUID(),
        epoch,
        event: "prompt_completed",
      }),
  );
  await hidden(client, stale!.id);
  const unit = `/api/v1/units/${core.unitId}/members`;
  expect((await manager.request("DELETE", `${unit}/${userId}`)).status).toBe(200);
  await hidden(client, second.id);
  expect((await manager.request("POST", unit, { userId, role: "member" })).status).toBe(200);
  await hidden(client, second.id);
  expect(await count(client)).toBe(before);
  const peer = (await notices(core.teammate.client)).filter(
    (n) => n.link?.kind === "work_session" && n.link.sessionId === id,
  );
  expect(peer).toHaveLength(2);
  expect(visible.body).toMatchObject({
    follow: { recipientId: userId, sourceId, event: "prompt_completed" },
  });
  expect(JSON.stringify(visible.body)).not.toContain(core.teammate.userId);
}, 45_000);

it("rechecks muted and withdrawn sources before a digest and again after composition", async () => {
  const { client, userId } = core.sponsor;
  const pref = "/api/v1/me/notice-preferences";
  const mute = "/api/v1/me/notice-mutes";
  const kind = "work_session.follow";
  const id = await start();
  const live = await start();
  await change(client, id);
  await change(client, live);
  const before = await count(client);
  expect((await client.request("PUT", pref, { digestEnabled: true })).status).toBe(200);
  try {
    expect((await client.request("POST", mute, { kind })).status).toBe(204);
    await deliverPrompt(id);
    expect(await rows(id, userId)).toEqual([]);
    expect((await client.request("DELETE", `${mute}/${kind}`)).status).toBe(204);
    await deliverPrompt(id);
    expect(await rows(id, userId)).toMatchObject([{ silent: true }]);
    expect(await count(client)).toBe(before);
    await change(client, id, false);
    const digest = async () =>
      (await client.request("POST", "/api/v1/test/notices/digest-now")).body!.noticeId;
    expect(await digest()).toBeNull();
    await change(client, id);
    await deliverPrompt(id);
    await deliverPrompt(live);
    const summary = String(await digest());
    const open = async () => (await client.request("GET", `${inbox}/${summary}`)).body;
    expect(await open()).toMatchObject({ title: "Daily summary: 2 notices" });
    await change(client, id, false);
    expect(await open()).toMatchObject({
      title: "Daily summary: 1 notice",
      body: "• A session you follow has an update",
    });
    expect(await count(client)).toBe(before + 1);
    await change(client, live, false);
    await hidden(client, summary);
    expect(await count(client)).toBe(before);
  } finally {
    await client.request("PUT", pref, { digestEnabled: false });
  }
}, 45_000);

it("suppresses stale snooze and native delivery while keeping a current installation eligible", async () => {
  const { client, userId } = core.sponsor;
  const { organizationId } = core;
  const identity = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  const mobile = await mobileUser(
    stack.baseUrl,
    identity.user.email.split("@")[0],
    "yet-another-long-password",
  );
  await registerInstallation(mobile);
  const id = await start();
  await change(client, id);
  const queued = async () => {
    const sourceId = await deliverPrompt(id);
    const noticeId = (await rows(id, userId)).find((n) => n.source === sourceId)!.id;
    const deliveries = await su.query("select id from app.native_deliveries where notice_id=$1", [noticeId]);
    expect(deliveries.rows).toHaveLength(1);
    return { noticeId, deliveryId: String(deliveries.rows[0].id) };
  };
  let sent = 0;
  const fire = async (deliveryId: string, recipient = userId) =>
    runNativeAlert(
      stack.built.core,
      stack.built.approvals,
      { organizationId, userId: recipient, deliveryId },
      async () => {
        sent++;
        return "accepted";
      },
    );
  const current = await queued();
  await fire(current.deliveryId, core.teammate.userId);
  expect(sent).toBe(0);
  await fire(current.deliveryId);
  expect(sent).toBe(1);
  const stale = await queued();
  const snooze = { state: "snoozed", snoozedUntil: new Date(Date.now() + 3600000).toISOString() };
  expect((await client.request("PATCH", `${inbox}/${current.noticeId}`, snooze)).status).toBe(200);
  await change(client, id, false);
  await change(client, id);
  await fire(stale.deliveryId);
  expect(sent).toBe(1);
  expect(
    (await su.query("select state from app.native_deliveries where id=$1", [stale.deliveryId])).rows,
  ).toEqual([{ state: "skipped" }]);
  await su.query("update app.notices set snoozed_until=now()-interval '1 minute' where id=$1", [
    current.noticeId,
  ]);
  await runUnsnooze(stack.built.core, { organizationId, noticeId: current.noticeId });
  expect(
    (
      await su.query(
        "select 1 from app.stream_events where stream_id=$1 and type='notice.updated' and payload->>'noticeId'=$2 and payload->>'returned'='true'",
        [`user:${userId}`, current.noticeId],
      )
    ).rowCount,
  ).toBe(0);
  await hidden(client, current.noticeId);
}, 45_000);
