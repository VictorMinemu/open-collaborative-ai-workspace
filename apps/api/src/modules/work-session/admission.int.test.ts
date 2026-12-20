import { randomUUID } from "node:crypto";
import {
  CreateWorkSessionResult,
  SessionEvent,
  WorkAdmissionStatus,
  WorkSessionDraft,
  WorkSessionLifecycle,
  WorkSessionStatus,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { FakeDevice } from "../../testing-device";
import {
  coreEffects,
  deviceBarrier,
  expectSingleSessionTurn,
  workSessionCore,
} from "../../testing-work-session-core";
import { grantWorkHost, invite, settled, shareDevice } from "../../testing-workzone";

let stack: TestStack;
let admin: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const collection = "/api/v1/work-admissions";
const create = "/api/v1/work-sessions";
const byOperation = (op: string) => `${collection}/by-operation/${op}`;
const byId = (id: string) => `${collection}/${id}`;
const decision = (id: string) => `${byId(id)}/decision`;
const reject = { expectedRevision: 1, decision: "reject" };
const cancel = { expectedRevision: 1 };
const canary = `private-${randomUUID()}`;
const input = (operationId = randomUUID()) => ({
  operationId,
  projectId: core.projectId,
  runtime: "claude-code",
  prompt: canary,
  title: canary,
  visibility: { kind: "project" },
});
const start = async (body = input()) => {
  const r = await core.requester.client.request("POST", create, body);
  expect(r.status).toBe(202);
  expect(r.body).toEqual({
    requestId: expect.any(String),
    sessionId: expect.any(String),
    state: "pending",
    revision: 1,
    expiresAt: expect.any(String),
  });
  return r.body as {
    requestId: string;
    sessionId: string;
    state: string;
    revision: number;
    expiresAt: string;
  };
};

beforeAll(async () => {
  stack = await startTestStack();
  admin = new TestClient(stack.baseUrl);
  expect(
    (
      await admin.request("POST", "/api/v1/setup", {
        token: TEST_SETUP_TOKEN,
        name: "Operator",
        email: "operator@example.test",
        password: "only-for-this-fixture",
        orgName: "Private admission",
      })
    ).status,
  ).toBe(200);
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  core = await workSessionCore(stack, admin, su, host.client);
  await shareDevice(host.client, core.deviceId, core.requester.userId);
}, 180_000);

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

async function noEffects(id: string) {
  await settled(stack, core.organizationId);
  await deviceBarrier(core.device);
  expect(core.device.frames.some((f) => f.type === "command" && f.sessionId === id)).toBe(false);
  expect(JSON.stringify(core.device.frames).includes(canary)).toBe(false);
  const { rows } = await su.query(
    `select
      (select count(*) from app.work_sessions where id=$1) as sessions,
      (select count(*) from app.work_prompts where work_session_id=$1) as prompts,
      (select count(*) from app.device_commands where work_session_id=$1) as commands,
      (select count(*) from app.conversations where name=$2) as conversations,
      (select count(*) from app.stream_events where stream_id='ws:'||$1::text or payload::text like '%'||$2||'%') as events,
      (select count(*) from app.audit_events where metadata::text like '%'||$2||'%') as leaks,
      (select count(*) from app.bot_work_session_files where work_session_id=$1) as files,
      (select count(*) from app.skill_bundles) as bundles`,
    [id, canary],
  );
  expect(rows).toEqual([
    {
      sessions: "0",
      prompts: "0",
      commands: "0",
      conversations: "0",
      events: "0",
      leaks: "0",
      files: "0",
      bundles: "0",
    },
  ]);
  for (const client of [
    core.host.client,
    admin,
    core.requester.client,
    core.teammate.client,
    core.outsider.client,
  ]) {
    expect((await client.request("GET", `${create}/${id}`)).status).toBe(404);
  }
}
async function state(id: string) {
  return (
    await su.query(
      `select state,revision,intent is null as erased,first_prompt_id is not null as reserved,
    expires_at=created_at + interval '24 hours' as bounded, length(fingerprint)=64 as fingerprint
    from app.work_session_admissions where id=$1`,
      [id],
    )
  ).rows[0];
}
async function expire(id: string) {
  await su.query(
    "update app.work_session_admissions set expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
}
async function drop(client: TestClient, path: string, body: unknown, expected: number) {
  const res = await fetch(stack.baseUrl + path, {
    method: "POST",
    headers: { cookie: client.cookieHeader, origin: WEB_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await res.body?.cancel();
  expect(res.status).toBe(expected);
}

it("only the verified owner sees and refuses this request", async () => {
  const host = core.host.client;
  expect((await host.request("GET", collection)).status).toBe(200);
  const body = input();
  const draft = await start(body);
  const id = draft.requestId;
  expect(await state(id)).toEqual({
    state: "pending",
    revision: 1,
    erased: false,
    reserved: true,
    bounded: true,
    fingerprint: true,
  });
  const ownerList = await host.request("GET", collection);
  expect(ownerList.body).toEqual({
    requests: [
      {
        requestId: id,
        requesterId: core.requester.userId,
        deviceId: core.deviceId,
        projectId: core.projectId,
        runtime: "claude-code",
        permissionMode: "default",
        revision: 1,
        expiresAt: draft.expiresAt,
      },
    ],
  });
  expect((await host.request("POST", decision(id), { ...reject, expectedRevision: 2 })).status).toBe(409);
  expect(
    (await host.request("POST", decision(id), { ...reject, requesterId: core.requester.userId })).status,
  ).toBe(400);
  expect((await host.request("POST", decision(id), { ...reject, decision: "unrecognized" })).status).toBe(
    400,
  );
  expect((await host.request("POST", decision(id), { ...reject, expectedRevision: 0 })).status).toBe(400);
  for (const client of [admin, core.requester.client, core.teammate.client, core.outsider.client]) {
    expect((await client.request("GET", collection)).body).toEqual({ requests: [] });
    const miss = await client.request("POST", decision(randomUUID()), reject);
    const denied = await client.request("POST", decision(id), reject);
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual(miss.body);
  }
  for (const client of [admin, host, core.teammate.client, core.outsider.client]) {
    for (const path of [byOperation(body.operationId), byId(id)]) {
      const miss = await client.request("GET", byId(randomUUID()));
      const denied = await client.request("GET", path);
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual(miss.body);
    }
    expect((await client.request("DELETE", byId(id), cancel)).status).toBe(404);
  }
  expect((await host.request("POST", decision(id), reject)).body).toEqual({ ok: true });
  expect((await host.request("GET", collection)).body).toEqual({ requests: [] });
  expect(await state(id)).toMatchObject({ state: "rejected", revision: 2, erased: true });
  const { rows } = await su.query(
    "select action,user_id,actor_id,device_id,resource_id,session_id,organization_id from app.audit_events where resource_id=$1 order by occurred_at",
    [id],
  );
  const fields = {
    user_id: core.requester.userId,
    resource_id: id,
    session_id: draft.sessionId,
    organization_id: core.organizationId,
    device_id: core.deviceId,
  };
  expect(rows).toEqual([
    { ...fields, action: "work_admission.pending", actor_id: core.requester.userId },
    { ...fields, action: "work_admission.rejected", actor_id: core.host.userId },
  ]);
  await noEffects(draft.sessionId);
});

it("lost creation and decision responses recover one requester status", async () => {
  const client = core.requester.client;
  for (const terminal of ["rejected", "withdrawn", "expired"]) {
    const body = input();
    await drop(client, create, body, 202);
    const lookup = await client.request("GET", byOperation(body.operationId));
    expect(lookup.status).toBe(200);
    const draft = await start(body);
    expect(lookup.body).toEqual(draft);
    const id = draft.requestId;
    expect((await client.request("GET", byId(id))).body).toEqual(draft);
    expect((await client.request("POST", create, { ...body, prompt: "Different" })).status).toBe(409);
    if (terminal === "rejected") await drop(core.host.client, decision(id), reject, 200);
    else if (terminal === "withdrawn")
      expect((await client.request("DELETE", byId(id), cancel)).status).toBe(200);
    else {
      await expire(id);
      expect((await client.request("GET", byId(id))).body).toMatchObject({ state: "expired", revision: 1 });
      expect(await state(id)).toMatchObject({ state: "pending", revision: 1, erased: false });
      expect((await core.host.client.request("GET", collection)).body).toEqual({ requests: [] });
      expect((await core.host.client.request("POST", decision(id), reject)).status).toBe(409);
    }
    const final = (await client.request("GET", byId(id))).body;
    expect(final).toEqual({ ...draft, state: terminal, revision: 2, expiresAt: expect.any(String) });
    expect((await client.request("GET", byOperation(body.operationId))).body).toEqual(final);
    expect((await client.request("POST", create, body)).body).toEqual(final);
    expect((await client.request("POST", create, { ...body, title: "Change" })).status).toBe(409);
    expect(await state(id)).toMatchObject({ state: terminal, revision: 2, erased: true, fingerprint: true });
    expect((await core.host.client.request("POST", decision(id), reject)).status).toBe(404);
    await noEffects(draft.sessionId);
  }
});

it("serializes duplicate operations and competing terminal decisions on the database clock", async () => {
  for (const elapsed of [false, true]) {
    const body = input();
    const [first, second] = await Promise.all([start(body), start(body)]);
    expect(first).toEqual(second);
    const id = first.requestId;
    if (elapsed) await expire(id);
    const results = await Promise.all([
      core.host.client.request("POST", decision(id), reject),
      core.requester.client.request("DELETE", byId(id), cancel),
      core.host.client.request("POST", decision(id), reject),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(elapsed ? 0 : 1);
    expect(results.every((r) => [200, 404, 409].includes(r.status))).toBe(true);
    const row = await state(id);
    expect(row).toMatchObject({ revision: 2, erased: true });
    expect(elapsed ? ["expired"] : ["withdrawn", "rejected"]).toContain(row.state);
    expect(
      (await su.query("select action from app.audit_events where resource_id=$1 order by occurred_at", [id]))
        .rows,
    ).toEqual([{ action: "work_admission.pending" }, { action: `work_admission.${row.state}` }]);
    await noEffects(first.sessionId);
  }
});

it("hides the request when the verified owner, generation or device authority changes", async () => {
  const draft = await start();
  const device = [core.deviceId];
  const host = core.host.client;
  const change = (column: string, args: unknown[] = []) =>
    su.query(`update app.devices set ${column} where id=$1`, [...device, ...args]);
  const hidden = async () => {
    expect((await host.request("GET", collection)).body).toEqual({ requests: [] });
    expect((await host.request("POST", decision(draft.requestId), reject)).status).toBe(404);
    expect((await host.request("POST", decision(draft.requestId), accept)).status).toBe(404);
  };
  await noEffects(draft.sessionId);
  await change("owner_user_id=$2", [core.teammate.userId]);
  try {
    await hidden();
    expect((await core.teammate.client.request("GET", collection)).body).toEqual({ requests: [] });
  } finally {
    await change("owner_user_id=$2", [core.host.userId]);
  }
  await change("key_generation=key_generation+1");
  try {
    await hidden();
  } finally {
    await change("key_generation=key_generation-1");
  }
  const deny = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.host.userId,
    permission: "device.use",
    effect: "deny",
  });
  expect(deny.status).toBe(200);
  try {
    await hidden();
  } finally {
    await admin.request("DELETE", `/api/v1/permission-rules/${deny.body!.id}`);
  }
  expect((await core.requester.client.request("DELETE", byId(draft.requestId), cancel)).status).toBe(200);
  // A concurrent authorization check may have retired the old link while its
  // owner and key changed. Prove no delivery there, then drain a fresh signed link.
  const previous = core.device;
  await previous.close();
  expect(previous.frames.some((f) => f.type === "command" && f.sessionId === draft.sessionId)).toBe(false);
  expect(JSON.stringify(previous.frames).includes(canary)).toBe(false);
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, undefined, { steer: 1 });
  await noEffects(draft.sessionId);
});

it("broad sharing and administrator status do not authorize a service repository", async () => {
  const device = [core.deviceId];
  const original = await su.query("select host_kind from app.devices where id=$1", device);
  await su.query("update app.devices set shared=true,host_kind='service' where id=$1", device);
  try {
    const res = await admin.request("POST", create, input());
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ state: "pending" });
    expect((await admin.request("DELETE", byId(String(res.body!.requestId)), cancel)).status).toBe(200);
    await noEffects(String(res.body!.sessionId));
  } finally {
    await su.query("update app.devices set shared=false,host_kind=$2 where id=$1", [
      core.deviceId,
      original.rows[0].host_kind,
    ]);
  }
});

it("keeps drafts strict and outside the device state vocabulary", () => {
  const draft = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    revision: 1,
    state: "pending",
    expiresAt: new Date().toISOString(),
  };
  expect(WorkSessionLifecycle.parse("draft")).toBe("draft");
  expect(CreateWorkSessionResult.parse(draft)).toEqual(draft);
  expect(WorkSessionDraft.safeParse({ ...draft, prompt: canary }).success).toBe(false);
  expect(WorkAdmissionStatus.safeParse({ ...draft, activeSessionId: draft.sessionId }).success).toBe(false);
  expect(
    WorkAdmissionStatus.safeParse({ ...draft, state: "activated", activeSessionId: randomUUID() }).success,
  ).toBe(false);
  expect(WorkAdmissionStatus.safeParse({ ...draft, state: "other" }).success).toBe(false);
});

it("maintenance erases untouched expired intent exactly once and skips live requests", async () => {
  const stale = await start(),
    live = await start(),
    contended = await start();
  await expire(stale.requestId);
  await expire(contended.requestId);
  const { db, jobs } = stack.built.core;
  async function tick() {
    await db.withTenant({ organizationId: core.organizationId, userId: null }, (tx) =>
      jobs.sendInTx(tx, "work_session.scratch_scan", {}),
    );
    await jobs.drain("work_session.scratch_scan");
  }
  await su.query("begin");
  try {
    await su.query("select id from app.work_session_admissions where id=$1 for update", [
      contended.requestId,
    ]);
    await tick();
    expect(await state(stale.requestId)).toMatchObject({ state: "expired", revision: 2, erased: true });
    expect(await state(contended.requestId)).toMatchObject({ state: "pending", revision: 1, erased: false });
  } finally {
    await su.query("rollback");
  }
  await Promise.all([tick(), core.requester.client.request("DELETE", byId(contended.requestId), cancel)]);
  await tick();
  for (const draft of [stale, contended]) {
    expect(await state(draft.requestId)).toMatchObject({ state: "expired", revision: 2, erased: true });
    const result = await su.query(
      "select actor_kind,user_id,session_id from app.audit_events where resource_id=$1 and action='work_admission.expired'",
      [draft.requestId],
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ user_id: core.requester.userId, session_id: draft.sessionId });
    if (draft === stale) expect(result.rows[0].actor_kind).toBe("system");
    await noEffects(draft.sessionId);
  }
  expect(await state(live.requestId)).toMatchObject({ state: "pending", revision: 1, erased: false });
  expect((await core.requester.client.request("DELETE", byId(live.requestId), cancel)).status).toBe(200);
});

const accept = { expectedRevision: 1, decision: "accept" };
const privateStart = () => ({ ...input(), title: randomUUID(), prompt: randomUUID() });

it("one owner acceptance creates one session and one first command", async () => {
  const body = privateStart();
  const draft = await start(body);
  const { requestId, sessionId } = draft;
  const { requester, teammate, host, device } = core;
  const url = decision(requestId);
  for (const client of [admin, requester.client, teammate.client, core.outsider.client]) {
    const refused = await client.request("POST", url, accept);
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual((await client.request("POST", decision(randomUUID()), accept)).body);
  }
  expect((await host.client.request("POST", url, { ...accept, expectedRevision: 2 })).status).toBe(409);
  expect((await host.client.request("POST", url, { ...accept, requesterId: host.userId })).status).toBe(400);
  expect((await requester.client.request("GET", byId(requestId))).body).toEqual(draft);
  await noEffects(sessionId);
  const [response] = await Promise.all([
    host.client.request("POST", url, accept),
    drop(host.client, url, accept, 200),
  ]);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ ok: true });
  expect((await host.client.request("POST", url, accept)).body).toEqual({ ok: true });
  expect((await host.client.request("POST", url, reject)).status).toBe(404);
  expect((await requester.client.request("DELETE", byId(requestId), cancel)).status).not.toBe(200);
  const status = { ...draft, state: "activated", revision: 4, activeSessionId: sessionId };
  expect((await requester.client.request("GET", byId(requestId))).body).toEqual(status);
  expect((await requester.client.request("GET", byOperation(body.operationId))).body).toEqual(status);
  expect((await requester.client.request("POST", create, body)).body).toMatchObject({
    id: sessionId,
    createdBy: requester.userId,
  });
  expect((await requester.client.request("POST", create, { ...body, prompt: randomUUID() })).status).toBe(
    409,
  );
  const launch = await device.command("session.start", sessionId);
  expect(device.pending("prompt")).toHaveLength(0);
  device.ack(launch.id);
  device.event(sessionId, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
  });
  device.event(sessionId, { type: "session.state", status: "idle" });
  const first = await device.command("prompt", sessionId);
  const promptId = String(first.payload.promptId);
  expect(first.payload.text === body.prompt).toBe(true);
  device.ack(first.id);
  device.emitTurn(sessionId, { promptId, text: "Done" });
  const diff = await device.command("diff.request", sessionId);
  device.ack(diff.id);
  await deviceBarrier(device);
  const effects = await coreEffects(stack, core.organizationId, sessionId);
  expect(effects.commands.map((c) => [c.id, c.status, c.prompt])).toEqual([
    [launch.id, "acked", null],
    [first.id, "acked", promptId],
  ]);
  expect(effects.actors).toContainEqual(
    expect.objectContaining({
      action: "work_prompt.queued",
      author: requester.userId,
      prompt: promptId,
      client: "web",
    }),
  );
  expect(effects.usage).toBe(1);
  expect(
    (
      await su.query(
        `select s.created_by,c.created_by as creator, a.decided_by,
                          a.intent is null as erased,a.grant_id is null as single_use,p.author_user_id,
                          p.id=a.first_prompt_id as reserved, p.created_at=a.created_at as original_time,
                          p.author_agent_id,p.proposed_by_agent_id
    from app.work_session_admissions a
    join app.work_sessions s on s.id=a.activated_session_id
    join app.conversations c on c.id=s.conversation_id
    join app.work_prompts p on p.work_session_id=s.id where a.id=$1`,
        [requestId],
      )
    ).rows,
  ).toEqual([
    {
      created_by: requester.userId,
      creator: requester.userId,
      decided_by: host.userId,
      erased: true,
      single_use: true,
      author_user_id: requester.userId,
      reserved: true,
      original_time: true,
      author_agent_id: null,
      proposed_by_agent_id: null,
    },
  ]);
  expect((await su.query("select id from app.conversations where name=$1", [body.title])).rowCount).toBe(1);
  const audit = await su.query(
    `select action,actor_id,user_id,metadata::text as details from app.audit_events
    where resource_id=$1 order by occurred_at,id`,
    [requestId],
  );
  expect(audit.rows.map((r) => [r.action, r.actor_id, r.user_id])).toEqual(
    ["pending", "accepted", "promoting", "activated"].map((s) => [
      `work_admission.${s}`,
      s === "accepted" ? host.userId : requester.userId,
      requester.userId,
    ]),
  );
  expect(audit.rows.every((r) => !r.details.includes(body.title) && !r.details.includes(body.prompt))).toBe(
    true,
  );
  for (const who of [requester, teammate])
    await expectSingleSessionTurn(stack, who.client, sessionId, promptId, requester.userId);
  expect((await core.outsider.client.request("GET", `${create}/${sessionId}`)).status).toBe(404);
});

it.each(["accepted", "promoting"] as const)(
  "recovers a committed %s decision without a second start",
  async (expected) => {
    const body = privateStart();
    const draft = await start(body);
    const { sessionId, requestId } = draft;
    const audit = stack.built.core.audit;
    const original = audit.record.bind(audit);
    const failAt = expected === "accepted" ? "work_admission.promoting" : "work_session.created";
    const interruption = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
      if (event.sessionId === sessionId && event.action === failAt) throw new Error("Interrupted promotion");
      return original(tx, event);
    });
    try {
      expect((await core.host.client.request("POST", decision(requestId), accept)).status).toBe(500);
    } finally {
      interruption.mockRestore();
    }
    const client = core.requester.client;
    for (const path of [byId(requestId), byOperation(body.operationId)])
      expect((await client.request("GET", path)).body).toEqual({
        ...draft,
        state: expected,
        revision: expected === "accepted" ? 2 : 3,
      });
    expect((await client.request("POST", create, { ...body, title: randomUUID() })).status).toBe(409);
    await noEffects(sessionId);
    if (expected === "accepted")
      expect((await core.host.client.request("POST", decision(requestId), accept)).status).toBe(200);
    else expect((await client.request("POST", create, body)).body).toMatchObject({ id: sessionId });
    expect((await client.request("GET", byId(requestId))).body).toEqual({
      ...draft,
      state: "activated",
      revision: 4,
      activeSessionId: sessionId,
    });
    const cmd = await core.device.command("session.start", sessionId);
    core.device.ack(cmd.id);
    expect((await coreEffects(stack, core.organizationId, sessionId)).commands).toHaveLength(1);
    const deny = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: core.requester.userId,
      permission: "work_session.read",
      effect: "deny",
    });
    expect(deny.status).toBe(200);
    try {
      expect((await client.request("GET", byId(requestId))).body).toEqual({
        ...draft,
        state: "activated",
        revision: 4,
      });
    } finally {
      await admin.request("DELETE", `/api/v1/permission-rules/${deny.body!.id}`);
    }
  },
);

it("permanent requester refusal and changed private intent consume no work", async () => {
  for (const reason of ["work_session.prompt", "work_session.create", "changed"]) {
    const body = privateStart();
    const draft = await start(body);
    const { sessionId, requestId } = draft;
    let revoke: string | undefined;
    if (reason === "changed")
      await su.query(
        "update app.work_session_admissions set intent=intent||jsonb_build_object('prompt',$2::text) where id=$1",
        [requestId, randomUUID()],
      );
    else {
      const res = await admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: core.requester.userId,
        permission: reason,
        effect: "deny",
      });
      expect(res.status).toBe(200);
      revoke = String(res.body!.id);
    }
    try {
      expect((await core.host.client.request("POST", decision(requestId), accept)).body).toEqual({
        ok: true,
      });
    } finally {
      if (revoke) await admin.request("DELETE", `/api/v1/permission-rules/${revoke}`);
    }
    const failed = { ...draft, state: "failed", revision: 4 };
    expect((await core.requester.client.request("GET", byId(requestId))).body).toEqual(failed);
    expect((await core.requester.client.request("POST", create, body)).body).toEqual(failed);
    expect(await state(requestId)).toMatchObject({ state: "failed", erased: true });
    expect((await su.query("select id from app.conversations where name=$1", [body.title])).rowCount).toBe(0);
    await noEffects(sessionId);
  }
});

it("recovers only the exact original operation from an older normalized private row", async () => {
  for (const altered of [true, false]) {
    const body = { ...privateStart(), visibility: { kind: "owner" } };
    const { sessionId, requestId } = await start(body);
    // Version one persisted the effective target and mode even if the caller omitted them.
    await su.query(
      `update app.work_session_admissions
      set intent=(intent-'_admission')||jsonb_build_object('deviceId',device_id,'permissionMode',permission_mode,
      'visibility',jsonb_build_object('kind',$2::text))
      where id=$1`,
      [requestId, altered ? "project" : "owner"],
    );
    const host = core.host.client;
    expect((await host.request("POST", decision(requestId), accept)).body).toEqual({ ok: true });
    const result = (await core.requester.client.request("GET", byOperation(body.operationId))).body;
    expect(result).toMatchObject({ sessionId, state: altered ? "failed" : "activated", revision: 4 });
    expect(await state(requestId)).toMatchObject({ erased: true });
    if (altered) {
      expect((await core.requester.client.request("POST", create, body)).body).toEqual(result);
      await noEffects(sessionId);
      continue;
    }
    const cmd = await core.device.command("session.start", sessionId);
    core.device.ack(cmd.id);
    expect((await core.requester.client.request("POST", create, body)).body).toMatchObject({ id: sessionId });
    expect((await core.teammate.client.request("GET", `${create}/${sessionId}`)).status).toBe(404);
  }
});

it("keeps every terminal decision final even after an acceptance retry", async () => {
  for (const end of ["reject", "withdraw", "expire"]) {
    const draft = await start(privateStart());
    const path = decision(draft.requestId);
    const host = core.host.client;
    if (end === "reject") expect((await host.request("POST", path, reject)).status).toBe(200);
    else if (end === "withdraw")
      expect((await core.requester.client.request("DELETE", byId(draft.requestId), cancel)).status).toBe(200);
    else {
      await expire(draft.requestId);
      expect((await host.request("POST", path, accept)).status).toBe(409);
    }
    expect((await host.request("POST", path, accept)).status).toBe(404);
    expect(await state(draft.requestId)).toMatchObject({
      state: end === "reject" ? "rejected" : end === "withdraw" ? "withdrawn" : "expired",
      revision: 2,
      erased: true,
    });
    await noEffects(draft.sessionId);
  }
});

it("uses only the exact signed host grant and withholds navigation after read loss", async () => {
  const scope = {
    deviceId: core.deviceId,
    projectId: core.projectId,
    runtime: "claude-code" as const,
    maxMode: "default" as const,
  };
  await expect(grantWorkHost(stack, admin, scope)).rejects.toThrow();
  await expect(grantWorkHost(stack, core.host.client, { ...scope, teamId: randomUUID() })).rejects.toThrow();
  await grantWorkHost(stack, core.host.client, { ...scope, runtime: "codex" });
  const pending = await start();
  await noEffects(pending.sessionId);
  const grant = await grantWorkHost(stack, core.host.client, scope);
  const hostDeny = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.host.userId,
    permission: "device.use",
    effect: "deny",
  });
  expect(hostDeny.status).toBe(200);
  try {
    const paused = await start();
    await noEffects(paused.sessionId);
  } finally {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${hostDeny.body!.id}`)).status).toBe(200);
  }
  const client = core.requester.client;
  const body = { projectId: core.projectId, operationId: randomUUID() };
  const res = await client.request("POST", create, body);
  expect(res.status).toBe(200);
  const id = String(res.body!.id);
  const cmd = await core.device.command("session.start", id);
  core.device.ack(cmd.id);
  const lookup = await client.request("GET", byOperation(body.operationId));
  expect(lookup.body).toMatchObject({ state: "activated", sessionId: id, activeSessionId: id });
  expect(
    (
      await su.query(
        "select grant_id,grant_revision,activated_session_id,intent from app.work_session_admissions where session_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ grant_id: grant.id, grant_revision: grant.revision, activated_session_id: id, intent: null }]);
  expect((await client.request("POST", create, body)).body).toMatchObject({ id });
  const deny = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.requester.userId,
    permission: "work_session.read",
    effect: "deny",
  });
  expect(deny.status).toBe(200);
  try {
    const hidden = await client.request("GET", byOperation(body.operationId));
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({ state: "activated", sessionId: id });
    expect(hidden.body).not.toHaveProperty("activeSessionId");
    expect((await client.request("POST", create, body)).body).toEqual(hidden.body);
  } finally {
    await admin.request("DELETE", `/api/v1/permission-rules/${deny.body!.id}`);
  }
  expect(
    (
      await su.query("select id from app.device_commands where work_session_id=$1 and kind='session.start'", [
        id,
      ])
    ).rows,
  ).toHaveLength(1);
  expect((await client.request("GET", byId(pending.requestId))).body).toEqual(pending);
});

it("never accepts a device-originated draft", () => {
  expect(WorkSessionStatus.safeParse("draft").success).toBe(false);
  expect(SessionEvent.safeParse({ type: "session.state", status: "draft" }).success).toBe(false);
});
