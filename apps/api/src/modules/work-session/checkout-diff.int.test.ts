import { randomUUID } from "node:crypto";
import { EventTypes, WORK_SESSION_GRAINS as G, WorkSessionChanges, WorkSessionDiff } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import { invite, pairDevice, setAudience, shareDevice } from "../../testing-workzone";

let stack: TestStack;
let owner: TestClient;
let reader: Awaited<ReturnType<typeof invite>>;
let organizationId: string;
let ownerId: string;
let deviceId: string;
let token: string;
let peer: FakeDevice;
let sessionId: string;
const projectLocalId = "lp_checkout";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const changes = {
  projectLocalId,
  branch: "feature",
  baseState: "commit",
  baseSha,
  headSha,
  dirty: true,
  truncated: false,
  files: [{ path: "src/index.ts", status: "modified", additions: 1, deletions: 0 }],
};
const patch = "diff --git a/src/index.ts b/src/index.ts\n+synthetic change\n";
const url = () => `/api/v1/work-sessions/${sessionId}/diff`;

async function open(material: string, sessions?: string[]) {
  const device = await FakeDevice.openPaired(stack.baseUrl, material);
  device.send({
    type: "hello",
    protocolVersion: 1,
    device: { name: "Checkout peer", platform: "linux" },
    runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
    checkout: 1,
    ...(sessions ? { sessions } : {}),
  });
  expect(await device.next(() => true)).toMatchObject({ type: "welcome", checkout: 1, drain: 1 });
  return device;
}

async function barrier(device = peer) {
  const requestId = randomUUID();
  device.send({ type: "drain", requestId });
  expect(await device.next((f) => f.type === "error" || f.type === "drain.ack")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

// Read through the application role, even for the negative persistence checks.
async function state() {
  return stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const result = await tx.execute(sql`select branch, diff_stat, checkout_admission,
     (select count(*)::int from app.stream_events where stream_id=${`ws:${sessionId}`}
     and type='work_session.changes') as summaries from app.work_sessions where id=${sessionId}`);
    return result.rows[0];
  });
}

beforeAll(async () => {
  stack = await startTestStack();
  owner = new TestClient(stack.baseUrl);
  const setup = await owner.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    email: "diff@example.test",
    password: "synthetic-only-password",
    orgName: "Checkout diff fixtures",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body!.organization as { id: string }).id;
  ownerId = (setup.body!.user as { id: string }).id;
  reader = await invite(stack, owner, "reader@example.test", "Reader", "developer");
  await grantSessionActions(owner, ownerId, [G.DIFF_VIEW]);
  await grantSessionActions(owner, reader.userId, [G.DIFF_VIEW]);
  ({ deviceId, token } = await pairDevice(stack, owner, "Checkout peer"));
  await shareDevice(owner, deviceId, reader.userId, "acceptEdits");
  peer = await open(token);
  peer.send({
    type: "projects.sync",
    projects: [{ localId: projectLocalId, name: "Checkout", gitRemote: null, defaultBranch: "main" }],
  });
  await peer.next((f) => f.type === "projects.ack");
  const projects = (await owner.request("GET", "/api/v1/projects")).body!.projects as { id: string }[];
  const start = await owner.request("POST", "/api/v1/work-sessions", {
    projectId: projects[0]!.id,
    runtime: "claude-code",
  });
  expect(start.status).toBe(200);
  sessionId = start.body!.id as string;
  const cmd = await peer.command("session.start", sessionId);
  peer.event(
    sessionId,
    {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: "fixture",
      startCommandId: cmd.id,
      checkout: { kind: "commit", baseSha },
    },
    1,
  );
  peer.ack(cmd.id);
  await barrier();
  expect(await state()).toMatchObject({ checkout_admission: { kind: "commit", baseSha } });
}, 180_000);

afterAll(async () => {
  await peer?.close();
  await stack?.stop();
});

function frame(requestId: string, overrides: Record<string, unknown> = {}) {
  return { type: "diff.result", requestId, sessionId, ...changes, patch, ...overrides };
}

async function pending(client = owner) {
  const response = client.request("GET", url());
  const cmd = await peer.command("diff.request", sessionId);
  expect(cmd.payload).toEqual({ projectLocalId });
  return { response, requestId: cmd.id };
}

it("returns the admitted base and current commit once, with an authorized patch", async () => {
  const { response, requestId } = await pending();
  peer.send(frame(requestId));
  peer.ack(requestId);
  await barrier();
  const result = await response;
  expect(result.status).toBe(200);
  expect(WorkSessionDiff.parse(result.body)).toMatchObject({ ...changes, patch });
  const before = await state();
  expect(before).toMatchObject({ branch: "feature", diff_stat: { files: 1, additions: 1, deletions: 0 } });
  peer.send(frame(requestId, { branch: "duplicate" }));
  await barrier();
  expect(await state()).toEqual(before);
});

it("delivers the identical base only in the requesting viewer’s bounded summary", async () => {
  const frames: unknown[] = [];
  const other: unknown[] = [];
  const listen = (topic: string, events: unknown[]) =>
    stack.built.core.realtime.listen(topic, (frame) => {
      if ((frame.op === "eph" || frame.op === "ev") && frame.type === EventTypes.workSessionChanges)
        events.push(frame.data);
    });
  const stop = await Promise.all([
    listen(`user:${ownerId}`, frames),
    listen(`user:${reader.userId}`, other),
    listen(`ws:${sessionId}`, other),
  ]);
  try {
    const { response, requestId } = await pending();
    peer.ack(requestId);
    peer.send(frame(requestId));
    await barrier();
    expect((await response).status).toBe(200);
    await eventually(async () => frames.length > 0);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ sessionId });
    expect(WorkSessionChanges.parse(frames[0])).toMatchObject(changes);
    expect(frames[0]).not.toHaveProperty("patch");
    expect(other).toEqual([]);
  } finally {
    await Promise.all(stop.map((unsub) => unsub()));
  }
});

it("rechecks the audience after waiting and discards changes before recording a summary", async () => {
  await setAudience(owner, sessionId, { kind: "people", userIds: [reader.userId] });
  const { response, requestId } = await pending(reader.client);
  const before = await state();
  await setAudience(owner, sessionId, { kind: "owner" });
  peer.send(frame(requestId, { branch: "withdrawn" }));
  peer.ack(requestId);
  await barrier();
  const result = await response;
  expect(result.status).toBe(404);
  expect(result.body).not.toHaveProperty("patch");
  expect(await state()).toEqual(before);
  expect((await reader.client.request("GET", url())).status).toBe(404);
});

it("reloads policy if an explicit deny arrives after the authenticated reply, before the route resumes", async () => {
  await setAudience(owner, sessionId, { kind: "people", userIds: [reader.userId] });
  const setup = new pg.Client({ connectionString: stack.db.superuserUrl });
  await setup.connect();
  const deny = randomUUID();
  const hub = stack.built.deviceHub;
  const subscribe = hub.waitForDiff.bind(hub);
  const held = vi.spyOn(hub, "waitForDiff").mockImplementationOnce(async (...args) => {
    const waiter = await subscribe(...args);
    return {
      ...waiter,
      wait: async () => {
        const accepted = await waiter.wait();
        expect(accepted).toMatchObject({ requestId: args[0], sessionId });
        await setup.query(
          `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect)
         values ($1,$2,'user',$3,'work_session.read','deny')`,
          [deny, organizationId, reader.userId],
        );
        return accepted;
      },
    };
  });
  try {
    const before = await state();
    const { response, requestId } = await pending(reader.client);
    peer.send(frame(requestId, { branch: "late" }));
    await barrier();
    const result = await response;
    expect(result.status).toBe(404);
    expect(result.body).not.toHaveProperty("patch");
    expect(await state()).toEqual(before);
    expect((await reader.client.request("GET", url())).status).toBe(404);
  } finally {
    held.mockRestore();
    await setup.query("delete from app.permission_rules where id=$1", [deny]);
    await setup.end();
  }
});

it("drops a late answer after the daemon reports an unavailable tree", async () => {
  const before = await state();
  const { response, requestId } = await pending();
  peer.ack(requestId, false, "checkout_unavailable");
  peer.send(frame(requestId, { branch: "late" }));
  await barrier();
  const result = await response;
  expect(result.status).toBe(409);
  expect(result.body).not.toHaveProperty("patch");
  expect(await state()).toEqual(before);
});

it.each([
  ["session", { sessionId: randomUUID() }],
  ["project", { projectLocalId: "lp_other" }],
  ["admission", { baseSha: "c".repeat(40) }],
  ["missing admission", { baseState: "unknown", baseSha: undefined }],
  [
    "host path in patch",
    { patch: "diff --git a/src/index.ts b/src/index.ts\n+open('/private/var/synthetic/private.txt')\n" },
  ],
])(
  "refuses a conflicting %s and consumes the request without updating session state",
  async (_, overrides) => {
    const before = await state();
    const { response, requestId } = await pending();
    peer.send(frame(requestId, { branch: "invalid", ...overrides }));
    peer.send(frame(requestId));
    peer.ack(requestId);
    await barrier();
    const result = await response;
    expect(result.status).toBe(409);
    expect(result.body).not.toHaveProperty("patch");
    expect(await state()).toEqual(before);
  },
);

it("does not accept a rename source or patch header outside the working copy", async () => {
  const before = await state();
  const { response, requestId } = await pending();
  for (const bad of [
    { files: [{ ...changes.files[0], status: "renamed", oldPath: "../outside.ts" }] },
    { patch: "diff --git a/src/index.ts b/../../outside.ts\n" },
  ]) {
    peer.send(frame(requestId, bad));
    expect(await peer.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
  }
  peer.ack(requestId, false, "checkout_unavailable");
  await barrier();
  expect((await response).status).toBe(409);
  expect(await state()).toEqual(before);
});

it("keeps automatic post-turn observers bounded and private patches out of the stream", async () => {
  const prompt = await owner.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
    body: "Test automatic summary",
  });
  expect(prompt.status).toBe(200);
  const cmd = await peer.command("prompt", sessionId);
  peer.ack(cmd.id);
  const promptId = cmd.payload.promptId;
  peer.event(sessionId, { type: "prompt.started", promptId }, 2);
  peer.event(
    sessionId,
    { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } },
    3,
  );
  const request = await peer.command("diff.request", sessionId);
  expect(request.payload).toEqual({});
  peer.send(frame(request.id, { branch: "automatic" }));
  peer.ack(request.id);
  await barrier();
  const before = await state();
  expect(before).toMatchObject({ branch: "automatic", summaries: 1 });
  const event = await stack.built.core.db.withTenant({ organizationId, userId: ownerId }, async (tx) => {
    const result =
      await tx.execute(sql`select payload from app.stream_events where stream_id=${`ws:${sessionId}`}
        and type='work_session.changes' order by seq desc limit 1`);
    return result.rows[0]?.payload;
  });
  expect(event).toEqual({ invalidated: true });
  peer.send(frame(request.id, { branch: "duplicate" }));
  await barrier();
  expect(await state()).toEqual(before);
});

it("keeps an unrecorded historical base unknown even with a current commit", async () => {
  const legacy = await FakeDevice.connect(
    stack.baseUrl,
    (await pairDevice(stack, owner, "Historical")).token,
  );
  try {
    legacy.send({
      type: "projects.sync",
      projects: [{ localId: "lp_old", name: "Historical", gitRemote: null, defaultBranch: "main" }],
    });
    await legacy.next((f) => f.type === "projects.ack");
    const projects = (await owner.request("GET", "/api/v1/projects")).body!.projects as {
      id: string;
      name: string;
    }[];
    const create = await owner.request("POST", "/api/v1/work-sessions", {
      projectId: projects.find((p) => p.name === "Historical")!.id,
      runtime: "claude-code",
    });
    expect(create.status).toBe(200);
    const id = create.body!.id as string;
    const start = await legacy.command("session.start", id);
    legacy.ack(start.id);
    legacy.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: "legacy" }, 1);
    await barrier(legacy);
    const request = () => owner.request("GET", `/api/v1/work-sessions/${id}/diff`);
    const first = request();
    const cmd = await legacy.command("diff.request", id);
    legacy.send(
      frame(cmd.id, { sessionId: id, projectLocalId: "lp_old", baseState: "unknown", baseSha: undefined }),
    );
    const result = await first;
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ headSha, baseState: "unknown" });
    expect(result.body).not.toHaveProperty("baseSha");
    const second = request();
    legacy.send(
      frame((await legacy.command("diff.request", id)).id, { sessionId: id, projectLocalId: "lp_old" }),
    );
    expect((await second).status).toBe(409);
  } finally {
    await legacy.close();
  }
});

it("keeps the organization boundary even for a foreign admin", async () => {
  const foreign = await invite(stack, owner, "foreign@example.test", "Foreign", "developer");
  const other = randomUUID();
  const setup = new pg.Client({ connectionString: stack.db.superuserUrl });
  await setup.connect();
  try {
    await setup.query("insert into auth.organization (id,name,slug) values ($1,'Other',$2)", [
      other,
      `other-${other}`,
    ]);
    await setup.query("delete from auth.member where user_id=$1", [foreign.userId]);
    await setup.query("delete from app.org_members where user_id=$1", [foreign.userId]);
    await setup.query("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
      other,
      foreign.userId,
    ]);
    await setup.query(
      "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,'Foreign','admin')",
      [other, foreign.userId],
    );
    await setup.query("update auth.session set active_organization_id=$1 where user_id=$2", [
      other,
      foreign.userId,
    ]);
  } finally {
    await setup.end();
  }
  expect((await foreign.client.request("GET", url())).status).toBe(404);
});

it("ignores a reply signed by a different device without consuming the real request", async () => {
  const wrong = await open((await pairDevice(stack, owner, "Other peer")).token);
  try {
    const before = await state();
    const { response, requestId } = await pending();
    wrong.send(frame(requestId, { branch: "foreign" }));
    await barrier(wrong);
    expect(await state()).toEqual(before);
    peer.send(frame(requestId));
    peer.ack(requestId);
    await barrier();
    expect((await response).body).toMatchObject({ ...changes, patch });
  } finally {
    await wrong.close();
  }
});

it("does not let a replacement signed socket respond for an old dispatch", async () => {
  const before = await state();
  const { response, requestId } = await pending();
  peer.ack(requestId);
  await barrier();
  const old = peer;
  // The replacement reports the live checkout. An absent inventory keeps dispatch parked.
  peer = await open(token, [sessionId]);
  await old.close();
  peer.send(frame(requestId, { branch: "stale" }));
  await barrier();
  const result = await response;
  expect(result.status).toBe(409);
  expect(result.body).not.toHaveProperty("patch");
  expect(await state()).toEqual(before);
});

it("discards outstanding replies when the signed device is revoked", async () => {
  const before = await state();
  const { response } = await pending();
  const revoke = await owner.request("DELETE", `/api/v1/devices/${deviceId}`);
  expect(revoke.status).toBe(200);
  const result = await response;
  // Revocation removes DIFF_VIEW even for a reader who owns the device.
  expect(result.status).toBe(404);
  expect(result.body).not.toHaveProperty("patch");
  expect((await owner.request("GET", url())).status).toBe(404);
  expect(await state()).toEqual(before);
}, 30_000);
