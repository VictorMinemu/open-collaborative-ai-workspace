import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  Notice,
  NoticeList,
  WorkAlertNotice,
  workspaceOperation,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { eventually, FakeDevice } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";

let stack: TestStack;
let manager: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const session = (id: string) => `/api/v1/work-sessions/${id}`;
const inbox = "/api/v1/me/notices";

beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  manager = new TestClient(stack.baseUrl);
  expect(
    (
      await manager.request("POST", "/api/v1/setup", {
        token: TEST_SETUP_TOKEN,
        name: "Synthetic manager",
        email: "manager@example.test",
        password: randomUUID(),
        orgName: "Desktop alerts",
      })
    ).status,
  ).toBe(200);
  core = await workSessionCore(stack, manager, su);
  await grantSessionActions(manager, core.host.userId, [G.FULL_CONTROL, G.APPROVE, G.COMMENT], core.unitId);
});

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

async function follow(client: TestClient, id: string, following = true) {
  const result = await client.request(following ? "PUT" : "DELETE", `${session(id)}/follow`);
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ sessionId: id, following });
}

async function start() {
  const resultStart = await manager.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    visibility: { kind: "project" },
    title: "Synthetic session",
  });
  expect(resultStart.status).toBe(200);
  const id = String(resultStart.body!.id);
  const command = await core.device.command("session.start", id);
  core.device.ack(command.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  const { userId, client } = core.requester;
  const result = await manager.request("PUT", `${session(id)}/participants/${userId}/template`, {
    template: "viewer",
    expectedRevision: 0,
  });
  expect(result.status).toBe(200);
  await follow(client, id);
  return id;
}

async function list(client: TestClient) {
  const result = await client.request("GET", inbox);
  expect(result.status).toBe(200);
  return NoticeList.parse(result.body).items;
}

async function read(client: TestClient, id: string) {
  const result = await client.request("GET", `${inbox}/${id}`);
  expect(result.status).toBe(200);
  return Notice.parse(result.body);
}

async function hidden(client: TestClient, id: string) {
  const result = await client.request("GET", `${inbox}/${id}`);
  expect(result.status).toBe(404);
  expect(result.body).toEqual((await client.request("GET", `${inbox}/${randomUUID()}`)).body);
}

it("binds a completed task once to each current follower and never to another account or tenant", async () => {
  const id = await start();
  const { userId, client } = core.requester;
  const peer = core.teammate;
  await follow(peer.client, id);
  expect((await sessionView(client, id)).viewerCan).not.toContain(G.APPROVE);
  const feed = await subscribeTopic(stack.baseUrl, client, `user:${userId}`);
  try {
    expect(feed.outcome).toBe("subscribed");
    for (let attempt = 0; attempt < 2; attempt++) {
      core.device.event(id, { type: "session.state", status: "completed" });
      await deviceBarrier(core.device);
    }
    await feed.waitFor(() => feed.durable("notice.created").length === 1);
    const notices = (await list(client)).filter((item) => item.follow?.event === "task_completed");
    expect(notices).toHaveLength(1);
    const notice = await read(client, notices[0]!.id);
    expect(feed.durable("notice.created").map((frame) => frame.data)).toEqual([
      { noticeId: notice.id, kind: "work_session.follow", silent: false },
    ]);
    expect(notice).toMatchObject({
      kind: "work_session.follow",
      source: "system",
      silent: false,
      title: "A session you follow has an update",
      body: null,
      follow: { recipientId: userId, sourceId: expect.any(String), event: "task_completed" },
      link: { kind: "work_session", sessionId: id },
    });
    const others = (await list(peer.client)).filter((item) => item.follow?.event === "task_completed");
    expect(others).toHaveLength(1);
    expect(others[0]?.id).not.toBe(notice.id);
    expect((await read(peer.client, others[0]!.id)).follow).toEqual({
      ...notice.follow,
      recipientId: peer.userId,
    });
    for (const other of [peer.client, manager, core.denied.client, core.outsider.client]) {
      await hidden(other, notice.id);
    }
    expect((await alertRead(client, notice.id)).notice).toEqual(notice);
    await follow(client, id, false);
    await follow(client, id);
    await hidden(client, notice.id);
    await noAlert(client, notice.id);
    expect((await read(peer.client, others[0]!.id)).follow?.sourceId).toBe(notice.follow?.sourceId);
  } finally {
    feed.close();
  }
});

const alertPath = (id: string) => `${inbox}/${id}?workAlert=1`;

async function alertRead(client: TestClient, id: string) {
  const res = await client.request("GET", alertPath(id));
  expect(res.status).toBe(200);
  return WorkAlertNotice.parse(res.body);
}

async function noAlert(client: TestClient, id: string) {
  const res = await client.request("GET", alertPath(id));
  expect(res.status).toBe(404);
  expect(res.body).toEqual((await client.request("GET", alertPath(randomUUID()))).body);
}

it("uses the exact pending approval for its authorized recipient and keeps legacy reads unchanged", async () => {
  const id = await start();
  const { client, userId } = core.requester;
  await follow(manager, id);
  const sent = await manager.request("POST", `${session(id)}/prompts`, {
    body: "Synthetic prompt",
    operationId: randomUUID(),
  });
  expect(sent.status).toBe(200);
  const command = await core.device.command("prompt", id);
  core.device.ack(command.id);
  const promptId = String(command.payload.promptId);
  core.device.event(id, { type: "prompt.started", promptId });
  const approvalId = randomUUID();
  core.device.event(id, {
    type: "approval.requested",
    approvalId,
    tool: "Edit",
    paths: ["private.txt"],
    summary: "Synthetic private context",
  });
  await deviceBarrier(core.device);
  const rows = (await list(manager)).filter(
    (row) => row.link?.kind === "work_approval" && row.link.sessionId === id,
  );
  expect(rows).toHaveLength(1);
  const legacy = await read(manager, rows[0]!.id);
  expect(legacy).toEqual(rows[0]);
  expect(legacy).not.toHaveProperty("workApproval");
  const route = alertPath(legacy.id);
  const response = await manager.request("GET", route);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    notice: legacy,
    workApproval: { recipientId: core.host.userId, approvalId },
  });
  expect(WorkAlertNotice.safeParse(legacy).success).toBe(false);
  expect(workspaceOperation("GET", route)?.reply.safeParse(response.body).success).toBe(true);
  expect(workspaceOperation("GET", route)?.reply.safeParse(legacy).success).toBe(false);
  expect(workspaceOperation("GET", `${inbox}/${legacy.id}`)?.reply.safeParse(response.body).success).toBe(
    false,
  );
  expect(workspaceOperation("GET", `${inbox}/${legacy.id}`)?.reply.safeParse(legacy).success).toBe(true);
  for (const suffix of ["workAlert=0", "workAlert=1&other=1", "workAlert=1&workAlert=1", "url=elsewhere"]) {
    const path = `${inbox}/${legacy.id}?${suffix}`;
    expect(workspaceOperation("GET", path)).toBeNull();
    expect((await manager.request("GET", path)).status).toBe(400);
  }
  expect(workspaceOperation("PATCH", route)).toBeNull();
  const follower = (await list(client)).find((row) => row.follow?.sourceId === approvalId)!;
  expect((await alertRead(client, follower.id)).notice.follow).toEqual({
    recipientId: userId,
    sourceId: approvalId,
    event: "waiting_approval",
  });
  expect(
    WorkAlertNotice.safeParse({ notice: follower, workApproval: { recipientId: userId, approvalId } })
      .success,
  ).toBe(false);
  expect(WorkAlertNotice.safeParse({ notice: legacy }).success).toBe(false);
  for (const other of [client, core.teammate.client, core.outsider.client]) await noAlert(other, legacy.id);
  // A valid pending source from a different session is still the wrong link.
  const peer = core.sponsor;
  await grantSessionActions(manager, peer.userId, [G.APPROVE], core.unitId);
  for (const [dedupeKey, sessionId] of [
    [`work_approval:${approvalId}`, randomUUID()],
    [`approval:${approvalId}`, id],
    [`work_approval:${approvalId}:extra`, id],
    [`work_approval:${randomUUID()}`, id],
  ] as const) {
    const mismatched = await stack.built.core.db.withTenant(
      { organizationId: core.organizationId, userId: null },
      (tx) =>
        stack.built.core.notices!.write(tx, {
          userId: peer.userId,
          kind: "approval.waiting",
          title: "Your approval is needed",
          dedupeKey,
          link: { kind: "work_approval", sessionId },
        }),
    );
    expect(mismatched).not.toBeNull();
    await noAlert(peer.client, mismatched!.id);
  }
  const decision = `${session(id)}/approvals/${approvalId}`;
  expect((await client.request("POST", decision, { decision: "once" })).status).toBe(403);
  const deny = await manager.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.host.userId,
    permission: G.APPROVE,
    effect: "deny",
  });
  expect(deny.status).toBe(200);
  try {
    await noAlert(manager, legacy.id);
    expect((await sessionView(manager, id)).session.id).toBe(id);
    expect((await alertRead(client, follower.id)).notice.id).toBe(follower.id);
  } finally {
    expect((await manager.request("DELETE", `/api/v1/permission-rules/${deny.body!.id}`)).status).toBe(200);
  }
  expect((await manager.request("POST", decision, { decision: "once" })).status).toBe(200);
  const resolved = await core.device.command("approval.resolve", id);
  core.device.ack(resolved.id);
  core.device.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  core.device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
  await deviceBarrier(core.device);
  await noAlert(manager, legacy.id);
  await noAlert(client, follower.id);
  const prompt = (await list(client)).find((row) => row.follow?.sourceId === promptId)!;
  expect(prompt.follow?.event).toBe("prompt_completed");
  await noAlert(client, prompt.id);
  await follow(client, id, false);
  await follow(manager, id, false);
});

it("keeps a targeted mention distinct from task failure and rechecks current delivery settings", async () => {
  const id = await start();
  const { userId, client } = core.requester;
  await follow(core.teammate.client, id);
  const comment = { operationId: randomUUID(), text: "Private comment", mentionUserIds: [userId, userId] };
  const post = await manager.request("POST", `${session(id)}/comments`, comment);
  expect(post.status).toBe(200);
  expect((await manager.request("POST", `${session(id)}/comments`, comment)).body).toEqual(post.body);
  core.device.event(id, { type: "session.state", status: "failed" });
  core.device.event(id, { type: "session.state", status: "failed" });
  await deviceBarrier(core.device);
  const forSession = async (person: TestClient) =>
    (await list(person)).filter((n) => n.link?.kind === "work_session" && n.link.sessionId === id);
  const items = await forSession(client);
  expect(items.map((n) => n.follow?.event).sort()).toEqual(["mention", "task_failed"]);
  expect((await forSession(core.teammate.client)).map((n) => n.follow?.event)).toEqual(["task_failed"]);
  const mention = items.find((n) => n.follow?.event === "mention")!;
  expect((await alertRead(client, mention.id)).notice.follow).toEqual({
    recipientId: userId,
    sourceId: post.body!.commentId,
    event: "mention",
  });
  for (const item of items) {
    const dto = await alertRead(client, item.id);
    expect(JSON.stringify(dto)).not.toMatch(/Private comment|Synthetic session|dedupe|epoch/);
    await noAlert(core.outsider.client, item.id);
    await noAlert(core.teammate.client, item.id);
  }
  for (const [route, off, on] of [
    ["/api/v1/notification-prefs", { desktopEnabled: false }, { desktopEnabled: true }],
    [
      "/api/v1/notification-prefs",
      { dndUntil: new Date(Date.now() + 60_000).toISOString() },
      { dndUntil: null },
    ],
    ["/api/v1/me/notice-preferences", { digestEnabled: true }, { digestEnabled: false }],
  ] as const) {
    expect((await client.request("PUT", route, off)).status).toBe(200);
    try {
      await noAlert(client, mention.id);
    } finally {
      expect((await client.request("PUT", route, on)).status).toBe(200);
    }
    expect((await alertRead(client, mention.id)).notice.id).toBe(mention.id);
  }
  const mutes = "/api/v1/me/notice-mutes";
  expect((await client.request("POST", mutes, { kind: "work_session.follow" })).status).toBe(204);
  try {
    await noAlert(client, mention.id);
  } finally {
    expect((await client.request("DELETE", `${mutes}/work_session.follow`)).status).toBe(204);
  }
  expect((await client.request("PATCH", `${inbox}/${mention.id}`, { state: "seen" })).status).toBe(200);
  await noAlert(client, mention.id);
});

it("coalesces two parked sessions by disconnect episode and permits a second disconnect", async () => {
  const ids = [await start(), await start()];
  const { client } = core.requester;
  const peer = core.teammate.client;
  for (const id of ids) await follow(peer, id);
  const sources = new Set<string>();
  for (let episode = 1; episode <= 2; episode++) {
    const seq = core.device.seq;
    await core.device.close();
    await eventually(async () => (await sessionView(client, ids[0]!)).session.status === "host_offline");
    for (const person of [client, peer]) {
      const rows = (await list(person)).filter((n) => n.follow?.event === "device_disconnected");
      expect(rows).toHaveLength(episode);
      for (const row of rows) {
        const item = (await alertRead(person, row.id)).notice;
        expect(item.link?.kind === "work_session" && ids.includes(item.link.sessionId)).toBe(true);
        sources.add(item.follow!.sourceId);
      }
    }
    expect(sources.size).toBe(episode);
    core.device = await FakeDevice.connect(stack.baseUrl, core.token, ids, { steer: 1 });
    core.device.seq = seq;
    await deviceBarrier(core.device);
    for (const id of ids) expect((await sessionView(client, id)).session.status).toBe("idle");
  }
});
