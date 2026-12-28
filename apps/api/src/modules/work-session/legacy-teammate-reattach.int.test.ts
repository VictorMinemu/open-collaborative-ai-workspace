import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { deviceBarrier, grantSessionActions, workSessionCore } from "../../testing-work-session-core";
import { invite, settled } from "../../testing-workzone";
import { expireAdmissions } from "./admission";

/** Release gate box 3 (docs/self-hosting/upgrade-0.6.8-to-0.7.md): a teammate's session created on 0.6.8, on
 * someone else's server. It has no admission (ADR-0085 predates it), no recorded checkout and a provider thread.
 * ADR-0140: such a session, older than its device's first signed identity, comes back with no owner approval. */

let stack: TestStack;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let admin: TestClient;
let owner: TestClient;
let ownerId: string;
let su: pg.Client;
let generation: number;
const grants = () => `/api/v1/devices/${core.deviceId}/work-host-grants`;

beforeAll(async () => {
  stack = await startTestStack();
  admin = (await setupAdmin(stack)).client;
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const host = await invite(stack, admin, "host@example.test", "Fixture host", "developer");
  owner = host.client;
  ownerId = host.userId;
  core = await workSessionCore(stack, admin, su, owner);
  expect((await owner.request("PATCH", `/api/v1/devices/${core.deviceId}`, { shared: true })).status).toBe(
    200,
  );
  generation = (await su.query("select key_generation from app.devices where id=$1", [core.deviceId])).rows[0]
    .key_generation;
  await settled(stack, core.organizationId);
}, 180_000);
afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

/** A signed 0.7 runtime reconnecting with its live inventory (none of these sessions run). */
async function reconnect() {
  await core.device.close();
  core.device = await FakeDevice.connect(stack.baseUrl, core.token, [], { steer: 1, recovery: true });
  await deviceBarrier(core.device);
}

/** The teammate's session as 0.6.8 left it: it ran a turn on a provider thread, with no admission and no checkout.
 * `launchedOn: "0.7"` keeps the start's checkout project, the mark of a launch that can still prove its thread. */
async function legacyTeammateSession(launchedOn: "0.6.8" | "0.7" = "0.6.8") {
  const issued = await owner.request("POST", grants(), {
    scope: { kind: "project", projectId: core.projectId },
    runtime: "claude-code",
    maxMode: "default",
    keyGeneration: generation,
    expectedRevision: 0,
  });
  expect(issued.status).toBe(200);
  const revoke = () =>
    owner.request("DELETE", `${grants()}/${issued.body!.id}`, {
      keyGeneration: generation,
      expectedRevision: 1,
    });
  // A case that fails before the revocation below must not hold the next case's grant.
  onTestFinished(async () => void (await revoke()));
  const started = await core.requester.client.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    operationId: randomUUID(),
    permissionMode: "default",
    runtime: "claude-code",
    visibility: { kind: "project" },
    title: randomUUID(),
  });
  expect(started.status).toBe(200);
  const id = String(started.body!.id);
  // The project's one writer must be free for the next case.
  onTestFinished(async () => {
    await su.query("update app.work_sessions set status='archived' where id=$1", [id]);
  });
  const launch = await core.device.command("session.start", id);
  core.device.ack(launch.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: `rt-${id}` });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  // Replica mode skips the immutability triggers to fake rows written by 0.6.8.
  await su.query("begin");
  await su.query("set local session_replication_role = replica");
  await su.query("delete from app.work_session_admissions where session_id=$1", [id]);
  await su.query("update app.work_sessions set checkout_admission=null where id=$1", [id]);
  if (launchedOn === "0.6.8")
    await su.query(
      `update app.device_commands set payload = payload - 'checkoutProjectId'
        where work_session_id=$1 and kind='session.start'`,
      [id],
    );
  await su.query("commit");
  // 0.6.8 had no host grants either. With no admission left, revoking it stops nothing.
  expect((await revoke()).status).toBe(200);
  expect((await row(id)).status).toBe("idle");
  return id;
}

/** The fixture's device was signed when it was paired, so a session made through the API is newer than its first
 * signed identity. Moving its creation before that binding gives it the shape of every session 0.6.8 left behind. */
async function predateBinding(id: string) {
  await su.query("begin");
  await su.query("set local session_replication_role = replica");
  const { rowCount } = await su.query(
    `update app.work_sessions s set created_at = (
        select min(e.occurred_at) from app.audit_events e
         where e.organization_id=s.organization_id and e.action='device.identity_bound'
           and e.resource_type='device' and e.resource_id=s.device_id::text) - interval '4 days'
      where s.id=$1`,
    [id],
  );
  await su.query("commit");
  expect(rowCount).toBe(1);
}

const row = async (id: string) =>
  (
    await su.query(
      `select s.status, s.runtime_session_id as thread, a.state as request
         from app.work_sessions s left join app.work_session_admissions a on a.session_id=s.id where s.id=$1`,
      [id],
    )
  ).rows[0] as { status: string; thread: string | null; request: string | null };
const admission = async (id: string) =>
  (
    await su.query(
      `select id, state, revision, decided_by, key_generation, grant_id, intent,
              grandfathered_at is not null as grandfathered
         from app.work_session_admissions where session_id=$1`,
      [id],
    )
  ).rows;
const grandfathered = async (id: string) =>
  (
    await su.query(
      `select actor_kind, actor_id, user_id, resource_type, resource_id, device_id, metadata
         from app.audit_events where action='work_admission.grandfathered' and session_id=$1`,
      [id],
    )
  ).rows;
const starts = async (id: string) =>
  (
    await su.query(
      `select payload->>'resumeRuntimeSessionId' as resume from app.device_commands
        where work_session_id=$1 and kind='session.start' order by created_at`,
      [id],
    )
  ).rows as Array<{ resume: string | null }>;
const sentTo = (id: string) => core.device.frames.some((f) => f.type === "command" && f.sessionId === id);
const prompt = (id: string) =>
  core.requester.client.request("POST", `/api/v1/work-sessions/${id}/prompts`, { body: "Hello?" });
const requestOf = async (id: string) =>
  String((await su.query("select id from app.work_session_admissions where session_id=$1", [id])).rows[0].id);

/** The device takes the fresh start the API sends and reports a new provider thread. */
async function startsFresh(id: string) {
  const fresh = await core.device.command("session.start", id);
  expect(fresh.payload.resumeRuntimeSessionId).toBeUndefined();
  core.device.ack(fresh.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: `rt2-${id}` });
  core.device.event(id, { type: "session.state", status: "idle" });
  await deviceBarrier(core.device);
  expect(await row(id)).toEqual({ status: "idle", thread: `rt2-${id}`, request: "activated" });
  expect((await starts(id)).map((s) => s.resume)).toEqual([null, null]);
}

/** One audited admission per session, ids only, on the owner's standing authority. */
async function expectGrandfathered(id: string) {
  const [record] = await admission(id);
  // Recorded exactly as an owner's acceptance, so every rule deciding on one decides on it the same way.
  expect(record).toMatchObject({
    state: "activated",
    revision: 4,
    decided_by: ownerId,
    key_generation: generation,
    grant_id: null,
    intent: null,
    grandfathered: true,
  });
  expect(await grandfathered(id)).toEqual([
    {
      actor_kind: "system",
      actor_id: null,
      user_id: core.requester.userId,
      resource_type: "work_admission",
      resource_id: record.id,
      device_id: core.deviceId,
      metadata: { requesterId: core.requester.userId, trigger: expect.stringMatching(/^(hello|prompt)$/) },
    },
  ]);
}

/** A decided request stays final whatever its age: nothing runs, nobody is asked, nothing is admitted. */
async function expectParked(id: string, request: string) {
  await predateBinding(id);
  await reconnect();
  await reconnect();
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request });
  expect(sentTo(id)).toBe(false);
  expect(await starts(id)).toHaveLength(1);
  expect(await grandfathered(id)).toEqual([]);
  expect((await prompt(id)).status).toBe(409);
}

it("a 0.6.8 teammate session comes back on its device's signed hello with no owner approval", async () => {
  const id = await legacyTeammateSession();
  await predateBinding(id);
  await reconnect();
  // ADR-0140: nobody is asked. 0.7 can never prove the old thread, so it starts a fresh one on the same project.
  await startsFresh(id);
  await expectGrandfathered(id);
  expect((await owner.request("GET", "/api/v1/work-admissions")).body!.requests).toEqual([]);
  const answered = await prompt(id);
  expect(answered.status).toBe(200);
  const turn = await core.device.command("prompt", id);
  expect(turn.payload.promptId).toBe(answered.body!.id);
  core.device.ack(turn.id);
  await deviceBarrier(core.device);
  // A later hello never admits it twice.
  await reconnect();
  expect(await admission(id)).toHaveLength(1);
  expect(await grandfathered(id)).toHaveLength(1);
});

it("an expired request nobody answered comes back once the session predates the device's identity", async () => {
  const id = await legacyTeammateSession();
  // Newer than the device's first signed identity: ADR-0085 asks the owner once, and its expiry is final.
  await reconnect();
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "pending" });
  const before = await requestOf(id);
  await su.query("begin");
  await su.query("set local session_replication_role = replica");
  await su.query(
    "update app.work_session_admissions set expires_at=now() - interval '1 minute' where session_id=$1",
    [id],
  );
  await su.query("commit");
  await expireAdmissions(stack.built.core);
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "expired" });
  await reconnect();
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "expired" });
  expect(sentTo(id)).toBe(false);
  expect((await prompt(id)).status).toBe(409);
  // Staging's 30 sessions: created on 0.6.8, asked about on the first signed hello, never answered.
  await predateBinding(id);
  await reconnect();
  await startsFresh(id);
  await expectGrandfathered(id);
  expect(await requestOf(id)).toBe(before);
});

it("a refused request stays refused", async () => {
  const id = await legacyTeammateSession();
  await reconnect();
  const refused = await owner.request("POST", `/api/v1/work-admissions/${await requestOf(id)}/decision`, {
    decision: "reject",
    expectedRevision: 1,
  });
  expect(refused.status).toBe(200);
  await expectParked(id, "rejected");
});

it("a withdrawn request stays withdrawn", async () => {
  const id = await legacyTeammateSession();
  await reconnect();
  const withdrawn = await core.requester.client.request(
    "DELETE",
    `/api/v1/work-admissions/${await requestOf(id)}`,
    {
      expectedRevision: 1,
    },
  );
  expect(withdrawn.status).toBe(200);
  await expectParked(id, "withdrawn");
});

it("a refusal that lands after the deadline is a decision and stays final", async () => {
  const id = await legacyTeammateSession();
  await reconnect();
  await su.query("begin");
  await su.query("set local session_replication_role = replica");
  await su.query(
    "update app.work_session_admissions set expires_at=now() - interval '1 minute' where session_id=$1",
    [id],
  );
  await su.query("commit");
  const late = await owner.request("POST", `/api/v1/work-admissions/${await requestOf(id)}/decision`, {
    decision: "reject",
    expectedRevision: 1,
  });
  expect(late.status).toBe(409);
  expect(await admission(id)).toEqual([expect.objectContaining({ state: "expired", decided_by: ownerId })]);
  await expectParked(id, "expired");
});

it("a session started on 0.7 still waits for the owner", async () => {
  const draft = await core.requester.client.request("POST", "/api/v1/work-sessions", {
    projectId: core.projectId,
    operationId: randomUUID(),
    permissionMode: "default",
    runtime: "claude-code",
    visibility: { kind: "project" },
    title: randomUUID(),
  });
  expect(draft.status).toBe(202);
  const requestId = String(draft.body!.requestId);
  const sessionId = String(draft.body!.sessionId);
  onTestFinished(async () => {
    await core.requester.client.request("DELETE", `/api/v1/work-admissions/${requestId}`, {
      expectedRevision: 1,
    });
  });
  await reconnect();
  await reconnect();
  expect(
    (await su.query("select state from app.work_session_admissions where id=$1", [requestId])).rows,
  ).toEqual([{ state: "pending" }]);
  expect((await su.query("select id from app.work_sessions where id=$1", [sessionId])).rows).toEqual([]);
  expect(sentTo(sessionId)).toBe(false);
  expect(await grandfathered(sessionId)).toEqual([]);
});

it("a session that changed hands asks the owner, and the approval starts it fresh at once", async () => {
  const id = await legacyTeammateSession();
  await predateBinding(id);
  // Assign to me moved it to its current creator: the rule cannot tell when, so ADR-0085 decides.
  await su.query(
    `insert into app.audit_events (organization_id, actor_kind, actor_id, user_id, session_id, device_id,
       resource_type, resource_id, action, result)
     values ($1, 'user', $2, $2, $3, $4, 'work_session', $3, 'work_session.assigned', 'success')`,
    [core.organizationId, core.requester.userId, id, core.deviceId],
  );
  await reconnect();
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "pending" });
  expect(sentTo(id)).toBe(false);
  expect(await grandfathered(id)).toEqual([]);
  const accepted = await owner.request("POST", `/api/v1/work-admissions/${await requestOf(id)}/decision`, {
    decision: "accept",
    expectedRevision: 1,
  });
  expect(accepted.status).toBe(200);
  // 0.7 can never prove this thread (no start ever named a checkout), so it starts a fresh one, as on reconnect.
  await startsFresh(id);
  expect(await admission(id)).toEqual([
    expect.objectContaining({ state: "activated", grandfathered: false }),
  ]);
});

it("after approval, a 0.7 launch keeps its thread parked until its proof comes back", async () => {
  const id = await legacyTeammateSession("0.7");
  await reconnect();
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "pending" });
  const accepted = await owner.request("POST", `/api/v1/work-admissions/${await requestOf(id)}/decision`, {
    decision: "accept",
    expectedRevision: 1,
  });
  expect(accepted.status).toBe(200);
  await deviceBarrier(core.device);
  expect(await row(id)).toEqual({ status: "host_offline", thread: `rt-${id}`, request: "activated" });
  expect(sentTo(id)).toBe(false);
  expect(await starts(id)).toHaveLength(1);
});

it("a creator who may not launch it today gets nothing written, and comes back once allowed again", async () => {
  const id = await legacyTeammateSession();
  await predateBinding(id);
  const denial = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.requester.userId,
    permission: "work_session.create",
    effect: "deny",
  });
  expect(denial.status).toBe(200);
  const allow = () => admin.request("DELETE", `/api/v1/permission-rules/${denial.body!.id}`);
  onTestFinished(async () => void (await allow()));
  await reconnect();
  expect(await admission(id)).toEqual([]);
  expect(await grandfathered(id)).toEqual([]);
  expect(sentTo(id)).toBe(false);
  expect((await row(id)).status).toBe("host_offline");
  expect((await allow()).status).toBe(200);
  await reconnect();
  await startsFresh(id);
  await expectGrandfathered(id);
});

it("its creator's own prompt brings back a finished 0.6.8 session with no owner approval", async () => {
  const id = await legacyTeammateSession();
  await su.query("update app.work_sessions set status='completed' where id=$1", [id]);
  await predateBinding(id);
  // A finished session takes the prompt into its queue.
  const [rule] = (
    await grantSessionActions(admin, core.requester.userId, ["work_session.queue"], core.unitId)
  ).values();
  onTestFinished(async () => void (await admin.request("DELETE", `/api/v1/permission-rules/${rule}`)));
  const answered = await prompt(id);
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  await expectGrandfathered(id);
  expect((await grandfathered(id))[0].metadata.trigger).toBe("prompt");
  const reopened = await core.device.command("session.start", id);
  expect(reopened.payload.resumeRuntimeSessionId).toBeUndefined();
  core.device.ack(reopened.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: `rt2-${id}` });
  core.device.event(id, { type: "session.state", status: "idle" });
  const turn = await core.device.command("prompt", id);
  expect(turn.payload.promptId).toBe(answered.body!.id);
  core.device.ack(turn.id);
  await deviceBarrier(core.device);
  // Leave no turn running on the project's one writer for the next case.
  await reconnect();
});

it("another tenant, or another member, can never admit someone's session", async () => {
  const id = await legacyTeammateSession();
  await predateBinding(id);
  for (const [organizationId, userId] of [
    [core.foreignOrg, null],
    [core.foreignOrg, core.outsider.userId],
    [core.organizationId, core.teammate.userId],
    [core.organizationId, ownerId],
  ] as const) {
    await stack.built.core.db.withTenant({ organizationId, userId }, async (tx) => {
      expect((await tx.execute(sql`select * from app.grandfather_work_session(${id}::uuid)`)).rows).toEqual(
        [],
      );
    });
  }
  expect(await admission(id)).toEqual([]);
  // The session itself qualifies: its own device's signed hello admits it.
  await reconnect();
  await startsFresh(id);
  await expectGrandfathered(id);
});

it("the owner can still take a grandfathered session back, like any session they admitted", async () => {
  const id = await legacyTeammateSession();
  await predateBinding(id);
  await reconnect();
  await startsFresh(id);
  await expectGrandfathered(id);
  const share = (shared: boolean) => owner.request("PATCH", `/api/v1/devices/${core.deviceId}`, { shared });
  onTestFinished(async () => void (await share(true)));
  expect((await share(false)).status).toBe(200);
  const stop = await core.device.command("session.stop", id);
  core.device.ack(stop.id);
  await deviceBarrier(core.device);
  const before = await starts(id);
  await reconnect();
  // Nothing restarts it and nothing admits it again: the one admission keeps its row and its single audit event.
  expect(await starts(id)).toEqual(before);
  expect(await admission(id)).toEqual([expect.objectContaining({ state: "activated", grandfathered: true })]);
  expect(await grandfathered(id)).toHaveLength(1);
  expect((await prompt(id)).status).toBe(403);
});
