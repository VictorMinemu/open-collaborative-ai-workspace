import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  Id,
  MeResponse,
  type ServerFrame,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { eventually } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";

let stack: TestStack;
let manager: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const sessionPath = (id: string) => `/api/v1/work-sessions/${id}`;
const denied = "permission.denied";
const changed = "work_session.access_changed";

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
    orgName: "Decisions",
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

async function watch(person: typeof core.host, id?: string) {
  const { userId, client } = person;
  const topic = `user:${userId}`;
  const topics = id ? [topic, `ws:${id}`] : [topic];
  const ws = new WebSocket(
    `${stack.baseUrl.replace("http:", "ws:")}/ws`,
    [WS_PROTOCOL, WS_AUTH_PROTOCOL_PREFIX + (await client.token())],
    { headers: { origin: WEB_ORIGIN } },
  );
  const frames: ServerFrame[] = [];
  ws.on("message", (data) => frames.push(JSON.parse(String(data)) as ServerFrame));
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    for (const target of topics) {
      ws.send(JSON.stringify({ op: "sub", topic: target, afterSeq: 0 }));
      await eventually(async () => frames.some((f) => f.op === "subscribed" && f.topic === target));
    }
    function notices(type: string) {
      return frames.flatMap((f) => ((f.op === "eph" || f.op === "ev") && f.type === type ? [f] : []));
    }
    return {
      topic,
      frames,
      notices,
      close: () => ws.close(),
      async barrier() {
        const marker = randomUUID();
        await stack.built.core.realtime.publishEphemeral(topic, "test.complete", marker);
        await eventually(async () => notices("test.complete").some((e) => e.data === marker));
      },
    };
  } catch (e) {
    ws.close();
    throw e;
  }
}

const audits = async (userId: string, id: string) =>
  (
    await su.query(
      `
  select actor_id,user_id,organization_id,session_id,device_id,resource_type,resource_id,result,metadata,occurred_at is not null as timed
  from app.audit_events where action='authz.denied' and actor_id=$1 and session_id=$2 order by occurred_at`,
      [userId, id],
    )
  ).rows;
const assign = (id: string, userId: string, template: string, expectedRevision = 0) =>
  manager.request("PUT", `${sessionPath(id)}/participants/${userId}/template`, {
    template,
    expectedRevision,
  });

it("one private denial survives rollback and a hidden session stays silent", async () => {
  const id = await start();
  const { requester, teammate, denied: outside, outsider: foreign } = core;
  const path = sessionPath(id);
  await submitPrompt(manager, id);
  const cmd = await core.device.command("prompt", id);
  core.device.ack(cmd.id);
  const queued = await submitPrompt(manager, id);
  const original = (await sessionView(requester.client, id)).prompts.find((p) => p.id === queued);
  expect(original?.status).toBe("queued");
  expect((await assign(id, requester.userId, "viewer")).status).toBe(200);
  const identity = MeResponse.parse((await requester.client.request("GET", "/api/v1/me")).body);
  const target = await watch(requester, id);
  const peer = await watch(teammate, id);
  try {
    const res = await requester.client.request("PATCH", `${path}/prompts/${queued}`, { body: randomUUID() });
    expect(res.status).toBe(403);
    expect((await sessionView(requester.client, id)).prompts.find((p) => p.id === queued)).toEqual(original);
    const rows = await audits(requester.userId, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_id: requester.userId,
      user_id: requester.userId,
      organization_id: core.organizationId,
      device_id: core.deviceId,
      resource_type: "work_session",
      resource_id: id,
      session_id: id,
      result: "denied",
      timed: true,
      metadata: { permission: G.PROMPT, method: "PATCH", authenticationSessionId: identity.sessionId },
    });
    await target.barrier();
    const denialId = Id.parse((res.body!.error as { denialId: string }).denialId);
    expect(target.notices(denied)).toEqual([
      {
        op: "eph",
        topic: target.topic,
        type: denied,
        data: { denialId, sessionId: id, action: G.PROMPT, reason: "not_allowed" },
      },
    ]);
    for (const method of ["GET", "HEAD"]) {
      const hidden = await requester.client.request(method, `${path}/diff`);
      const unknown = await requester.client.request(method, `${sessionPath(randomUUID())}/diff`);
      expect(hidden.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(hidden.body).toEqual(unknown.body);
    }
    const all = await audits(requester.userId, id);
    expect(all.map((event) => event.metadata.method)).toEqual(["PATCH", "GET", "HEAD"]);
    await target.barrier();
    expect(target.notices(denied).map((f) => [f.op, f.topic, (f.data as { action: string }).action])).toEqual(
      [
        ["eph", target.topic, G.PROMPT],
        ["eph", target.topic, G.DIFF_VIEW],
        ["eph", target.topic, G.DIFF_VIEW],
      ],
    );
    for (const member of [outside, foreign]) {
      const privateFeed = await watch(member);
      try {
        const missing = await member.client.request("GET", sessionPath(randomUUID()));
        const real = await member.client.request("GET", path);
        expect([real.status, missing.status]).toEqual([404, 404]);
        expect(real.body).toEqual(missing.body);
        await privateFeed.barrier();
        expect(privateFeed.notices(denied)).toHaveLength(0);
        expect(await audits(member.userId, id)).toHaveLength(member === outside ? 1 : 0);
      } finally {
        privateFeed.close();
      }
    }
    await peer.barrier();
    expect(peer.notices(denied)).toHaveLength(0);
    const replay = await watch(requester, id);
    try {
      await replay.barrier();
      expect(replay.notices(denied)).toHaveLength(0);
    } finally {
      replay.close();
    }
  } finally {
    target.close();
    peer.close();
  }
}, 45_000);

it("rechecks retained readers on template and policy changes before releasing session updates", async () => {
  const id = await start();
  const person = core.teammate;
  const reader = await watch(person, id);
  try {
    expect((await assign(id, person.userId, "collaborator")).status).toBe(200);
    await eventually(async () => reader.notices(changed).length > 0);
    const first = reader.notices(changed)[0]!;
    expect(first).toEqual({ op: "eph", type: changed, topic: reader.topic, data: { sessionId: id } });
    await eventually(async () =>
      reader.frames.some((f) => f.op === "ev" && f.type === "work_session.visibility_changed"),
    );
    const visibility = reader.frames.find(
      (f) => f.op === "ev" && f.type === "work_session.visibility_changed",
    )!;
    expect(reader.frames.indexOf(first)).toBeLessThan(reader.frames.indexOf(visibility));
    const before = reader.notices(changed).length;
    const deny = async (permission: string) => {
      const result = await manager.request("POST", "/api/v1/permission-rules", {
        effect: "deny",
        permission,
        subjectKind: "user",
        subjectId: person.userId,
        scopeUnitId: core.unitId,
      });
      expect(result.status).toBe(200);
      return Id.parse(result.body!.id);
    };
    const noPrompt = await deny(G.PROMPT);
    await eventually(async () => reader.notices(changed).length > before);
    expect((await sessionView(person.client, id)).viewerCan).not.toContain(G.PROMPT);
    const noRead = await deny(G.VIEW);
    await eventually(async () => reader.frames.some((f) => f.op === "revoked" && f.topic === `ws:${id}`));
    const count = reader.notices(changed).length;
    expect((await person.client.request("GET", sessionPath(id))).status).toBe(404);
    await reader.barrier();
    expect(reader.notices(denied)).toHaveLength(0);
    expect(reader.notices(changed)).toHaveLength(count);
    for (const rule of [noRead, noPrompt])
      expect((await manager.request("DELETE", `/api/v1/permission-rules/${rule}`)).status).toBe(200);
  } finally {
    reader.close();
  }
}, 45_000);

it("audits a returned participant refusal once without publishing it to the session", async () => {
  const id = await start();
  const feed = await watch(core.host, id);
  try {
    const res = await assign(id, core.host.userId, "viewer");
    expect(res.status).toBe(403);
    expect((res.body!.error as { code: string }).code).toBe("participant_protected");
    await feed.barrier();
    expect(await audits(core.host.userId, id)).toHaveLength(1);
    expect(feed.notices(denied)).toEqual([
      {
        op: "eph",
        topic: feed.topic,
        type: denied,
        data: { sessionId: id, denialId: expect.any(String), action: G.FULL_CONTROL, reason: "not_allowed" },
      },
    ]);
  } finally {
    feed.close();
  }
});
