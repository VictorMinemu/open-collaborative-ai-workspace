import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually, FakeDevice } from "./testing-device";
import { coreEffects, deviceBarrier, grantSessionActions, sessionView } from "./testing-work-session-core";
import {
  createTeamProject,
  invite,
  linkRepo,
  pairDevice,
  shareDevice,
  startSession,
  workPromptIntent,
} from "./testing-workzone";

/**
 * Phase 07.9-03 (P-07): the fixture helpers that give a test explicit access to another member's session write
 * exactly the access they claim — a team project with the given members (`createTeamProject`), one repo link
 * (`linkRepo`) and a device grant (`shareDevice`) — and that access is a fact of the D-06 audience rule
 * (`app.work_session_access`), so tests built on them stay valid when the flip (07.9-05) narrows visibility.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adminId: string;
let ana: TestClient;
let anaId: string;
let pia: TestClient;
let piaId: string;
let leeId: string;
let gus: TestClient;
let gusId: string;
let device: FakeDevice;
let deviceId: string;
/** Ana's two repos: `billing-api` (linked to a team project below) and `notes` (personal). */
let billingId: string;
let notesId: string;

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
  ({ client: ana, userId: anaId } = await invite(stack, admin, "ana@example.test", "Ana", "developer"));
  ({ client: pia, userId: piaId } = await invite(stack, admin, "pia@example.test", "Pia", "developer"));
  ({ userId: leeId } = await invite(stack, admin, "lee@example.test", "Lee", "lead"));
  ({ client: gus, userId: gusId } = await invite(stack, admin, "gus@example.test", "Gus", "developer"));
  const paired = await pairDevice(stack, ana, "Ana's MacBook");
  deviceId = paired.deviceId;
  device = await FakeDevice.connect(stack.baseUrl, paired.token);
  device.send({
    type: "projects.sync",
    projects: [
      { localId: "lp_billing", name: "billing-api", gitRemote: null, defaultBranch: "main" },
      { localId: "lp_notes", name: "notes", gitRemote: null, defaultBranch: "main" },
    ],
  });
  await device.next((f) => f.type === "projects.ack");
  const projects = (await ana.request("GET", "/api/v1/projects")).body!.projects as Array<{
    id: string;
    name: string;
  }>;
  billingId = projects.find((p) => p.name === "billing-api")!.id;
  notesId = projects.find((p) => p.name === "notes")!.id;
}, 180_000);

afterAll(async () => {
  try {
    await device?.close().catch(() => {});
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

/** The audience facts of `userId` on a session, from the D-06 rule itself (what 07.9-05's resolver reads). */
function accessOf(sessionId: string, userId: string): Promise<string[]> {
  return stack.built.core.db.withTenant({ organizationId: orgId, userId: null }, async (tx) => {
    const r = await tx.execute(sql`select app.work_session_access(${sessionId}::uuid, ${userId}::uuid) as a`);
    return [...((r.rows[0] as { a: string[] }).a ?? [])].sort();
  });
}

/** The PostgreSQL constraint a failed write names (drizzle wraps the driver error in `cause`). */
async function violatedConstraint(write: Promise<unknown>): Promise<string | undefined> {
  try {
    await write;
  } catch (err) {
    for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
      const c = (e as { constraint?: unknown }).constraint;
      if (typeof c === "string") return c;
    }
    throw err;
  }
  throw new Error("the write succeeded");
}

const projectsOf = async (as: TestClient) =>
  ((await as.request("GET", "/api/v1/projects")).body!.projects as Array<{ id: string }>).map((p) => p.id);

describe("createTeamProject", () => {
  it("creates a project unit under a new department with exactly the given members and roles", async () => {
    const team = await createTeamProject(stack, admin, {
      name: "Billing",
      members: [{ userId: anaId }, { userId: piaId, role: "member" }, { userId: leeId, role: "lead" }],
    });
    const units = (await admin.request("GET", "/api/v1/units")).body!.units as Array<{
      id: string;
      kind: string;
      parentId: string | null;
    }>;
    const unit = units.find((u) => u.id === team.unitId);
    const parent = units.find((u) => u.id === team.parentId);
    expect(unit).toMatchObject({ kind: "project", parentId: team.parentId });
    expect(parent).toMatchObject({ kind: "department", parentId: null });

    const members = (await admin.request("GET", `/api/v1/units/${team.unitId}/members`)).body!
      .members as Array<{
      userId: string;
      role: string;
    }>;
    expect(members.map((m) => [m.userId, m.role]).sort()).toEqual(
      [
        [anaId, "member"],
        [piaId, "member"],
        [leeId, "lead"],
      ].sort(),
    );
    // The department itself has no members: access comes from the project unit only.
    const deptMembers = await admin.request("GET", `/api/v1/units/${team.parentId}/members`);
    expect(deptMembers.body!.members).toEqual([]);
  });

  it("places the project under a given parent without creating a department", async () => {
    const first = await createTeamProject(stack, admin, { name: "Platform", members: [] });
    const before = ((await admin.request("GET", "/api/v1/units")).body!.units as unknown[]).length;
    const second = await createTeamProject(stack, admin, {
      name: "Platform tools",
      members: [{ userId: gusId }],
      parentId: first.parentId,
    });
    expect(second.parentId).toBe(first.parentId);
    const after = ((await admin.request("GET", "/api/v1/units")).body!.units as unknown[]).length;
    expect(after).toBe(before + 1);
  });
});

describe("linkRepo", () => {
  it("writes one link for the repo, its device and the unit; a second link of the same repo is refused", async () => {
    const team = await createTeamProject(stack, admin, {
      name: "Payments",
      members: [{ userId: anaId }, { userId: piaId }],
    });
    await linkRepo(stack, {
      organizationId: orgId,
      unitId: team.unitId,
      projectId: billingId,
      deviceId,
      linkedBy: anaId,
    });
    const rows = await su.query(
      "select organization_id, project_id, device_id, unit_id, linked_by from app.work_project_repos where project_id = $1",
      [billingId],
    );
    expect(rows.rows).toEqual([
      {
        organization_id: orgId,
        project_id: billingId,
        device_id: deviceId,
        unit_id: team.unitId,
        linked_by: anaId,
      },
    ]);

    // One team project per repo.
    const other = await createTeamProject(stack, admin, { name: "Refunds", members: [] });
    expect(
      await violatedConstraint(
        linkRepo(stack, {
          organizationId: orgId,
          unitId: other.unitId,
          projectId: billingId,
          deviceId,
          linkedBy: adminId,
        }),
      ),
    ).toBe("work_project_repos_pkey");
    expect((await su.query("select count(*)::int as n from app.work_project_repos")).rows[0].n).toBe(1);
  });

  it("refuses a link written in another organization's context (composite FK)", async () => {
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `o-${orgB}`,
    ]);
    const team = await createTeamProject(stack, admin, { name: "Ledger", members: [] });
    // The repo, its device and the unit all belong to org A: no row of org B matches the composite keys.
    expect(
      await violatedConstraint(
        linkRepo(stack, {
          organizationId: orgB,
          unitId: team.unitId,
          projectId: notesId,
          deviceId,
          linkedBy: anaId,
        }),
      ),
    ).toMatch(/^work_project_repos_(project|unit)_fk$/);
    expect(
      (
        await su.query("select count(*)::int as n from app.work_project_repos where project_id = $1", [
          notesId,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("gives a fellow project member the viewer fact on a session of the linked repo, and nobody else", async () => {
    const id = await startSession(ana, device, billingId);
    expect(await accessOf(id, piaId)).toEqual(["viewer"]);
    expect(await accessOf(id, anaId)).toEqual(["creator", "device_owner", "viewer"]);
    expect(await accessOf(id, gusId)).toEqual([]);
  });
});

describe("shareDevice", () => {
  it("lets the grantee list the owner's repos and gives them the viewer fact on a personal session", async () => {
    expect(await projectsOf(gus)).not.toContain(notesId);
    const id = await startSession(ana, device, notesId);
    expect(await accessOf(id, gusId)).toEqual([]);

    await shareDevice(ana, deviceId, gusId);

    expect(await projectsOf(gus)).toContain(notesId);
    const grants = await su.query(
      "select principal_kind, max_mode, revoked_at from app.device_grants where device_id = $1 and principal_id = $2",
      [deviceId, gusId],
    );
    expect(grants.rows).toEqual([{ principal_kind: "user", max_mode: "default", revoked_at: null }]);
    expect(await accessOf(id, gusId)).toEqual(["viewer"]);
    // Pia has neither the share nor a project with this repo.
    expect(await accessOf(id, piaId)).toEqual([]);
  });

  it("passes the given max mode", async () => {
    expect(await projectsOf(pia)).not.toContain(notesId);
    await shareDevice(ana, deviceId, piaId, "plan");
    expect(await projectsOf(pia)).toContain(notesId);
    const grants = await su.query(
      "select max_mode from app.device_grants where device_id = $1 and principal_id = $2",
      [deviceId, piaId],
    );
    expect(grants.rows).toEqual([{ max_mode: "plan" }]);
  });
});

it("N minus one reads survive while unsafe old effects are refused", async () => {
  const launch = {
    operationId: randomUUID(),
    projectId: notesId,
    permissionMode: "plan",
    visibility: { kind: "owner" },
  };
  const started = await ana.request("POST", "/api/v1/work-sessions", launch);
  expect(started.status).toBe(200);
  const id = started.body!.id as string;
  const path = `/api/v1/work-sessions/${id}`;
  const start = await device.command("session.start", id);
  expect(start.payload).toMatchObject({ projectLocalId: "lp_notes", permissionMode: "plan" });
  expect(start.payload.checkout).toBeUndefined();
  device.ack(start.id);
  device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  device.event(id, { type: "session.state", status: "idle" });
  await eventually(async () => (await sessionView(ana, id)).session.status === "idle");

  // Bypass only the fixture's automatic operation ID. An older client can still read this
  // session, but its unversioned action must leave the session and the host unchanged.
  const before = await sessionView(ana, id);
  const effects = await coreEffects(stack, orgId, id);
  const message = { body: "Review the plan" };
  expect(await ana.rawRequest("POST", `${path}/prompts`, message)).toMatchObject({
    status: 409,
    body: { error: { code: "refresh_required" } },
  });
  await deviceBarrier(device);
  const pending = await sessionView(ana, id);
  expect(pending.prompts).toEqual([]);
  expect(pending.session.queueRevision).toBe(before.session.queueRevision);
  expect(await coreEffects(stack, orgId, id)).toEqual(effects);
  expect(device.pending("prompt").filter((c) => c.sessionId === id)).toHaveLength(0);

  const intent = await workPromptIntent(ana, id, message);
  const sent = await intent.send();
  expect(sent.status).toBe(200);
  const promptId = sent.body!.id as string;
  const command = await device.command("prompt", id);
  expect(command.payload.promptId).toBe(promptId);
  expect(await intent.send()).toMatchObject({ status: 200, body: { id: promptId } });
  device.ack(command.id);
  device.emitTurn(id, { promptId, text: "Reviewed" });
  await eventually(async () => (await sessionView(ana, id)).prompts[0]?.status === "completed");
  await deviceBarrier(device);
  expect(device.pending("prompt").filter((c) => c.sessionId === id)).toHaveLength(0);
  const { commands } = await coreEffects(stack, orgId, id);
  expect(commands.map((c) => [c.id, c.status, c.prompt])).toEqual([
    [start.id, "acked", null],
    [command.id, "acked", promptId],
  ]);

  // Older readers use the original session and prompt fields without a queue revision.
  const read = await ana.rawRequest("GET", path);
  expect(read.status).toBe(200);
  expect(read.body).toMatchObject({
    session: {
      id,
      createdBy: anaId,
      permissionMode: "plan",
      fullAccess: false,
      visibility: { kind: "owner" },
    },
    prompts: [{ id: promptId, authorUserId: anaId, status: "completed" }],
  });
});

it("uses one operation per authenticated intent and captures current revisions only once", async () => {
  const id = await startSession(ana, device, notesId);
  const path = `/api/v1/work-sessions/${id}/prompts`;
  const intent = await workPromptIntent(ana, id, { body: "Start work" });
  expect(intent.body).toEqual({ body: "Start work", operationId: intent.mutation.operationId });
  const started = await intent.send();
  expect(started.status).toBe(200);
  expect((await intent.send()).body?.id).toBe(started.body?.id);

  await grantSessionActions(admin, anaId, ["work_session.queue"]);
  const spy = vi.spyOn(ana, "rawRequest");
  try {
    const submission = Object.freeze({ body: "New task" });
    const result = await ana.request("POST", path, submission);
    expect(result.status).toBe(200);
    expect((await ana.request("POST", path, submission)).body?.id).toBe(result.body?.id);
    const rowPath = `${path}/${result.body?.id}`;
    const detail = await ana.request("GET", `/api/v1/work-sessions/${id}`);
    const revision = (detail.body!.session as { queueRevision: number }).queueRevision;
    const edit = Object.freeze({ body: "Edited" });
    const opts = { headers: { "x-test-intent": "retained" } };
    expect((await ana.request("PATCH", rowPath, edit, opts)).status).toBe(200);
    expect((await ana.request("PATCH", rowPath, edit, opts)).status).toBe(200);
    const writes = spy.mock.calls.filter(([m]) => m === "PATCH");
    expect(writes).toHaveLength(2);
    expect(writes[0]).toEqual([
      "PATCH",
      rowPath,
      {
        ...edit,
        operationId: expect.any(String),
        expectedVersion: result.body?.version,
        expectedQueueRevision: revision,
      },
      opts,
    ]);
    expect(writes[1]).toEqual(writes[0]);
    const stale = { ...edit, operationId: randomUUID(), expectedVersion: 1, expectedQueueRevision: revision };
    expect((await ana.request("PATCH", rowPath, stale)).status).toBe(409);
    expect(spy.mock.calls.at(-1)?.[2]).toEqual(stale);
    for (const invalid of [{ body: "" }, { body: "bad", unexpected: true }]) {
      expect((await ana.request("PATCH", rowPath, invalid)).status).toBe(400);
      expect(spy.mock.calls.at(-1)?.[2]).toEqual(invalid);
    }
    const partial = { body: "bad", expectedVersion: 1 };
    expect((await ana.request("PATCH", rowPath, partial)).body?.error).toMatchObject({
      code: "refresh_required",
    });
    expect(spy.mock.calls.at(-1)?.[2]).toEqual(partial);
    await ana.request("POST", path, submission, { noCookies: true });
    expect(spy.mock.calls.at(-1)?.[2]).toEqual(submission);
    const denial = await admin.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: anaId,
      permission: "work_session.cancel",
      effect: "deny",
    });
    expect(denial.status).toBe(200);
    expect((await ana.request("DELETE", rowPath)).status).toBe(403);
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${denial.body!.id}`)).status).toBe(200);
    expect((await ana.request("DELETE", rowPath)).status).toBe(200);
    expect(spy.mock.calls.at(-1)?.[2]).toMatchObject({
      operationId: expect.any(String),
      expectedVersion: 2,
      expectedQueueRevision: revision + 1,
    });
  } finally {
    spy.mockRestore();
  }
});
