import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  STEER_FILES_NOTE,
  STEER_REFUSAL_TEXT,
  type SteerRefusal,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, type Frame, sleep } from "../../testing-device";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import {
  connectWithProject,
  createTeamProject,
  errorCode,
  invite,
  linkRepo,
  pairDevice,
  startSession,
  workPromptIntent,
} from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { sessionFacts } from "./facts";

/**
 * Steering a queued Work Zone prompt into the running turn (Phase 07.13.1.1.4, D-01 … D-03, D-06, D-07; ADR-0051), on a
 * real ephemeral PostgreSQL: `POST /work-sessions/:id/prompts/:pid/steer`, its refusals (409, the prompt stays queued),
 * who may steer, the device's `prompt.steered` confirmation (stored only for a join the API made), and the arbiter
 * that keeps the queue moving whichever prompt of the joined turn ends last.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
/** Announces steer for both runtimes. */
let mac: FakeDevice;
let macId: string;
let macProject: string;
/** An older daemon: no `steer` on any runtime entry. */
let old: FakeDevice;
let oldProject: string;
/** Announces steer for Codex only. */
let half: FakeDevice;
let halfProject: string;
/** A developer in the team project the Mac's repo is linked to, with a device grant as each case writes it. */
let sam: TestClient;
let samId: string;
let ownerUnit: string;
/**
 * A `standard` member of that team project denied `work_session.prompt` by an explicit user rule: what refuses him is
 * that rule, whichever grains his role holds (D-02 gives the standard role Work Zone).
 */
let stan: TestClient;
/** A developer outside the team project (outside the session's audience). */
let ana: TestClient;
/** The admin of another organization. */
let eve: TestClient;

type Cmd = Frame & { id: string; payload: Record<string, unknown>; sessionId: string };
type Json = Record<string, unknown>;

async function prompt(as: TestClient, sessionId: string, body: string): Promise<string> {
  const res = await (await workPromptIntent(as, sessionId, { body })).send();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.id as string;
}

const rawSteer = (as: TestClient, sessionId: string, promptId: string) =>
  as.rawRequest("POST", `/api/v1/work-sessions/${sessionId}/prompts/${promptId}/steer`);
const steer = async (as: TestClient, sessionId: string, promptId: string) =>
  (await workPromptIntent(as, sessionId, { steer: promptId })).send();

async function promptRow(id: string) {
  return (
    await su.query("select status, steered_into, permission_mode from app.work_prompts where id = $1", [id])
  ).rows[0] as { status: string; steered_into: string | null; permission_mode: string | null };
}

const promptIs = (id: string, status: string) =>
  eventually(async () => (await promptRow(id)).status === status);

async function sessionStatus(id: string): Promise<string> {
  return (await su.query("select status from app.work_sessions where id = $1", [id])).rows[0].status;
}

const sessionIs = (id: string, status: string) =>
  eventually(async () => (await sessionStatus(id)) === status);

async function sessionDto(as: TestClient, id: string): Promise<Json> {
  const res = await as.request("GET", `/api/v1/work-sessions/${id}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.session as Json;
}

async function auditOf(action: string, promptId: string) {
  const rows = await su.query(
    `select result, metadata, user_id, device_id, session_id from app.audit_events
      where action = $1 and metadata->>'promptId' = $2 order by occurred_at`,
    [action, promptId],
  );
  return rows.rows as Array<{
    result: string;
    metadata: Json;
    user_id: string | null;
    device_id: string | null;
    session_id: string | null;
  }>;
}

async function steeredEvents(sessionId: string) {
  const r = await su.query(
    `select payload from app.stream_events where stream_id = $1 and type = 'work_session.event'
        and payload->'event'->>'type' = 'prompt.steered' order by seq`,
    [`ws:${sessionId}`],
  );
  return r.rows.map((row) => (row.payload as { event: Json }).event);
}

/** 07.13.1.1.6 (D-02): the stored `prompt.started` events of `ws:<sessionId>` for `promptId`, in seq order. */
async function startedEvents(sessionId: string, promptId: string) {
  const r = await su.query(
    `select payload from app.stream_events where stream_id = $1 and type = 'work_session.event'
        and payload->'event'->>'type' = 'prompt.started' and payload->'event'->>'promptId' = $2 order by seq`,
    [`ws:${sessionId}`, promptId],
  );
  return r.rows.map((row) => (row.payload as { event: Json }).event);
}

/** 07.13.1.1.6 review WR-02: the stored `prompt.completed` events of `ws:<sessionId>` for `promptId`, in seq order. */
async function completedEvents(sessionId: string, promptId: string) {
  const r = await su.query(
    `select payload from app.stream_events where stream_id = $1 and type = 'work_session.event'
        and payload->'event'->>'type' = 'prompt.completed' and payload->'event'->>'promptId' = $2 order by seq`,
    [`ws:${sessionId}`, promptId],
  );
  return r.rows.map((row) => (row.payload as { event: Json }).event);
}

const completed = (device: FakeDevice, sessionId: string, promptId: string, extra: Json = {}) =>
  device.event(sessionId, {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...extra,
  });

/** A session on `device` whose first prompt `p1` runs (dispatched, acked and started on the device). */
async function running(device: FakeDevice, projectId: string, title: string) {
  const s = await startSession(admin, device, projectId, { title });
  const p1 = await prompt(admin, s, "Refactor the parser");
  const cmd = (await device.command("prompt", s)) as Cmd;
  device.ack(cmd.id);
  device.event(s, { type: "prompt.started", promptId: p1 });
  await promptIs(p1, "running");
  return { s, p1 };
}

/** 409 with `code` and its fixed sentence; the prompt stays queued, unsteered and unaudited, and nothing is sent. */
async function expectRefused(
  res: { status: number; body: Json | null },
  code: SteerRefusal,
  promptId: string,
  device: FakeDevice,
  /** What the prompt still is (a refused steer changes nothing). */
  row: { status: string; steered_into: string | null } = { status: "queued", steered_into: null },
  /** `work_prompt.steered` rows the prompt already had (a refusal adds none). */
  steeredAudits = 0,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(errorCode(res)).toBe(code);
  expect((res.body?.error as { message?: string } | undefined)?.message).toBe(STEER_REFUSAL_TEXT[code]);
  expect(await promptRow(promptId)).toMatchObject(row);
  expect(await auditOf("work_prompt.steered", promptId)).toHaveLength(steeredAudits);
  await sleep(150);
  expect(device.pending("prompt").filter((f) => (f.payload as Json).promptId === promptId)).toEqual([]);
}

/** Sam's grant on the Mac (`revoked` = his device access is gone). */
const grant = (principalId: string, maxMode: string, revoked = false) =>
  su.query(
    `insert into app.device_grants (organization_id, device_id, principal_kind, principal_id, max_mode, revoked_at)
     values ($1, $2, 'user', $3, $4, ${revoked ? "now()" : "null"})
     on conflict (device_id, principal_kind, principal_id)
     do update set max_mode = excluded.max_mode, revoked_at = excluded.revoked_at`,
    [orgId, macId, principalId, maxMode],
  );

/** Organization B: Eve leaves A and becomes the admin of her own organization (the 07.5 / 07.9 matrix pattern). */
async function moveToOrgB(userId: string) {
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `o-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, userId]);
}

beforeAll(async () => {
  // A closed device goes offline at once (its queued prompts then wait), not after the production grace.
  process.env.OCW_DEVICE_OFFLINE_GRACE_MS = "300";
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  adminId = (setup.body!.user as { id: string }).id;
  const pairedMac = await pairDevice(stack, admin, "Víctor's MacBook");
  macId = pairedMac.deviceId;
  ({ device: mac, projectId: macProject } = await connectWithProject(
    stack,
    admin,
    pairedMac.token,
    { localId: "lp_mac", name: "ocw" },
    { steer: 1 },
  ));
  const pairedOld = await pairDevice(stack, admin, "Old laptop");
  ({ device: old, projectId: oldProject } = await connectWithProject(stack, admin, pairedOld.token, {
    localId: "lp_old",
    name: "legacy",
  }));
  const pairedHalf = await pairDevice(stack, admin, "Codex box");
  ({ device: half, projectId: halfProject } = await connectWithProject(
    stack,
    admin,
    pairedHalf.token,
    { localId: "lp_half", name: "half" },
    { steer: { runtimes: ["codex"] } },
  ));

  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));
  const invitedStan = await invite(stack, admin, "stan@example.test", "Stan", "standard");
  stan = invitedStan.client;
  const denyPrompt = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: invitedStan.userId,
    permission: "work_session.prompt",
    effect: "deny",
  });
  expect(denyPrompt.status, JSON.stringify(denyPrompt.body)).toBe(200);
  ({ client: ana } = await invite(stack, admin, "ana@example.test", "Ana", "developer"));
  const invitedEve = await invite(stack, admin, "eve@example.test", "Eve", "developer");
  eve = invitedEve.client;
  await moveToOrgB(invitedEve.userId);
  // Explicit access (07.9-03, D-06): Sam and Stan see the Mac's sessions as fellow members of the team project its repo
  // is linked to; Ana does not.
  const { unitId } = await createTeamProject(stack, admin, {
    name: "Tandem",
    members: [{ userId: adminId }, { userId: samId }, { userId: invitedStan.userId }],
  });
  await linkRepo(stack, {
    organizationId: orgId,
    unitId,
    projectId: macProject,
    deviceId: macId,
    linkedBy: adminId,
  });
  await grantSessionActions(admin, adminId, [G.QUEUE, G.STEER], unitId);
  // Only the owner should have action rights on the older peers.
  ownerUnit = (
    await createTeamProject(stack, admin, { name: "Steer controls", members: [{ userId: adminId }] })
  ).unitId;
  for (const [projectId, deviceId] of [
    [oldProject, pairedOld.deviceId],
    [halfProject, pairedHalf.deviceId],
  ] as const)
    await linkRepo(stack, {
      organizationId: orgId,
      unitId: ownerUnit,
      projectId,
      deviceId,
      linkedBy: adminId,
    });
  await grantSessionActions(admin, adminId, [G.QUEUE, G.STEER], ownerUnit);
}, 180_000);

/** Sam may write here, so queue and steer come with it (ADR-0176): only a deny takes one away. */
async function denySam(permission: string, subjectId = samId) {
  const res = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId,
    permission,
    effect: "deny",
  });
  expect(res.status).toBe(200);
  return async () => {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${res.body!.id}`)).status).toBe(200);
  };
}

it("the same caller can submit by themselves and cannot queue against a deny", async () => {
  await grant(samId, "acceptEdits");
  const s = await startSession(admin, mac, macProject, { title: "Exact action" });
  const allows = (action: typeof G.PROMPT | typeof G.QUEUE | typeof G.STEER) =>
    stack.built.core.db.withTenant({ organizationId: orgId, userId: samId }, async (tx) => {
      const resource = await sessionFacts(tx, samId, { id: s, createdBy: adminId, deviceId: macId });
      return (
        await createPermissionService(stack.built.core).decide(
          tx,
          { kind: "user", userId: samId },
          action,
          resource,
        )
      ).allowed;
    });
  expect(await allows(G.PROMPT)).toBe(true);
  expect(await allows(G.QUEUE)).toBe(true);
  expect(await allows(G.STEER)).toBe(true);
  const intent = await workPromptIntent(sam, s, { body: "Sam's next instruction" });
  expect(intent.scope).toMatchObject({
    userId: samId,
    organizationId: orgId,
    sessionId: s,
    deviceId: macId,
    projectId: macProject,
  });
  const bytes = JSON.stringify(intent.body);
  const key = intent.mutation.operationId;
  const first = await prompt(sam, s, "Sam's first instruction");
  const cmd = await mac.command("prompt", s);
  expect(cmd.payload.promptId).toBe(first);
  mac.ack(cmd.id);
  mac.event(s, { type: "prompt.started", promptId: first });
  await promptIs(first, "running");
  const allow = await denySam(G.QUEUE);
  try {
    expect(await allows(G.PROMPT)).toBe(true);
    expect(await allows(G.QUEUE)).toBe(false);
    expect((await intent.send()).status).toBe(403);
    expect(
      (await su.query("select count(*)::int as n from app.work_prompts where work_session_id = $1", [s]))
        .rows[0].n,
    ).toBe(1);
  } finally {
    await allow();
  }
  expect(await allows(G.QUEUE)).toBe(true);
  const accepted = await intent.send();
  expect(accepted.status).toBe(200);
  const again = String(accepted.body!.id);
  expect(await promptRow(again)).toMatchObject({ status: "queued" });
  expect(JSON.stringify(intent.body)).toBe(bytes);
  expect(intent.mutation.operationId).toBe(key);
  completed(mac, s, first);
  const next = await mac.command("prompt", s);
  expect(next.payload.promptId).toBe(again);
  mac.ack(next.id);
  mac.emitTurn(s, { promptId: again, text: "Finished" });
  await promptIs(again, "completed");
});

afterAll(async () => {
  await mac?.close().catch(() => {});
  await old?.close().catch(() => {});
  await half?.close().catch(() => {});
  await su?.end();
  try {
    await stack?.stop();
  } finally {
    delete process.env.OCW_DEVICE_OFFLINE_GRACE_MS;
  }
});

async function delivery(s: string, promptId: string) {
  const {
    rows: [row],
  } = await su.query<{ attempt: string }>(
    `select execution_grant->>'id' as attempt from app.work_prompts where organization_id=$1 and work_session_id=$2 and id=$3`,
    [orgId, s, promptId],
  );
  return {
    body: randomUUID(),
    operationId: randomUUID(),
    requestedMode: "steer",
    expectedActivePromptId: promptId,
    expectedAttemptId: row!.attempt,
    expectedQueueRevision: (await sessionDto(admin, s)).queueRevision,
  };
}

it("unsupported Steer falls back once only with queue authority", async () => {
  for (const [device, project] of [
    [old, oldProject],
    [half, halfProject],
  ] as const) {
    const { s, p1 } = await running(device, project, "Next on an unsupported runtime");
    const earlier = await prompt(admin, s, randomUUID());
    const path = `/api/v1/work-sessions/${s}/prompts`;
    const intent = await delivery(s, p1);
    const before = await admin.request("GET", `/api/v1/work-sessions/${s}`);
    const withheld = await denySam(G.REORDER_QUEUE, adminId);
    expect((await admin.request("POST", path, intent)).status).toBe(403);
    expect((await admin.request("GET", `/api/v1/work-sessions/${s}`)).body!.prompts).toEqual(
      before.body!.prompts,
    );
    await withheld();
    {
      for (const extra of [
        { expectedAttemptId: randomUUID() },
        { expectedActivePromptId: randomUUID() },
        { expectedQueueRevision: 1 },
      ]) {
        expect((await admin.request("POST", path, { ...intent, ...extra })).status).toBe(409);
      }
      for (const extra of [
        { attachmentIds: [randomUUID()] },
        { supportsSteer: true },
        { delivery: "queue" },
        { originDeviceId: randomUUID() },
        { authorAgentId: randomUUID() },
      ]) {
        expect((await admin.request("POST", path, { ...intent, ...extra })).status).toBe(400);
      }
      const [a, b] = await Promise.all([
        admin.request("POST", path, intent),
        admin.request("POST", path, intent),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const id = String(a.body!.id);
      expect(b.body).toMatchObject({
        id,
        operationId: intent.operationId,
        requestedMode: "steer",
        runNext: true,
        status: "queued",
        executionMode: null,
      });
      const after = await admin.request("GET", `/api/v1/work-sessions/${s}`);
      expect((after.body!.session as Json).queueRevision).toBe(Number(intent.expectedQueueRevision) + 1);
      expect((after.body!.prompts as Json[]).filter((p) => p.status === "queued").map((p) => p.id)).toEqual([
        id,
        earlier,
      ]);
      expect(await auditOf("work_prompt.steer_fallback", id)).toMatchObject([
        {
          user_id: adminId,
          metadata: {
            requestedDelivery: "steer",
            operationId: intent.operationId,
            reason: "steer_unsupported",
          },
        },
      ]);
      expect(await auditOf("work_prompt.steered", id)).toEqual([]);
      expect(device.pending("prompt").filter((f) => f.sessionId === s)).toHaveLength(0);
      const explicit = await rawSteer(admin, s, id);
      expect(explicit.status).toBe(409);
      expect(errorCode(explicit)).toBe("steer_unsupported");
      expect((await admin.request("POST", path, { ...intent, body: randomUUID() })).status).toBe(409);
      completed(device, s, p1);
      const next = await device.command("prompt", s);
      expect(next.payload.promptId).toBe(id);
      expect(next.payload.delivery).not.toBe("steer");
      device.ack(next.id);
      device.event(s, { type: "prompt.started", promptId: id });
      await promptIs(id, "running");
      expect((await admin.request("POST", path, intent)).body).toMatchObject({
        id,
        requestedMode: "steer",
        executionMode: "queue",
      });
      expect(await auditOf("work_prompt.queued", id)).toHaveLength(1);
    }
  }
});

it("submits a single steer against the displayed attempt and keeps the author's decision", async () => {
  const { s, p1 } = await running(mac, macProject, "Targeted steer");
  const path = `/api/v1/work-sessions/${s}/prompts`;
  const intent = await delivery(s, p1);
  await grant(samId, "acceptEdits");
  const allow = await denySam(G.STEER);
  expect((await sam.request("POST", path, intent)).status).toBe(403);
  expect((await eve.request("POST", path, intent)).status).toBe(404);
  const detail = (await admin.request("GET", `/api/v1/work-sessions/${s}`)).body!;
  expect((detail.prompts as Json[]).find((p) => p.id === p1)).toMatchObject({
    attemptId: intent.expectedAttemptId,
  });
  expect(JSON.stringify(detail.events)).not.toContain(intent.expectedAttemptId);
  for (const incomplete of [
    { ...intent, operationId: undefined },
    { ...intent, expectedQueueRevision: undefined },
  ]) {
    expect(await admin.rawRequest("POST", path, incomplete)).toMatchObject({
      status: 409,
      body: { error: { code: "refresh_required" } },
    });
    expect((await sam.rawRequest("POST", path, incomplete)).status).toBe(403);
    expect((await eve.rawRequest("POST", path, incomplete)).status).toBe(404);
  }
  await allow();
  expect((await admin.rawRequest("POST", path, { ...intent, expectedAttemptId: undefined })).status).toBe(
    400,
  );
  const after = (await admin.request("GET", `/api/v1/work-sessions/${s}`)).body!;
  expect(after.prompts).toEqual(detail.prompts);
  expect((after.session as Json).queueRevision).toBe(intent.expectedQueueRevision);
  const [a, b] = await Promise.all([
    admin.request("POST", path, intent),
    admin.request("POST", path, intent),
  ]);
  expect([a.status, b.status]).toEqual([200, 200]);
  const id = String(a.body!.id);
  expect(b.body).toMatchObject({
    id,
    requestedMode: "steer",
    executionMode: null,
    status: "dispatched",
    steeredInto: p1,
  });
  const cmd = await mac.command("prompt", s);
  expect(cmd.payload).toMatchObject({
    delivery: "steer",
    promptId: id,
    controlTarget: { promptId: p1, attemptId: intent.expectedAttemptId },
  });
  expect(mac.pending("prompt").filter((f) => f.sessionId === s)).toHaveLength(0);
  mac.ack(cmd.id);
  await join(mac, s, id, p1);
  expect((await admin.request("POST", path, intent)).body).toMatchObject({ id, executionMode: "steer" });
  expect(await auditOf("work_prompt.steered", id)).toHaveLength(1);
  expect(await auditOf("work_prompt.joined", id)).toMatchObject([
    { metadata: { attemptId: intent.expectedAttemptId, requestedDelivery: "steer" } },
  ]);
  expect(await auditOf("work_prompt.steer_fallback", id)).toHaveLength(0);
});

describe("steer a queued prompt into the running turn (D-01, D-03)", () => {
  it("uses the reviewed queued version and records only one steer receipt", async () => {
    const { s, p1 } = await running(mac, macProject, "Queued receipt");
    const pid = await prompt(admin, s, "Human follow-up");
    const intent = await workPromptIntent(admin, s, { steer: pid });
    const path = `/api/v1/work-sessions/${s}/prompts/${pid}/steer`;
    expect(await admin.rawRequest("POST", path)).toMatchObject({
      status: 409,
      body: { error: { code: "refresh_required" } },
    });
    expect(
      await admin.rawRequest("POST", path, {
        ...intent.mutation,
        expectedQueueRevision: intent.mutation.expectedQueueRevision! + 1,
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "queue_conflict" } } });
    expect(
      await admin.rawRequest("POST", path, {
        ...intent.mutation,
        expectedVersion: intent.mutation.expectedVersion! + 1,
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "queue_conflict" } } });
    expect((await promptRow(pid)).status).toBe("queued");
    const [a, b] = await Promise.all([intent.send(), intent.send()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body).toMatchObject({ id: pid, steeredInto: p1 });
    const cmd = await mac.command("prompt", s);
    expect(cmd.payload).toMatchObject({ promptId: pid, delivery: "steer" });
    mac.ack(cmd.id);
    expect(await auditOf("work_prompt.steered", pid)).toHaveLength(1);
    expect(
      (
        await su.query(
          "select prompt_id from app.work_prompt_operations where organization_id=$1 and work_session_id=$2 and operation_id=$3 and verb='steer'",
          [orgId, s, intent.mutation.operationId],
        )
      ).rows,
    ).toEqual([{ prompt_id: pid }]);
    expect(
      (
        await admin.rawRequest("POST", path, {
          ...intent.mutation,
          expectedVersion: intent.mutation.expectedVersion! + 1,
        })
      ).status,
    ).toBe(409);
  });

  it("joins p2 to the running p1: dispatched, one steer command, audited, confirmed by the device", async () => {
    const { s, p1 } = await running(mac, macProject, "Tracer");
    const p2 = await prompt(admin, s, "Also keep the old API");
    expect((await promptRow(p2)).status).toBe("queued");
    expect((await sessionDto(admin, s)).steerable).toBe(true);

    const res = await steer(admin, s, p2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: p2, status: "dispatched", steeredInto: p1 });

    const cmd = (await mac.command("prompt", s)) as Cmd;
    expect(cmd.payload).toMatchObject({
      promptId: p2,
      text: "Also keep the old API",
      permissionMode: "default",
      delivery: "steer",
    });
    // Text only, on the turn's own account (the hub may add the per-prompt session tools grant at send time).
    for (const key of ["files", "imageAttachmentIds", "images", "account"])
      expect(cmd.payload).not.toHaveProperty(key);
    mac.ack(cmd.id);
    const dto = await sessionDto(admin, s);
    expect(dto).toMatchObject({ queuedCount: 0, steerable: true, status: "running" });
    const audit = await auditOf("work_prompt.steered", p2);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ result: "success", user_id: adminId, device_id: macId, session_id: s });
    // Review IN-08: the same mode flags as `work_prompt.dispatched`.
    expect(audit[0]!.metadata).toEqual({
      promptId: p2,
      intoPromptId: p1,
      authorId: adminId,
      requestedMode: "default",
      effectiveMode: "default",
      capped: false,
    });

    mac.event(s, { type: "prompt.steered", promptId: p2, intoPromptId: p1 });
    await promptIs(p2, "running");
    expect((await promptRow(p2)).steered_into).toBe(p1);
    expect(await steeredEvents(s)).toEqual([{ type: "prompt.steered", promptId: p2, intoPromptId: p1 }]);

    completed(mac, s, p1);
    completed(mac, s, p2);
    await promptIs(p2, "completed");
    expect((await promptRow(p1)).status).toBe("completed");
    await sessionIs(s, "idle");
  });

  it("an older daemon (no steer on its runtime entry): steerable false, 409 steer_unsupported", async () => {
    const { s } = await running(old, oldProject, "Older daemon");
    const p2 = await prompt(admin, s, "Steer me");
    expect((await sessionDto(admin, s)).steerable).toBe(false);
    await expectRefused(await steer(admin, s, p2), "steer_unsupported", p2, old);
  });
});

describe("every refusal leaves the prompt queued (D-01, D-02)", () => {
  it("prompt_not_queued: a prompt already steered, and a completed one", async () => {
    const { s, p1 } = await running(mac, macProject, "Twice");
    const p2 = await prompt(admin, s, "Once only");
    expect((await steer(admin, s, p2)).status).toBe(200);
    mac.ack(((await mac.command("prompt", s)) as Cmd).id);
    await expectRefused(
      await steer(admin, s, p2),
      "prompt_not_queued",
      p2,
      mac,
      { status: "dispatched", steered_into: p1 },
      1,
    );
    completed(mac, s, p1);
    completed(mac, s, p2);
    await promptIs(p1, "completed");
    await expectRefused(await steer(admin, s, p1), "prompt_not_queued", p1, mac, {
      status: "completed",
      steered_into: null,
    });
  });

  it("bot_prompt: a queued prompt a bot wrote waits for its own turn", async () => {
    const { s } = await running(mac, macProject, "Bot prompt");
    const p2 = await prompt(admin, s, "From the bot");
    const agent = await su.query(
      "insert into app.agents (organization_id, name, username, instructions, model_provider, model_id) values ($1, 'Scout', 'scout', 'Help', 'mock', 'mock-1') returning id",
      [orgId],
    );
    await su.query("update app.work_prompts set author_agent_id = $2 where id = $1", [p2, agent.rows[0].id]);
    await expectRefused(await steer(admin, s, p2), "bot_prompt", p2, mac);
  });

  it("has_files: a prompt with a file waits for the next turn (the message starts with the files note)", async () => {
    const { s } = await running(mac, macProject, "Files");
    const p2 = await prompt(admin, s, "See the attached plan");
    const conv = (await sessionDto(admin, s)).conversationId as string;
    await su.query(
      `insert into app.attachments (id, organization_id, conversation_id, work_prompt_id, uploader_id, filename,
         declared_type, content_type, size_bytes, status, has_renditions)
       values ($1, $2, $3, $4, $5, 'plan.pdf', 'application/pdf', 'application/pdf', 10, 'ready', false)`,
      [randomUUID(), orgId, conv, p2, adminId],
    );
    const res = await steer(admin, s, p2);
    expect((res.body?.error as { message?: string } | undefined)?.message?.startsWith(STEER_FILES_NOTE)).toBe(
      true,
    );
    await expectRefused(res, "has_files", p2, mac);
  });

  it("does not steer a plan-only author into a stronger turn after the grant changes", async () => {
    await grant(samId, "acceptEdits");
    const { s } = await running(mac, macProject, "No elevation");
    const p2 = await prompt(sam, s, "A lower turn");
    await grant(samId, "plan");
    await expectRefused(await steer(admin, s, p2), "author_not_allowed", p2, mac);
    await grant(samId, "acceptEdits");
  });

  it("does not steer after the original author's prompt permission is denied", async () => {
    await grant(samId, "acceptEdits");
    const { s } = await running(mac, macProject, "Original author");
    const p2 = await prompt(sam, s, "Queued before a deny");
    const deny = randomUUID();
    await su.query(
      `insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect)
        values($1,$2,'user',$3,'work_session.prompt','deny')`,
      [deny, orgId, samId],
    );
    try {
      await expectRefused(await steer(admin, s, p2), "author_not_allowed", p2, mac);
    } finally {
      await su.query("delete from app.permission_rules where id=$1", [deny]);
    }
  });

  it("author_not_allowed: the author's access is gone; nothing refused or steered is written", async () => {
    await grant(samId, "acceptEdits");
    const { s } = await running(mac, macProject, "Revoked author");
    const p2 = await prompt(sam, s, "Sam's follow-up");
    await grant(samId, "acceptEdits", true);
    await expectRefused(await steer(admin, s, p2), "author_not_allowed", p2, mac);
    expect(await auditOf("work_prompt.refused", p2)).toEqual([]);
  });

  it("steerable per runtime: a device announcing steer for Codex only refuses a Claude Code session", async () => {
    const { s } = await running(half, halfProject, "Claude on a Codex-only device");
    const p2 = await prompt(admin, s, "Steer me");
    expect((await sessionDto(admin, s)).steerable).toBe(false);
    await expectRefused(await steer(admin, s, p2), "steer_unsupported", p2, half);
  });

  it("not_running: a prompt queued while the session's device is offline", async () => {
    const s = await startSession(admin, half, halfProject, { title: "Offline" });
    await half.close();
    await sessionIs(s, "host_offline");
    const p2 = await prompt(admin, s, "Later");
    await expectRefused(await steer(admin, s, p2), "not_running", p2, half);
  });
});

describe("who may steer (D-01, T-07.13.1.1.4-02-05)", () => {
  it("403 for a member denied work_session.prompt; 404 outside the audience, in another organization, for an unknown prompt", async () => {
    const { s } = await running(mac, macProject, "Guarded");
    const p2 = await prompt(admin, s, "Queued");
    expect((await rawSteer(stan, s, p2)).status).toBe(403);
    const missing = (await ana.request("POST", `/api/v1/work-sessions/${randomUUID()}/prompts/${p2}/steer`))
      .body;
    const outside = await rawSteer(ana, s, p2);
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(missing);
    const other = await rawSteer(eve, s, p2);
    expect(other.status).toBe(404);
    expect((other.body?.error as { message?: string } | undefined)?.message).toBe("Work session not found");
    const unknown = await rawSteer(admin, s, randomUUID());
    expect(unknown.status).toBe(404);
    expect((unknown.body?.error as { message?: string } | undefined)?.message).toBe("Prompt not found");
    expect(await promptRow(p2)).toMatchObject({ status: "queued", steered_into: null });
    expect(await auditOf("work_prompt.steered", p2)).toEqual([]);
  });
});

/** Queue `body` on the running session `s` and steer it: answers the prompt id, its steer command acked unless told. */
async function steeredPrompt(device: FakeDevice, s: string, body: string, ack = true) {
  const id = await prompt(admin, s, body);
  const res = await steer(admin, s, id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const cmd = (await device.command("prompt", s)) as Cmd;
  expect(cmd.payload).toMatchObject({ promptId: id, delivery: "steer" });
  if (ack) device.ack(cmd.id);
  return { id, cmd };
}

/** The device confirms `p2` joined the turn of `p1`. */
async function join(device: FakeDevice, s: string, p2: string, p1: string) {
  device.event(s, { type: "prompt.steered", promptId: p2, intoPromptId: p1 });
  await promptIs(p2, "running");
}

/** Nothing dispatched `p3` (still queued, no command for it) and the session still runs. */
async function stillWaits(device: FakeDevice, s: string, p3: string, status = "running") {
  await sleep(250);
  expect((await promptRow(p3)).status).toBe("queued");
  expect(device.pending("prompt").filter((f) => (f.payload as Json).promptId === p3)).toEqual([]);
  expect(await sessionStatus(s)).toBe(status);
}

/** `p3` goes out as a normal next turn (no `delivery: "steer"`). */
async function dispatchedNext(device: FakeDevice, s: string, p3: string) {
  const cmd = (await device.command("prompt", s)) as Cmd;
  expect(cmd.payload.promptId).toBe(p3);
  expect(cmd.payload).not.toHaveProperty("delivery");
  await promptIs(p3, "dispatched");
  device.ack(cmd.id);
}

async function usageAttempts(ids: string[]) {
  const result = await su.query<{ grant_id: string; state: string }>(
    "select grant_id,state from app.usage_attempts where organization_id=$1 and producer='work_zone' and grant_id=any($2::uuid[]) order by grant_id",
    [orgId, ids],
  );
  return result.rows;
}

it("the adapter starts a steer as its own turn and no copy is enqueued", async () => {
  const { s, p1 } = await running(mac, macProject, "Own attempt");
  const intent = await delivery(s, p1);
  const path = `/api/v1/work-sessions/${s}/prompts`;
  const answer = await admin.request("POST", path, intent);
  expect(answer.status).toBe(200);
  const id = String(answer.body!.id);
  const cmd = await mac.command("prompt", s);
  expect(cmd.payload.promptId).toBe(id);
  mac.ack(cmd.id);
  const attempts = [intent.expectedAttemptId, cmd.id];
  expect(await usageAttempts(attempts)).toMatchObject([{ grant_id: intent.expectedAttemptId }]);
  completed(mac, s, p1);
  await promptIs(p1, "completed");
  mac.event(s, { type: "prompt.started", promptId: id });
  mac.event(s, { type: "prompt.started", promptId: id });
  mac.event(s, { type: "prompt.steered", promptId: id, intoPromptId: p1 });
  await deviceBarrier(mac);
  expect((await delivery(s, id)).expectedAttemptId).toBe(cmd.id);
  expect(await startedEvents(s, id)).toEqual([{ type: "prompt.started", promptId: id, fromSteer: true }]);
  expect(await steeredEvents(s)).toHaveLength(0);
  expect((await admin.request("POST", path, intent)).body).toMatchObject({
    id,
    requestedMode: "steer",
    executionMode: "queue",
    steeredInto: null,
    status: "running",
  });
  expect(await auditOf("work_prompt.dispatched", id)).toMatchObject([
    { metadata: { attemptId: cmd.id, requestedDelivery: "steer" } },
  ]);
  expect((await usageAttempts(attempts)).map((a) => a.grant_id)).toEqual(attempts.toSorted());
  completed(mac, s, id, { usage: { inputTokens: 2, outputTokens: 1 } });
  completed(mac, s, id, { usage: { inputTokens: 2, outputTokens: 1 } });
  await deviceBarrier(mac);
  expect(await promptRow(id)).toMatchObject({ steered_into: null, status: "completed" });
  expect(await usageAttempts([cmd.id])).toEqual([{ grant_id: cmd.id, state: "settled" }]);
  expect(mac.pending("prompt").filter((c) => c.sessionId === s)).toHaveLength(0);
});

it("keeps an own-turn steer parked after completion until its original receipt", async () => {
  const { s, p1 } = await running(mac, macProject, "Late receipt");
  const { id, cmd } = await steeredPrompt(mac, s, "Follow up", false);
  const waiting = await prompt(admin, s, "After the receipt");
  completed(mac, s, p1);
  mac.event(s, { type: "prompt.started", promptId: id });
  completed(mac, s, id);
  await deviceBarrier(mac);
  expect((await promptRow(id)).status).toBe("completed");
  expect((await promptRow(waiting)).status).toBe("queued");
  expect(mac.pending("prompt").filter((c) => c.sessionId === s)).toHaveLength(0);
  mac.ack(cmd.id);
  mac.ack(cmd.id);
  await dispatchedNext(mac, s, waiting);
  await deviceBarrier(mac);
  expect(mac.pending("prompt").filter((c) => c.sessionId === s)).toHaveLength(0);
  expect(await usageAttempts([cmd.id])).toHaveLength(1);
});

it("refuses a join to a replaced attempt and never charges a joined message", async () => {
  const { s, p1 } = await running(mac, macProject, "Matching receipt");
  const { expectedAttemptId: attempt } = await delivery(s, p1);
  const { id, cmd } = await steeredPrompt(mac, s, "Also check comments");
  const change = (key: string) =>
    su.query(
      "update app.work_prompts set execution_grant=jsonb_set(execution_grant,'{id}',to_jsonb($1::text)) where organization_id=$2 and work_session_id=$3 and id=$4",
      [key, orgId, s, p1],
    );
  await change(randomUUID());
  mac.event(s, { type: "prompt.steered", promptId: id, intoPromptId: p1 });
  mac.event(s, { type: "prompt.started", promptId: id });
  await deviceBarrier(mac);
  expect((await promptRow(id)).status).toBe("dispatched");
  expect(await steeredEvents(s)).toHaveLength(0);
  expect(await startedEvents(s, id)).toHaveLength(0);
  await change(attempt);
  for (const field of ["generation", "version"] as const) {
    // Model evidence issued by a prior host generation or a previous queue revision.
    const setProof = (delta: number) =>
      su.query(
        "update app.device_commands set payload=jsonb_set(payload, array['promptAuthority',$1],to_jsonb((payload->'promptAuthority'->>$1)::int+$2)) where organization_id=$3 and work_session_id=$4 and id=$5",
        [field, delta, orgId, s, cmd.id],
      );
    await setProof(1);
    mac.event(s, { type: "prompt.steered", promptId: id, intoPromptId: p1 });
    await deviceBarrier(mac);
    expect((await promptRow(id)).status).toBe("dispatched");
    await setProof(-1);
  }
  await join(mac, s, id, p1);
  mac.event(s, { type: "prompt.started", promptId: id });
  completed(mac, s, id);
  completed(mac, s, p1);
  await deviceBarrier(mac);
  expect(await startedEvents(s, id)).toHaveLength(0);
  expect(await steeredEvents(s)).toHaveLength(1);
  expect(await usageAttempts([cmd.id, attempt])).toMatchObject([{ grant_id: attempt }]);
});

describe("the queue never stalls, whichever prompt ends last (D-06)", () => {
  it("main first: p3 waits for the steered p2, then runs", async () => {
    const { s, p1 } = await running(mac, macProject, "Main first");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    await join(mac, s, p2, p1);
    const p3 = await prompt(admin, s, "Next");
    completed(mac, s, p1);
    await promptIs(p1, "completed");
    await stillWaits(mac, s, p3);
    completed(mac, s, p2);
    await promptIs(p2, "completed");
    await dispatchedNext(mac, s, p3);
    expect(await sessionStatus(s)).toBe("running");
  });

  it("steered first: nothing moves until the main prompt ends", async () => {
    const { s, p1 } = await running(mac, macProject, "Steered first");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    await join(mac, s, p2, p1);
    const p3 = await prompt(admin, s, "Next");
    completed(mac, s, p2);
    await promptIs(p2, "completed");
    await stillWaits(mac, s, p3);
    completed(mac, s, p1);
    await promptIs(p1, "completed");
    await dispatchedNext(mac, s, p3);
  });

  it("own turn: a steer that could not join starts as its own turn and loses steeredInto", async () => {
    const { s, p1 } = await running(mac, macProject, "Own turn");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    const p3 = await prompt(admin, s, "Next");
    completed(mac, s, p1);
    await promptIs(p1, "completed");
    await stillWaits(mac, s, p3);
    mac.event(s, { type: "prompt.started", promptId: p2 });
    await promptIs(p2, "running");
    expect((await promptRow(p2)).steered_into).toBeNull();
    expect(await sessionStatus(s)).toBe("running");
    // 07.13.1.1.6 (D-02): the stream says so ("Ran as the next turn"); p1, a normal turn, carries no fromSteer.
    expect(await startedEvents(s, p2)).toEqual([{ type: "prompt.started", promptId: p2, fromSteer: true }]);
    expect(await startedEvents(s, p1)).toEqual([{ type: "prompt.started", promptId: p1 }]);
    // Review IN-08: a steer that runs as its own turn is a turn: its mode is audited as every dispatched turn's is.
    const dispatched = await auditOf("work_prompt.dispatched", p2);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.metadata).toMatchObject({
      promptId: p2,
      authorUserId: adminId,
      requestedMode: "default",
      effectiveMode: "default",
      capped: false,
      steered: true,
    });
    completed(mac, s, p2);
    await dispatchedNext(mac, s, p3);
  });

  it("a device's own fromSteer never reaches the stream (07.13.1.1.6 D-02)", async () => {
    const s = await startSession(admin, mac, macProject, { title: "Forged fromSteer" });
    const p1 = await prompt(admin, s, "Refactor the parser");
    const cmd = (await mac.command("prompt", s)) as Cmd;
    mac.ack(cmd.id);
    mac.event(s, { type: "prompt.started", promptId: p1, fromSteer: true });
    await promptIs(p1, "running");
    const stored = await startedEvents(s, p1);
    expect(stored).toEqual([{ type: "prompt.started", promptId: p1 }]);
    expect(stored[0]).not.toHaveProperty("fromSteer");
    expect(await sessionStatus(s)).toBe("running");
    completed(mac, s, p1);
    await promptIs(p1, "completed");
  });

  it("review WR-02: only a steer that ends without joining or starting is stored with steerEnded", async () => {
    const { s, p1 } = await running(mac, macProject, "Steer ended");
    const { id: p2 } = await steeredPrompt(mac, s, "Never read");
    const { id: p3 } = await steeredPrompt(mac, s, "Read");
    await join(mac, s, p3, p1);
    // A device's own steerEnded is dropped: p1 is a turn (zero usage, as after a crash) and p3 a joined steer.
    completed(mac, s, p1, { isError: true, steerEnded: true });
    await promptIs(p1, "failed");
    completed(mac, s, p3, { steerEnded: true });
    await promptIs(p3, "completed");
    completed(mac, s, p2, { isError: true, interrupted: true });
    await promptIs(p2, "cancelled");
    expect(await completedEvents(s, p1)).toEqual([
      { type: "prompt.completed", promptId: p1, usage: { inputTokens: 0, outputTokens: 0 }, isError: true },
    ]);
    expect(await completedEvents(s, p3)).toEqual([
      { type: "prompt.completed", promptId: p3, usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(await completedEvents(s, p2)).toEqual([
      {
        type: "prompt.completed",
        promptId: p2,
        usage: { inputTokens: 0, outputTokens: 0 },
        isError: true,
        interrupted: true,
        steerEnded: true,
      },
    ]);
  });

  it("a failed steer command fails the steer only, visibly; the turn runs on and p3 waits for it", async () => {
    const { s, p1 } = await running(mac, macProject, "Failed steer");
    const { id: p2, cmd } = await steeredPrompt(mac, s, "Steer", false);
    const p3 = await prompt(admin, s, "Next");
    mac.ack(cmd.id, false, "The runtime refused the message");
    await promptIs(p2, "failed");
    // Review WR-02, IN-02: it never joined, so it reads as its own failed prompt, and its reason is shown at once.
    expect((await promptRow(p2)).steered_into).toBeNull();
    const err = await su.query("select last_error from app.work_sessions where id = $1", [s]);
    expect(err.rows[0].last_error).toBe("The runtime refused the message");
    await stillWaits(mac, s, p3);
    expect((await promptRow(p1)).status).toBe("running");
    completed(mac, s, p1);
    await dispatchedNext(mac, s, p3);
  });

  it("Codex race: the join is confirmed after the main turn ended and the device said idle; p3 waits for the steer", async () => {
    const { s, p1 } = await running(mac, macProject, "Late join");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    const p3 = await prompt(admin, s, "Next");
    completed(mac, s, p1);
    mac.event(s, { type: "session.state", status: "idle" });
    await promptIs(p1, "completed");
    await stillWaits(mac, s, p3);
    await join(mac, s, p2, p1);
    expect((await promptRow(p2)).steered_into).toBe(p1);
    expect(await steeredEvents(s)).toEqual([{ type: "prompt.steered", promptId: p2, intoPromptId: p1 }]);
    await stillWaits(mac, s, p3);
    completed(mac, s, p2);
    await promptIs(p2, "completed");
    await dispatchedNext(mac, s, p3);
  });

  it("an interrupted joined turn ends its steers with it (cancelled, failed); then the queue moves", async () => {
    const { s, p1 } = await running(mac, macProject, "Interrupted");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    const { id: p4 } = await steeredPrompt(mac, s, "Steer again");
    await join(mac, s, p2, p1);
    await join(mac, s, p4, p1);
    const p3 = await prompt(admin, s, "Next");
    completed(mac, s, p1, { interrupted: true });
    completed(mac, s, p2, { isError: true, interrupted: true });
    await promptIs(p2, "cancelled");
    await stillWaits(mac, s, p3);
    // The Codex process died: its steer closes with isError.
    completed(mac, s, p4, { isError: true });
    await promptIs(p4, "failed");
    expect((await promptRow(p1)).status).toBe("cancelled");
    await dispatchedNext(mac, s, p3);
  });
});

describe("the device cannot forge a join (D-03, T-07.13.1.1.4-02-02)", () => {
  it("drops prompt.steered for a queued prompt, another target, another session, a finished prompt or a non-UUID", async () => {
    const other = await running(mac, macProject, "Other session");
    const { id: q } = await steeredPrompt(mac, other.s, "Theirs");
    const { s, p1 } = await running(mac, macProject, "Forged");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer");
    const p3 = await prompt(admin, s, "Queued");
    const forged = [
      { promptId: p3, intoPromptId: p1 },
      { promptId: p2, intoPromptId: p3 },
      { promptId: q, intoPromptId: other.p1 },
      { promptId: other.p1, intoPromptId: p1 },
      { promptId: "not-a-uuid", intoPromptId: p1 },
      { promptId: p2, intoPromptId: "not-a-uuid" },
    ];
    for (const ids of forged) mac.event(s, { type: "prompt.steered", ...ids });
    completed(mac, other.s, other.p1);
    await promptIs(other.p1, "completed");
    mac.event(s, { type: "prompt.steered", promptId: other.p1, intoPromptId: p1 });
    // A marker event after the forged ones: once it is stored, every forged one before it was handled.
    mac.event(s, { type: "session.error", message: "marker" });
    await eventually(async () => {
      const r = await su.query("select last_error from app.work_sessions where id = $1", [s]);
      return r.rows[0].last_error === "marker";
    });
    expect(await steeredEvents(s)).toEqual([]);
    expect(await promptRow(p2)).toMatchObject({ status: "dispatched", steered_into: p1 });
    expect(await promptRow(p3)).toMatchObject({ status: "queued", steered_into: null });
    expect(await promptRow(q)).toMatchObject({ status: "dispatched", steered_into: other.p1 });
    expect((await promptRow(other.p1)).status).toBe("completed");
  });
});

describe("requeues and approvals (D-03, D-07)", () => {
  it("a steering prompt a daemon restart puts back in the queue reads queued with steeredInto null", async () => {
    const paired = await pairDevice(stack, admin, "Restart box");
    const first = await connectWithProject(
      stack,
      admin,
      paired.token,
      { localId: "lp_rs", name: "restart" },
      { steer: 1 },
    );
    await linkRepo(stack, {
      organizationId: orgId,
      unitId: ownerUnit,
      projectId: first.projectId,
      deviceId: paired.deviceId,
      linkedBy: adminId,
    });
    const { s } = await running(first.device, first.projectId, "Restarted");
    const { id: p2 } = await steeredPrompt(first.device, s, "Steer");
    await first.device.close();
    // The new daemon does not have the session: the unstarted steer goes back to the queue, the running turn is lost.
    const again = await FakeDevice.connect(stack.baseUrl, paired.token, [], { steer: 1 });
    try {
      await eventually(async () => (await promptRow(p2)).status === "queued");
      expect((await promptRow(p2)).steered_into).toBeNull();
    } finally {
      await again.close();
    }
  });

  it("steering never touches a pending approval", async () => {
    const { s, p1 } = await running(mac, macProject, "Approval");
    const approvalId = randomUUID();
    mac.event(s, { type: "approval.requested", approvalId, tool: "Bash", summary: "Run tests", paths: [] });
    await sessionIs(s, "waiting_approval");
    const { id: p2 } = await steeredPrompt(mac, s, "Steer while it waits");
    await join(mac, s, p2, p1);
    const approval = await su.query("select status from app.work_approvals where id = $1", [approvalId]);
    expect(approval.rows[0].status).toBe("pending");
    expect(await sessionStatus(s)).toBe("waiting_approval");
  });
});

describe("07.13.1.1.4 review: a steer is never lost, never hidden and never the turn's owner", () => {
  it("WR-01: a steer the runtime never took goes back to the queue (before p3) when the session fails", async () => {
    const { s, p1 } = await running(mac, macProject, "Process died");
    const { id: p2 } = await steeredPrompt(mac, s, "Never taken");
    const { id: p4 } = await steeredPrompt(mac, s, "Joined");
    await join(mac, s, p4, p1);
    const p3 = await prompt(admin, s, "Next");
    // The device fails the running turn and the joined steer, says nothing of p2, then the session ends.
    completed(mac, s, p1, { isError: true });
    completed(mac, s, p4, { isError: true });
    mac.event(s, { type: "session.state", status: "failed" });
    // ADR-0200: the process ended under the turn, so a new one starts and the turn goes on there.
    await sessionIs(s, "provisioning");
    expect(await promptRow(p2)).toMatchObject({ status: "queued", steered_into: null });
    expect((await promptRow(p4)).status).toBe("failed");
    expect(await promptRow(p1)).toMatchObject({ status: "queued", pause: { reason: "restart", lost: true } });
    const order = await su.query(
      "select id from app.work_prompts where work_session_id = $1 and status = 'queued' order by position",
      [s],
    );
    expect(order.rows.map((r) => r.id).filter((id) => id !== p1)).toEqual([p2, p3]);
  });

  it("WR-02: a steer that ends without joining (never started) reads as its own failed prompt", async () => {
    const { s, p1 } = await running(mac, macProject, "Ended unjoined");
    const { id: p2 } = await steeredPrompt(mac, s, "Kept, never started");
    completed(mac, s, p1);
    await promptIs(p1, "completed");
    completed(mac, s, p2, { isError: true });
    await promptIs(p2, "failed");
    expect((await promptRow(p2)).steered_into).toBeNull();
    await sessionIs(s, "idle");
  });

  it("WR-07: a joined steer that ends last never takes the turn's 'Your turn' from its author", async () => {
    await grant(samId, "acceptEdits");
    const { s, p1 } = await running(mac, macProject, "Your turn");
    const p2 = await prompt(sam, s, "Sam's steer");
    const res = await steer(sam, s, p2);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    mac.ack(((await mac.command("prompt", s)) as Cmd).id);
    await join(mac, s, p2, p1);
    completed(mac, s, p1);
    await promptIs(p1, "completed");
    await sleep(20);
    completed(mac, s, p2);
    await promptIs(p2, "completed");
    await sessionIs(s, "idle");
    expect(((await sessionDto(admin, s)).attention as Json).lastTurnEndedAt).toEqual(expect.any(String));
    expect(((await sessionDto(sam, s)).attention as Json).lastTurnEndedAt).toBeNull();
  });
});
