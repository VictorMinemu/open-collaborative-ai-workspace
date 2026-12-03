import { STEER_REFUSAL_TEXT, type SteerRefusal } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice, type Frame, sleep } from "../../testing-device";
import { connectWithProject, errorCode, pairDevice, startSession } from "../../testing-workzone";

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

type Cmd = Frame & { id: string; payload: Record<string, unknown>; sessionId: string };
type Json = Record<string, unknown>;

async function prompt(as: TestClient, sessionId: string, body: string): Promise<string> {
  const res = await as.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.id as string;
}

const steer = (as: TestClient, sessionId: string, promptId: string) =>
  as.request("POST", `/api/v1/work-sessions/${sessionId}/prompts/${promptId}/steer`);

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
  status = "queued",
) {
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(errorCode(res)).toBe(code);
  expect((res.body?.error as { message?: string } | undefined)?.message).toBe(STEER_REFUSAL_TEXT[code]);
  expect(await promptRow(promptId)).toMatchObject({ status, steered_into: null });
  expect(await auditOf("work_prompt.steered", promptId)).toEqual([]);
  await sleep(150);
  expect(device.pending("prompt").filter((f) => (f.payload as Json).promptId === promptId)).toEqual([]);
}

beforeAll(async () => {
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
}, 180_000);

afterAll(async () => {
  await mac?.close().catch(() => {});
  await old?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("steer a queued prompt into the running turn (D-01, D-03)", () => {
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
    expect(audit[0]!.metadata).toEqual({
      promptId: p2,
      intoPromptId: p1,
      authorId: adminId,
      effectiveMode: "default",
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
