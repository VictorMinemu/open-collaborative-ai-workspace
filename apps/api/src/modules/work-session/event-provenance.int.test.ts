import { createHash, randomUUID } from "node:crypto";
import { WorkSessionDetail } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { connectWithProject, invite, pairDevice, startSession } from "../../testing-workzone";

let stack: TestStack;
let sql: pg.Client;
let owner: TestClient;
let ownerId: string;
let outsider: TestClient;
let device: FakeDevice;
let projectId: string;

beforeAll(async () => {
  stack = await startTestStack();
  sql = new pg.Client({ connectionString: stack.db.superuserUrl });
  await sql.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Administrator",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Provenance fixtures",
  });
  expect(setup.status).toBe(200);
  ({ client: owner, userId: ownerId } = await invite(
    stack,
    admin,
    "owner@example.test",
    "Owner",
    "developer",
  ));
  ({ client: outsider } = await invite(stack, admin, "other@example.test", "Other member", "developer"));
  const paired = await pairDevice(stack, owner, "Fixture");
  ({ device, projectId } = await connectWithProject(
    stack,
    owner,
    paired.token,
    { localId: "lp_events", name: "Events" },
    { codexLoggedIn: true },
  ));
}, 180_000);

afterAll(async () => {
  await device?.close();
  await sql?.end();
  await stack?.stop();
});

async function applied(peer = device) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  expect(await peer.next((f) => f.type === "drain.ack" || f.type === "error")).toEqual({
    type: "drain.ack",
    requestId,
  });
}

async function startedSession() {
  const id = await startSession(owner, device, projectId);
  // The HTTP status can be idle before both reports reach the session stream.
  // Establish the observation point on the socket that sent them.
  await applied();
  expect(await state(id)).toMatchObject({ status: "idle", cursor: String(device.seq) });
  return id;
}

async function state(id: string, approvalId?: string) {
  const { rows } = await sql.query(
    `select s.status, s.last_local_seq::text as cursor,
      (select count(*)::int from app.stream_events where stream_id = 'ws:' || s.id) as events,
      (select count(*)::int from app.stream_events where stream_id = 'ws:' || s.id
        and payload->'event'->>'type' = 'approval.resolved') as outcomes,
      (select to_jsonb(a) from app.work_approvals a where a.id = $2 and a.work_session_id = s.id) as approval
     from app.work_sessions s where s.id = $1`,
    [id, approvalId ?? null],
  );
  expect(rows).toHaveLength(1);
  return rows[0] as {
    status: string;
    cursor: string;
    events: number;
    outcomes: number;
    approval: Record<string, unknown> | null;
  };
}

async function request(producer: "codex" | "claude-code" | "fake" | "browser" = "fake") {
  const id = await startSession(owner, device, projectId, {
    runtime: producer === "codex" ? "codex" : "claude-code",
  });
  const prompt = await owner.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
    body: "Check the fixture",
  });
  expect(prompt.status).toBe(200);
  const cmd = await device.command("prompt", id);
  const promptId = cmd.payload.promptId;
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId });
  const approvalId = randomUUID();
  const tool = producer === "browser" ? "ocw_browser_open" : producer === "codex" ? "command" : "Edit";
  device.event(id, {
    type: "approval.requested",
    approvalId,
    tool,
    summary: "Synthetic request",
    paths: [],
    ...(producer === "browser"
      ? { browser: { kind: "host", origin: "https://fixture.example.test:443", tool } }
      : {}),
  });
  await applied();
  expect(await state(id, approvalId)).toMatchObject({
    status: "waiting_approval",
    approval: { status: "pending", prompt_id: promptId },
  });
  return { id, approvalId, promptId };
}

const report = (approvalId: string, decision: string) => ({
  type: "approval.resolved",
  approvalId,
  decision,
});

async function decide(id: string, approvalId: string, decision: string) {
  expect(
    (await owner.request("POST", `/api/v1/work-sessions/${id}/approvals/${approvalId}`, { decision })).status,
  ).toBe(200);
  const cmd = await device.command("approval.resolve", id);
  expect(cmd.payload).toMatchObject({ approvalId, decision: decision === "session" ? "once" : decision });
  device.ack(cmd.id);
  await applied();
}

it("rejects a forged positive before any effect and accepts a legitimate event at the same cursor", async () => {
  const { id, approvalId } = await request();
  const before = await state(id, approvalId);
  const cursor = ++device.seq;
  device.event(id, report(approvalId, "once"), cursor);
  await applied();
  expect(await state(id, approvalId)).toEqual(before);
  device.event(id, { type: "assistant.message", messageId: "recovery", text: "Visible" }, cursor);
  await applied();
  expect(await state(id, approvalId)).toEqual({
    ...before,
    cursor: String(cursor),
    events: before.events + 1,
  });
});

for (const [producer, decision] of [
  ["codex", "once"],
  ["claude-code", "session"],
  ["fake", "deny"],
  ["browser", "once"],
] as const) {
  it(`accepts exactly one matching ${producer} report of a human ${decision} decision`, async () => {
    const { id, approvalId } = await request(producer);
    await decide(id, approvalId, decision);
    const before = await state(id, approvalId);
    expect(before.approval).toMatchObject({
      decision,
      decided_by: ownerId,
      status: decision === "deny" ? "denied" : "approved",
    });
    const wire = decision === "session" ? "once" : decision;
    device.event(id, report(approvalId, wire === "once" ? "session" : "once"));
    device.event(id, report(approvalId, "expired"));
    device.event(id, { ...report(approvalId, wire), promptId: randomUUID() });
    await applied();
    expect(await state(id, approvalId)).toEqual(before);

    device.event(id, report(approvalId, wire));
    await applied();
    const after = await state(id, approvalId);
    expect(after).toMatchObject({ approval: before.approval, outcomes: 1, cursor: String(device.seq) });
    device.event(id, report(approvalId, wire), device.seq);
    device.event(id, report(approvalId.toUpperCase(), wire));
    device.event(id, report(approvalId, wire));
    await applied();
    expect(await state(id, approvalId)).toEqual(after);
  });
}

for (const decision of ["deny", "expired"]) {
  it(`closes pending requests on ${decision} without granting or rewriting a decision`, async () => {
    const { id, approvalId } = await request();
    device.event(id, report(approvalId, decision));
    await applied();
    const after = await state(id, approvalId);
    expect(after).toMatchObject({
      approval: { status: decision === "deny" ? "denied" : "expired", decided_by: null, decision },
      outcomes: 1,
    });
    device.event(id, report(approvalId, decision));
    device.event(id, report(approvalId, "session"));
    await applied();
    expect(await state(id, approvalId)).toEqual(after);
  });
}

it("binds a report to its session, active prompt, device and tenant", async () => {
  const { id, approvalId } = await request();
  await decide(id, approvalId, "once");
  const otherId = await startedSession();
  const other = await pairDevice(stack, owner, "Sibling");
  const sibling = await FakeDevice.connect(stack.baseUrl, other.token);
  const original = await state(id, approvalId);
  const otherState = await state(otherId);
  try {
    sibling.event(id, report(approvalId, "once"), ++device.seq);
    await applied(sibling);
    device.event(otherId, report(approvalId, "once"));
    device.event(id, report(randomUUID(), "once"));
    await applied();
    expect(await state(id, approvalId)).toEqual(original);
    expect(await state(otherId)).toEqual(otherState);

    // An old, otherwise matching human decision cannot follow the next prompt.
    await sql.query("update app.work_prompts set status = 'completed' where work_session_id = $1", [id]);
    device.event(id, report(approvalId, "once"));
    await applied();
    expect(await state(id, approvalId)).toEqual(original);
  } finally {
    await sibling.close();
  }

  // A separate tenant owns a valid committed approval. Its identifiers grant this peer no authority.
  const org = randomUUID(),
    user = randomUUID(),
    host = randomUUID(),
    project = randomUUID();
  const conversation = randomUUID(),
    session = randomUUID(),
    foreign = randomUUID();
  await sql.query("insert into auth.organization (id,name,slug) values ($1,'Another',$2)", [
    org,
    `org-${org}`,
  ]);
  await sql.query("insert into auth.user (id,name,email) values ($1,'Member',$2)", [
    user,
    `${user}@example.test`,
  ]);
  await sql.query(
    "insert into app.devices (id,organization_id,owner_user_id,name,platform,token_hash,status,runtime_info) values ($1,$2,$3,'Other','darwin',$4,'online','[]')",
    [host, org, user, createHash("sha256").update(randomUUID()).digest("hex")],
  );
  await sql.query(
    "insert into app.projects (id,organization_id,device_id,local_id,name) values ($1,$2,$3,'lp_other','Other')",
    [project, org, host],
  );
  await sql.query(
    "insert into app.conversations (id,organization_id,kind,name) values ($1,$2,'work_session','Other')",
    [conversation, org],
  );
  await sql.query(
    "insert into app.work_sessions (id,organization_id,conversation_id,project_id,device_id,title,created_by,status) values ($1,$2,$3,$4,$5,'Other',$6,'idle')",
    [session, org, conversation, project, host, user],
  );
  await sql.query(
    "insert into app.work_approvals (id,organization_id,work_session_id,request,status,decision,decided_by,decided_at) values ($1,$2,$3,$4,'approved','once',$5,now())",
    [foreign, org, session, { tool: "Edit", summary: "Check", paths: [] }, user],
  );
  const foreignState = await state(session, foreign);
  device.event(id, report(foreign, "once"));
  device.event(session, report(foreign, "once"));
  await applied();
  expect(await state(id, approvalId)).toEqual(original);
  expect(await state(session, foreign)).toEqual(foreignState);
});

it("rejects a historical approval with no human decider", async () => {
  const { id, approvalId } = await request();
  await sql.query(
    "update app.work_approvals set status='approved', decision='once', decided_at=now() where id=$1",
    [approvalId],
  );
  const old = await state(id, approvalId);
  device.event(id, report(approvalId, "once"));
  await applied();
  expect(await state(id, approvalId)).toEqual(old);
});

it("does not let rejected producers or an unconfirmed steer advance the replay cursor", async () => {
  const id = await startedSession();
  const before = await state(id);
  const seq = ++device.seq;
  for (const event of [
    { type: "runtime.thread_reset", projectName: "Private", runtime: "codex" },
    { type: "account.switched", fromLabel: null, toLabel: null, reason: "limit", until: null },
    { type: "session.owner_changed", fromUserId: ownerId, toUserId: randomUUID() },
    { type: "prompt.steered", promptId: randomUUID(), intoPromptId: randomUUID() },
    { type: "assistant.delta", messageId: "d", text: "Ephemeral" },
  ])
    device.event(id, event, seq);
  await applied();
  expect(await state(id)).toEqual(before);
  device.event(id, { type: "assistant.message", messageId: "recovered", text: "Visible" }, seq);
  await applied();
  expect(await state(id)).toEqual({ ...before, cursor: String(seq), events: before.events + 1 });
});

it("shows a relative file change to readers without granting a share or accepting server actions", async () => {
  const id = await startedSession();
  const before = await state(id);
  const seq = ++device.seq;
  for (const event of [
    { type: "file.shared", fileId: randomUUID(), userId: ownerId },
    { type: "permission.denied", userId: ownerId },
    { type: "approval.resolve", approvalId: randomUUID(), decision: "once" },
    { type: "approval.resolved", decision: "once" },
    { type: "file.changed", path: "/var/private/fixture", change: "modified" },
    { type: "file.changed", path: "src/a.ts", change: "modified", share: true },
    { type: "unexpected.wire" },
  ]) {
    device.event(id, event, seq);
    expect(await device.next((f) => f.type === "error")).toMatchObject({ code: "invalid_frame" });
  }
  await applied();
  expect(await state(id)).toEqual(before);
  const event = { type: "file.changed", path: "src/a.ts", change: "modified" };
  device.event(id, event, seq);
  await applied();
  expect(await state(id)).toEqual({ ...before, cursor: String(seq), events: before.events + 1 });
  const route = `/api/v1/work-sessions/${id}`;
  const detail = WorkSessionDetail.parse((await owner.request("GET", route)).body);
  expect(detail.events.map((row) => row.event)).toContainEqual(event);
  const refused = await outsider.request("GET", route);
  expect([403, 404]).toContain(refused.status);
  expect(JSON.stringify(refused.body)).not.toContain(event.path);
});
