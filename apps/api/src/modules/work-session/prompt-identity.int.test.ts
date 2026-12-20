import { createHash, randomUUID } from "node:crypto";
import {
  canonicalPromptBody,
  WORK_SESSION_GRAINS as G,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  MeResponse,
  WorkPrompt,
  workspaceViewerKey,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, pairTestDevice } from "../../testing-device";
import {
  afterPromptDenial,
  coreEffects,
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { shareDevice, startSession } from "../../testing-workzone";
import { expireAdmissions } from "./admission";

let stack: TestStack;
let admin: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Host",
    email: "prompt-owner@example.test",
    password: randomUUID(),
    orgName: "Prompt identity",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
}, 120_000);

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const sessions = "/api/v1/work-sessions";
const prompts = (id: string) => `${sessions}/${id}/prompts`;
const start = () =>
  startSession(admin, core.device, core.projectId, { title: "Identity", visibility: { kind: "project" } });

async function receipts(organizationId: string, userId: string, operationId: string) {
  return stack.built.core.db.withTenant(
    { organizationId, userId },
    async (tx) =>
      (
        await tx.execute(sql`select user_id,actor_kind,actor_id,verb,target_id,work_session_id,prompt_id,
      length(fingerprint) as digest_length from app.work_prompt_operations where operation_id=${operationId}`)
      ).rows,
  );
}

it("the audit reconstructs the delivery attempt without reading text", async () => {
  const id = await start();
  const { host, teammate, device, deviceId, organizationId, unitId } = core;
  const texts: string[] = [];
  const submit = async (as = admin) => {
    const body = randomUUID();
    texts.push(body);
    const out = await as.request("POST", prompts(id), { operationId: randomUUID(), body });
    expect(out.status).toBe(200);
    return WorkPrompt.parse(out.body);
  };
  const first = await submit();
  const firstCmd = await device.command("prompt", id);
  device.ack(firstCmd.id);
  device.event(id, { type: "prompt.started", promptId: first.id });
  await deviceBarrier(device);
  const denied = await submit(teammate.client);
  const next = await submit();
  const removed = await submit(teammate.client);
  const change = async (p: WorkPrompt, action: Record<string, unknown>) => {
    const path = `${prompts(id)}/${p.id}`;
    const { session, prompts: rows } = await sessionView(admin, id);
    const data = {
      operationId: randomUUID(),
      expectedVersion: rows.find((r) => r.id === p.id)!.version,
      expectedQueueRevision: session.queueRevision,
      ...action,
    };
    for (let i = 0; i < 2; i++) expect((await admin.request("PATCH", path, data)).status).toBe(200);
    return data.operationId;
  };
  const edited = randomUUID();
  texts.push(edited);
  const edit = await change(next, { body: edited });
  const cancel = await change(removed, { status: "cancelled" });
  const rule = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: teammate.userId,
    permission: G.QUEUE,
    effect: "deny",
    scopeUnitId: unitId,
  });
  expect(rule.status).toBe(200);
  const complete = (promptId: string) =>
    device.event(id, { type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 3 } });
  try {
    complete(first.id);
    const second = await device.command("prompt", id);
    expect(second.payload).toMatchObject({ promptId: next.id, text: edited });
    device.ack(second.id);
    device.event(id, { type: "prompt.started", promptId: next.id });
    // Delayed evidence from the first turn must not complete or charge this attempt.
    complete(first.id);
    await deviceBarrier(device);
    expect((await sessionView(admin, id)).prompts.find((p) => p.id === next.id)?.status).toBe("running");
    complete(next.id);
    await deviceBarrier(device);
  } finally {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${rule.body!.id}`)).status).toBe(200);
  }
  const active = await submit();
  const cmd = await device.command("prompt", id);
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: active.id });
  await deviceBarrier(device);
  const waiting = [await submit(), await submit(teammate.client)];
  expect((await admin.request("POST", `${sessions}/${id}/archive`)).status).toBe(200);
  expect((await admin.request("POST", `${sessions}/${id}/archive`)).status).toBe(200);
  const audit = await su.query<{
    action: string;
    actor_id: string;
    resource_id: string;
    device_id: string;
    metadata: Record<string, unknown>;
  }>(
    `select action,actor_id,resource_id,device_id,metadata from app.audit_events
 where organization_id=$1 and session_id=$2 and resource_type='work_prompt' order by occurred_at,id`,
    [organizationId, id],
  );
  const records = (p: WorkPrompt, action: string) =>
    audit.rows.filter((a) => a.resource_id === p.id && a.action === `work_prompt.${action}`);
  for (const p of [first, denied, next, removed, active, ...waiting]) {
    expect(records(p, "queued")).toHaveLength(1);
    for (const e of audit.rows.filter((a) => a.resource_id === p.id)) {
      expect(e.device_id).toBe(deviceId);
      expect(e.metadata).toMatchObject({
        promptId: p.id,
        operationId: p.operationId,
        authorUserId: p.authorUserId,
        originDeviceId: null,
        originSource: "web",
        executionDeviceId: deviceId,
        workSessionId: id,
        clientKind: "web",
        createdAt: p.createdAt,
      });
      if (e.action !== "work_prompt.queued")
        expect(e.metadata).toMatchObject({
          requestedDelivery: "queue",
          status: expect.any(String),
          attemptId: expect.toBeOneOf([null, expect.any(String)]),
        });
    }
  }
  for (const text of texts) expect(JSON.stringify(audit.rows)).not.toContain(text);
  expect(records(next, "edited")).toMatchObject([
    { actor_id: host.userId, metadata: { mutationOperationId: edit, version: 2, attemptId: null } },
  ]);
  expect(records(removed, "cancelled")).toMatchObject([
    {
      actor_id: host.userId,
      metadata: {
        mutationOperationId: cancel,
        authorUserId: teammate.userId,
        status: "cancelled",
        attemptId: null,
      },
    },
  ]);
  expect(records(denied, "refused")).toMatchObject([
    { metadata: { status: "failed", attemptId: null, reason: "access_revoked" } },
  ]);
  for (const p of [denied, removed, ...waiting]) expect(records(p, "dispatched")).toHaveLength(0);
  for (const p of waiting)
    expect(records(p, "cancelled")).toMatchObject([
      { actor_id: host.userId, metadata: { cause: "archive", attemptId: null, status: "cancelled" } },
    ]);
  const charged: string[] = [];
  for (const p of [first, next]) {
    const events = records(p, "dispatched");
    expect(events).toHaveLength(1);
    const attemptId = Id.parse(events[0]!.metadata.attemptId);
    charged.push(attemptId);
    expect(records(p, "started")).toMatchObject([
      { actor_id: deviceId, metadata: { attemptId, executionMode: "queue", status: "running" } },
    ]);
    expect(records(p, "completed")).toMatchObject([
      { actor_id: deviceId, metadata: { attemptId, executionMode: "queue", status: "completed" } },
    ]);
  }
  const paid = await su.query(
    "select subject_id from app.ai_usage_records where organization_id=$1 and work_session_id=$2 and kind='work_zone'",
    [organizationId, id],
  );
  expect(paid.rows.map((row) => row.subject_id).sort()).toEqual(charged.sort());
});

it("two retries commit a single author and operation", async () => {
  const id = await start();
  const path = prompts(id);
  const request = { body: randomUUID(), operationId: randomUUID() };
  const { requester, teammate, outsider, foreignOrg, organizationId, device, deviceId } = core;
  // The requester can submit directly but has no QUEUE right. Once dispatched, a retry
  // must read that same operation without being reclassified as a new queued turn.
  const submit = () => requester.client.request("POST", path, request);
  const [first, second] = await Promise.all([submit(), submit()]);
  expect([first.status, second.status]).toEqual([200, 200]);
  const p = WorkPrompt.parse(first.body);
  expect(second.body?.id).toBe(p.id);
  expect(p).toMatchObject({
    ...request,
    authorUserId: requester.userId,
    workSessionId: id,
    originSource: "web",
    clientKind: "web",
    originDeviceId: null,
    executionDeviceId: deviceId,
    requestedMode: "queue",
    executionMode: "queue",
    status: "dispatched",
    version: 1,
    priority: "normal",
    runNext: false,
  });
  const turn = await device.command("prompt", id);
  expect(turn.payload.promptId).toBe(p.id);
  device.ack(turn.id);
  device.event(id, { type: "prompt.started", promptId: p.id });
  await deviceBarrier(device);
  const before = await coreEffects(stack, organizationId, id);
  expect(before.commands.filter((c) => c.kind === "prompt")).toHaveLength(1);
  expect(before.actors.filter((a) => a.action === "work_prompt.queued")).toHaveLength(1);
  expect(await receipts(organizationId, requester.userId, request.operationId)).toEqual([
    {
      user_id: requester.userId,
      actor_kind: "user",
      actor_id: requester.userId,
      verb: "submit",
      target_id: id,
      work_session_id: id,
      prompt_id: p.id,
      digest_length: 64,
    },
  ]);
  expect(await receipts(organizationId, teammate.userId, request.operationId)).toEqual([]);
  expect(await receipts(foreignOrg, outsider.userId, request.operationId)).toEqual([]);
  expect((await outsider.client.request("POST", path, request)).status).toBe(404);
  const retried = await afterPromptDenial(admin, requester.client, id, submit);
  expect(retried.status).toBe(200);
  expect(retried.body).toMatchObject({ id: p.id, status: "running", createdAt: p.createdAt });
  for (const change of [
    { body: randomUUID() },
    { requestedMode: "queue" },
    { attachmentIds: [randomUUID()] },
    { learningInput: { kind: "typed" } },
  ]) {
    expect((await requester.client.request("POST", path, { ...request, ...change })).status).toBe(409);
  }
  const other = await start();
  expect((await requester.client.request("POST", prompts(other), request)).status).toBe(409);
  expect((await sessionView(admin, other)).prompts).toHaveLength(0);
  expect(await coreEffects(stack, organizationId, id)).toEqual(before);

  // A different principal may independently choose this key. Their queue authority is live on retries.
  const queued = () => teammate.client.request("POST", path, { ...request, requestedMode: "queue" });
  const wait = WorkPrompt.parse((await queued()).body);
  expect(wait).toMatchObject({
    authorUserId: teammate.userId,
    operationId: request.operationId,
    status: "queued",
    executionMode: null,
  });
  expect(wait.id).not.toBe(p.id);
  const deny = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: teammate.userId,
    permission: G.QUEUE,
    effect: "deny",
  });
  expect(deny.status).toBe(200);
  try {
    expect((await queued()).status).toBe(403);
  } finally {
    expect(
      (await admin.request("DELETE", `/api/v1/permission-rules/${Id.parse(deny.body?.id)}`)).status,
    ).toBe(200);
  }
  expect((await queued()).body?.id).toBe(wait.id);
  const detail = await sessionView(requester.client, id);
  expect(detail.prompts.map((row) => row.id)).toEqual([p.id, wait.id]);
  expect(detail.session.queueRevision).toBeGreaterThan(0);
});

it("binds a local first instruction before provisioning or selecting another account", async () => {
  const request = {
    operationId: randomUUID(),
    projectId: core.projectId,
    prompt: randomUUID(),
    visibility: { kind: "project" },
  };
  const send = () => admin.request("POST", sessions, request);
  const [first, again] = await Promise.all([send(), send()]);
  expect([first.status, again.status]).toEqual([200, 200]);
  const id = Id.parse(first.body?.id);
  expect(again.body?.id).toBe(id);
  const { prompts: rows } = await sessionView(admin, id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    operationId: request.operationId,
    authorUserId: core.host.userId,
    body: request.prompt,
    executionDeviceId: core.deviceId,
    requestedMode: "queue",
    executionMode: null,
    originSource: "web",
  });
  expect(await receipts(core.organizationId, core.host.userId, request.operationId)).toMatchObject([
    {
      verb: "start",
      target_id: core.projectId,
      work_session_id: id,
      prompt_id: rows[0]!.id,
    },
  ]);
  const before = await coreEffects(stack, core.organizationId, id);
  expect(before.commands).toHaveLength(1);
  expect((await admin.request("POST", sessions, { ...request, title: "Other" })).status).toBe(409);
  expect(
    (await admin.request("POST", prompts(id), { operationId: request.operationId, body: request.prompt }))
      .status,
  ).toBe(409);
  expect(await coreEffects(stack, core.organizationId, id)).toEqual(before);
});

it("waits for a conflicting launch key before taking the session lock", async () => {
  const operationId = randomUUID();
  const created = await admin.request("POST", sessions, {
    operationId,
    projectId: core.projectId,
    prompt: randomUUID(),
  });
  expect(created.status).toBe(200);
  const id = Id.parse(created.body?.id);
  // A retry of the initial start holds this operation key while rechecking
  // the session. A later submission must wait without owning the session row.
  await su.query("begin");
  let pending: ReturnType<TestClient["request"]> | undefined;
  try {
    await su.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `work-admission:${core.organizationId}:${core.host.userId}:${operationId}`,
    ]);
    pending = admin.request("POST", prompts(id), { operationId, body: randomUUID() });
    await eventually(
      async () =>
        (
          await su.query(`select exists(select 1 from pg_locks
      where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))) as waiting`)
        ).rows[0].waiting,
    );
    const row = await su.query(
      "select id from app.work_sessions where organization_id=$1 and id=$2 for update nowait",
      [core.organizationId, id],
    );
    expect(row.rowCount).toBe(1);
  } finally {
    await su.query("rollback");
    if (pending) expect((await pending).status).toBe(409);
  }
  expect((await sessionView(admin, id)).prompts).toHaveLength(1);
});

it("links ordered attachments once, rejects keyless submissions and keeps separate operations independent", async () => {
  const id = await start();
  const path = prompts(id);
  const same = { body: randomUUID() };
  const before = await sessionView(admin, id);
  expect(await admin.rawRequest("POST", path, same)).toMatchObject({
    status: 409,
    body: { error: { code: "refresh_required" } },
  });
  const unchanged = await sessionView(admin, id);
  expect(unchanged.session.queueRevision).toBe(before.session.queueRevision);
  expect(unchanged.prompts).toEqual(before.prompts);
  const firstKey = randomUUID();
  const secondKey = randomUUID();
  const first = WorkPrompt.parse(
    (await admin.request("POST", path, { ...same, operationId: firstKey })).body,
  );
  const second = WorkPrompt.parse(
    (await admin.request("POST", path, { ...same, operationId: secondKey })).body,
  );
  expect(first.operationId).toBe(firstKey);
  expect(second.operationId).toBe(secondKey);
  expect(first.id).not.toBe(second.id);
  expect(Id.parse(first.operationId)).not.toBe(Id.parse(second.operationId));
  await grantSessionActions(admin, core.host.userId, [G.FILES_VIEW, G.FILES_SHARE], core.unitId);
  const ids = [randomUUID(), randomUUID()];
  for (const file of ids) {
    await su.query(
      `insert into app.attachments(id,organization_id,conversation_id,uploader_id,filename,declared_type,content_type,size_bytes,status,has_renditions,large_bytes,sha256)
      select $1,organization_id,conversation_id,created_by,'image.png','image/png','image/png',10,'ready',true,8,repeat('a',64)
      from app.work_sessions where id=$2 and organization_id=$3`,
      [file, id, core.organizationId],
    );
  }
  const request = { ...same, operationId: randomUUID(), attachmentIds: ids };
  const submit = () => admin.request("POST", path, request);
  const queued = await submit();
  expect(queued.status).toBe(200);
  const p = WorkPrompt.parse(queued.body);
  expect(p.attachments).toHaveLength(2);
  expect((await submit()).body?.id).toBe(p.id);
  expect((await admin.request("POST", path, { ...request, attachmentIds: [...ids].reverse() })).status).toBe(
    409,
  );
  const links = await su.query(
    "select id from app.attachments where organization_id=$1 and work_prompt_id=$2",
    [core.organizationId, p.id],
  );
  expect(links.rows.map((row) => row.id).sort()).toEqual([...ids].sort());
  expect((await sessionView(admin, id)).prompts).toHaveLength(3);
});

// The typing peer has no project and cannot execute a turn. Its negotiated
// confirmation supplies provenance only to this one installed HTTP request.
async function signedClient(client: TestClient) {
  const me = MeResponse.parse((await client.request("GET", "/api/v1/me")).body);
  const { deviceId, token } = await pairTestDevice(stack, client, "Typing desk");
  const peer = await FakeDevice.openPaired(stack.baseUrl, token);
  const base = {
    origin: INSTALLED_WORKSPACE_ORIGIN,
    "x-ocw-client": "desktop",
    "x-ocw-workspace": "installed",
    "x-ocw-viewer": workspaceViewerKey({
      userId: me.user.id,
      organizationId: me.organization.id,
      sessionId: me.sessionId,
    }),
  };
  try {
    peer.send({
      type: "hello",
      protocolVersion: 1,
      resume: 1,
      promptOrigin: 1,
      device: { name: "Typing desk", platform: "darwin", host: "desktop" },
      runtimes: [],
    });
    expect((await peer.next((f) => f.type === "welcome")).promptOrigin).toBe(1);
    peer.send({ type: "resume", sessions: [] });
    await peer.next((f) => f.type === "resume.ack");
  } catch (error) {
    await peer.close();
    throw error;
  }
  async function prove(target: string, body: { operationId: string }) {
    const { operationId } = body;
    const issued = await client.request(
      "POST",
      "/api/v1/work-prompt-origins",
      {
        operationId,
        deviceId,
        generation: 1,
        method: "POST",
        target,
        digest: createHash("sha256").update(canonicalPromptBody(body)).digest("hex"),
      },
      { headers: base },
    );
    expect(issued.status).toBe(200);
    const challengeId = Id.parse(issued.body?.challengeId);
    peer.send({ type: "prompt.origin.confirm", operationId, challengeId });
    expect((await peer.next((f) => f.type === "prompt.origin.receipt")).accepted).toBe(true);
    return () =>
      client.request("POST", target, body, { headers: { ...base, "x-ocw-prompt-origin": challengeId } });
  }
  return { deviceId, peer, prove };
}

it("desktop A asks once on execution host B", async () => {
  const { requester, organizationId, device, deviceId } = core;
  const id = await start();
  const path = prompts(id);
  const client = requester.client;
  const origin = await signedClient(client);
  try {
    const request = { operationId: randomUUID(), body: randomUUID() };
    const send = await origin.prove(path, request);
    expect(origin.deviceId).not.toBe(deviceId);
    const response = await send();
    expect(response.status).toBe(200);
    const p = WorkPrompt.parse(response.body);
    const identity = {
      clientKind: "desktop",
      originSource: "verified_device",
      originDeviceId: origin.deviceId,
      executionDeviceId: deviceId,
      workSessionId: id,
      authorUserId: requester.userId,
      operationId: request.operationId,
      createdAt: p.createdAt,
      requestedMode: "queue",
    };
    expect(p).toMatchObject(identity);
    expect((await send()).status).toBe(403);
    const retry = await (await origin.prove(path, request))();
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ ...identity, id: p.id });
    expect((await client.request("POST", path, request)).body).toMatchObject({ ...identity, id: p.id });
    const turn = await device.command("prompt", id);
    expect(turn.payload.promptId).toBe(p.id);
    expect(JSON.stringify(turn.payload)).not.toContain(origin.deviceId);
    expect(origin.peer.pending("prompt")).toHaveLength(0);
    device.ack(turn.id);
    device.emitTurn(id, { promptId: p.id, text: "Done" });
    const diff = await device.command("diff.request", id);
    device.ack(diff.id);
    await deviceBarrier(device);
    const complete = await (await origin.prove(path, request))();
    expect(complete.body).toMatchObject({
      ...identity,
      id: p.id,
      status: "completed",
      executionMode: "queue",
    });
    const effects = await coreEffects(stack, organizationId, id);
    expect(effects.commands.filter((c) => c.kind === "prompt")).toHaveLength(1);
    expect(effects.usage).toBe(1);
    const audit = await su.query(
      `select actor_id,client_kind,device_id,metadata from app.audit_events
      where organization_id=$1 and session_id=$2 and action='work_prompt.queued'`,
      [organizationId, id],
    );
    expect(audit.rows).toEqual([
      {
        actor_id: requester.userId,
        client_kind: "desktop",
        device_id: deviceId,
        metadata: {
          ...identity,
          promptId: p.id,
          length: request.body.length,
          executionMode: null,
          status: "queued",
          submission: "immediate",
        },
      },
    ]);
    const shared = await su.query(
      `select payload from app.stream_events where organization_id=$1
      and stream_id=$2 and type='prompt.updated'`,
      [organizationId, `ws:${id}`],
    );
    expect(shared.rows.length).toBeGreaterThan(1);
    for (const { payload } of shared.rows) {
      expect(payload.originDeviceId).toBeNull();
      for (const field of ["operationId", "clientKind", "originSource"])
        expect(payload).not.toHaveProperty(field);
    }
    // The originally bound generation must still hold at use, even if a
    // challenge has been confirmed by the old socket.
    const changed = { operationId: randomUUID(), body: randomUUID() };
    const late = await origin.prove(path, changed);
    await su.query(
      "update app.devices set key_generation=key_generation+1 where id=$1 and organization_id=$2",
      [origin.deviceId, organizationId],
    );
    expect((await late()).status).toBe(403);
    expect((await sessionView(client, id)).prompts).toHaveLength(1);
  } finally {
    await origin.peer.close();
  }
});

it("recovers and activates an identical uppercase launch key", async () => {
  const { teammate, deviceId, projectId } = core;
  await shareDevice(admin, deviceId, teammate.userId);
  const operationId = `f${randomUUID().slice(1)}`.toUpperCase();
  const input = { operationId, projectId, prompt: randomUUID() };
  const send = () => teammate.client.request("POST", sessions, input);
  const first = await send();
  expect(first.status).toBe(202);
  const repeated = await send();
  expect(repeated.status).toBe(202);
  expect(repeated.body).toEqual(first.body);
  const path = `/api/v1/work-admissions/${Id.parse(first.body?.requestId)}/decision`;
  const accepted = await admin.request("POST", path, { expectedRevision: 1, decision: "accept" });
  expect(accepted.status).toBe(200);
  const sessionId = Id.parse(first.body?.sessionId);
  expect((await send()).body?.id).toBe(sessionId);
  const detail = await sessionView(teammate.client, sessionId);
  expect(detail.prompts).toHaveLength(1);
  expect(detail.prompts[0]).toMatchObject({
    operationId: operationId.toLowerCase(),
    authorUserId: teammate.userId,
  });
  expect((await teammate.client.request("POST", sessions, { ...input, prompt: randomUUID() })).status).toBe(
    409,
  );
});

it("keeps the reserved desktop author through acceptance, withdrawal and expiry", async () => {
  const { requester, organizationId, deviceId, host } = core;
  await shareDevice(admin, deviceId, requester.userId);
  const client = requester.client;
  const origin = await signedClient(client);
  try {
    for (const state of ["activated", "withdrawn", "expired"]) {
      const input = {
        operationId: randomUUID(),
        projectId: core.projectId,
        prompt: randomUUID(),
        title: randomUUID(),
        visibility: { kind: "project" },
      };
      const draft = await (await origin.prove(sessions, input))();
      expect(draft.status).toBe(202);
      const requestId = Id.parse(draft.body?.requestId),
        sessionId = Id.parse(draft.body?.sessionId);
      const receipt = await su.query(
        `select first_prompt_id,operation_id,created_at,origin_device_id,client_kind,origin_source
        from app.work_session_admissions where id=$1 and organization_id=$2`,
        [requestId, organizationId],
      );
      const saved = receipt.rows[0];
      expect(saved).toMatchObject({
        operation_id: input.operationId,
        origin_device_id: origin.deviceId,
        client_kind: "desktop",
        origin_source: "verified_device",
      });
      const identity = {
        clientKind: "desktop",
        originSource: "verified_device",
        originDeviceId: origin.deviceId,
        executionDeviceId: deviceId,
        operationId: input.operationId,
        workSessionId: sessionId,
        authorUserId: requester.userId,
        createdAt: new Date(saved.created_at).toISOString(),
        requestedMode: "queue",
        executionMode: null,
      };
      const decision = `/api/v1/work-admissions/${requestId}`;
      const reserved = Id.parse(saved.first_prompt_id);
      const collision = await start();
      expect(
        (
          await client.request("POST", prompts(collision), {
            operationId: input.operationId,
            body: input.prompt,
          })
        ).status,
      ).toBe(409);
      if (state === "activated") {
        const accepted = await host.client.request("POST", `${decision}/decision`, {
          expectedRevision: 1,
          decision: "accept",
        });
        expect(accepted.status).toBe(200);
        expect(accepted.body).toEqual({ ok: true });
        expect((await client.request("POST", sessions, input)).body?.id).toBe(sessionId);
        const detail = await sessionView(client, sessionId);
        expect(detail.prompts).toHaveLength(1);
        expect(detail.prompts[0]).toMatchObject({ ...identity, id: reserved });
        expect(await receipts(organizationId, requester.userId, input.operationId)).toMatchObject([
          {
            verb: "start",
            work_session_id: sessionId,
            prompt_id: reserved,
          },
        ]);
      } else {
        if (state === "withdrawn") {
          expect((await client.request("DELETE", decision, { expectedRevision: 1 })).status).toBe(200);
        } else {
          await su.query(
            "update app.work_session_admissions set expires_at=clock_timestamp()-interval '1 second' where id=$1 and organization_id=$2",
            [requestId, organizationId],
          );
          await expireAdmissions(stack.built.core);
        }
        expect(await receipts(organizationId, requester.userId, input.operationId)).toEqual([]);
        const outcome = await su.query(
          `select metadata from app.audit_events
          where organization_id=$1 and resource_id=$2 and action=$3`,
          [organizationId, requestId, `work_admission.${state}`],
        );
        expect(outcome.rows).toEqual([
          { metadata: { ...identity, requesterId: requester.userId, promptId: reserved, status: state } },
        ]);
        const rows = await su.query(
          `select id from app.work_prompts where organization_id=$1 and work_session_id=$2`,
          [organizationId, sessionId],
        );
        expect(rows.rowCount).toBe(0);
      }
    }
  } finally {
    await origin.peer.close();
  }
});
