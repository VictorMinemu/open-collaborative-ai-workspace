import { randomUUID } from "node:crypto";
import { STEER_FILES_NOTE, STEER_REFUSAL_TEXT, type SteerRefusal } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice, type Frame, sleep } from "../../testing-device";
import {
  connectWithProject,
  createTeamProject,
  errorCode,
  invite,
  linkRepo,
  pairDevice,
  startSession,
} from "../../testing-workzone";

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
/** A `standard` member of that team project: reads its sessions, may not prompt them. */
let stan: TestClient;
/** A developer outside the team project (outside the session's audience). */
let ana: TestClient;
/** The admin of another organization. */
let eve: TestClient;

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
  ({ client: ana } = await invite(stack, admin, "ana@example.test", "Ana", "developer"));
  const invitedEve = await invite(stack, admin, "eve@example.test", "Eve", "developer");
  eve = invitedEve.client;
  await moveToOrgB(invitedEve.userId);
  // Explicit access (07.9-03, D-06): Sam and Stan see the Mac's sessions as fellow members of the team project its repo
  // is linked to; Ana does not.
  const { unitId } = await createTeamProject(stack, admin, {
    name: "OCW",
    members: [{ userId: adminId }, { userId: samId }, { userId: invitedStan.userId }],
  });
  await linkRepo(stack, {
    organizationId: orgId,
    unitId,
    projectId: macProject,
    deviceId: macId,
    linkedBy: adminId,
  });
}, 180_000);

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
  it("403 without work_session.prompt; 404 outside the audience, in another organization, for an unknown prompt", async () => {
    const { s } = await running(mac, macProject, "Guarded");
    const p2 = await prompt(admin, s, "Queued");
    expect((await steer(stan, s, p2)).status).toBe(403);
    const missing = (await ana.request("POST", `/api/v1/work-sessions/${randomUUID()}/prompts/${p2}/steer`))
      .body;
    const outside = await steer(ana, s, p2);
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual(missing);
    const other = await steer(eve, s, p2);
    expect(other.status).toBe(404);
    expect((other.body?.error as { message?: string } | undefined)?.message).toBe("Work session not found");
    const unknown = await steer(admin, s, randomUUID());
    expect(unknown.status).toBe(404);
    expect((unknown.body?.error as { message?: string } | undefined)?.message).toBe("Prompt not found");
    expect(await promptRow(p2)).toMatchObject({ status: "queued", steered_into: null });
    expect(await auditOf("work_prompt.steered", p2)).toEqual([]);
  });
});
