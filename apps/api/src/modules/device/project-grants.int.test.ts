import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import {
  createTeamProject,
  errorCode,
  grantWorkHost,
  invite,
  pairDevice,
  settled,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0127: one folder shared from its owner's own computer. Dee owns "Dee laptop" (never shared) with a private folder
 * ("secret"), a plain one ("notes") and one nobody gets ("other"). Mo is granted folders by name, Tess through her team's
 * department, Ann (admin) and Nil nothing; Olga belongs to another organization.
 */

let stack: TestStack;
let su: pg.Client;
let ann: TestClient;
let annId = "";
let dee: TestClient;
let deeId = "";
let mo: TestClient;
let moId = "";
let tess: TestClient;
let nil: TestClient;
let olga: TestClient;
let olgaId = "";
let deviceId = "";
let device: FakeDevice;
let deptId = "";
let orgId = "";
const folder = { secret: "", notes: "", other: "", kit: "", trip: "" };

type Res = { status: number; body: Record<string, unknown> | null };
async function ok(res: Promise<Res>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return r.body as Record<string, any>;
}

const grants = (projectId: string) => `/api/v1/projects/${projectId}/grants`;
const share = (
  as: TestClient,
  projectId: string,
  kind: "user" | "unit",
  id: string,
  maxMode = "acceptEdits",
) => as.request("PUT", `${grants(projectId)}/${kind}/${id}`, { maxMode });
const unshare = (as: TestClient, projectId: string, kind: "user" | "unit", id: string) =>
  as.request("DELETE", `${grants(projectId)}/${kind}/${id}`);
type Listed = { id: string; personal?: boolean; sharedWith?: number; sharedBy?: { userId: string } };
const listed = async (as: TestClient) =>
  (await ok(as.request("GET", "/api/v1/projects"))).projects as Listed[];
const has = async (as: TestClient, id: string) => (await listed(as)).some((p) => p.id === id);
const start = (as: TestClient, projectId: string, permissionMode = "default") =>
  as.request("POST", "/api/v1/work-sessions", {
    projectId,
    operationId: randomUUID(),
    runtime: "claude-code",
    permissionMode,
    title: "Shared work",
    visibility: { kind: "project" },
  });
const status = async (id: string) =>
  (await su.query("select status from app.work_sessions where id = $1", [id])).rows[0]?.status as string;

/** What Dee's computer says it holds: a folder missing from the list was taken off it. */
const announce = async (names: string[]) => {
  device.send({
    type: "projects.sync",
    projects: names.map((name) => ({ localId: name, name, gitRemote: null, defaultBranch: "main" })),
  });
  await device.next((f) => f.type === "projects.ack");
};
const consents = async (projectId: string) =>
  (
    await su.query("select 1 from app.work_host_grants where project_id = $1 and revoked_at is null", [
      projectId,
    ])
  ).rowCount;
const allow = (projectId: string) =>
  grantWorkHost(stack, dee, { deviceId, projectId, runtime: "claude-code", maxMode: "default" });

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ann = new TestClient(stack.baseUrl);
  await ok(
    ann.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ann",
      email: "ann@example.test",
      password: "correct-horse-battery",
      orgName: "Sharing",
    }),
  );
  const me = await ok(ann.request("GET", "/api/v1/me"));
  annId = me.user.id;
  orgId = me.organization.id;
  ({ client: dee, userId: deeId } = await invite(stack, ann, "dee@example.test", "Dee", "lead"));
  ({ client: mo, userId: moId } = await invite(stack, ann, "mo@example.test", "Mo", "developer"));
  const t = await invite(stack, ann, "tess@example.test", "Tess", "developer");
  tess = t.client;
  nil = (await invite(stack, ann, "nil@example.test", "Nil", "developer")).client;
  ({ client: olga, userId: olgaId } = await invite(stack, ann, "olga@example.test", "Olga", "developer"));
  await moveToNewOrganization(su, olgaId, "developer");

  const dept = await ok(
    ann.request("POST", "/api/v1/units", { kind: "department", name: "Design", parentId: null }),
  );
  deptId = dept.id;
  const team = await ok(
    ann.request("POST", "/api/v1/units", { kind: "team", name: "Brand", parentId: deptId }),
  );
  await ok(ann.request("POST", `/api/v1/units/${team.id}/members`, { userId: t.userId, role: "member" }));

  const paired = await pairDevice(stack, dee, "Dee laptop");
  deviceId = paired.deviceId;
  device = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, { host: "desktop" });
  await announce(Object.keys(folder));
  for (const row of (await su.query("select id, local_id from app.projects where device_id = $1", [deviceId]))
    .rows)
    folder[row.local_id as keyof typeof folder] = row.id;
  // As ADR-0106 leaves a personal project (its creation flow has its own suite).
  await su.query("update app.projects set personal = true, created_by = $2 where id = $1", [
    folder.secret,
    deeId,
  ]);
}, 180_000);

afterAll(async () => {
  device?.close();
  await su?.end();
  await stack?.stop();
});

describe("ADR-0127 sharing one folder", () => {
  it("only the device's owner manages it; everyone else, admins included, is told nothing", async () => {
    for (const other of [mo, ann, nil, olga]) {
      expect((await other.request("GET", grants(folder.secret))).status).toBe(404);
      expect((await share(other, folder.secret, "user", moId)).status).toBe(404);
      expect((await unshare(other, folder.secret, "user", moId)).status).toBe(404);
    }
    expect((await ok(dee.request("GET", grants(folder.secret)))).grants).toEqual([]);
  });

  it("refuses the owner, strangers of the organization and Full access without the device's opt-in", async () => {
    expect(errorCode(await share(dee, folder.secret, "user", deeId))).toBe("owner_principal");
    expect(errorCode(await share(dee, folder.secret, "user", olgaId))).toBe("unknown_principal");
    expect(errorCode(await share(dee, folder.secret, "unit", randomUUID()))).toBe("unknown_principal");
    expect(errorCode(await share(dee, folder.secret, "user", moId, "fullAccess"))).toBe("device_opt_in");
  });

  it("opens that folder alone: the person lists it, the computer and its other folders stay closed", async () => {
    expect(await has(mo, folder.secret)).toBe(false);
    const grant = await ok(share(dee, folder.secret, "user", moId, "default"));
    expect(grant).toMatchObject({ principalKind: "user", principalId: moId, principalName: "Mo" });
    const mine = await listed(mo);
    expect(mine.map((p) => p.id)).toEqual([folder.secret]);
    expect(mine[0]).toMatchObject({ personal: true, sharedBy: { userId: deeId, name: "Dee" } });
    expect(mine[0]).not.toHaveProperty("sharedWith");
    expect((await listed(dee)).find((p) => p.id === folder.secret)).toMatchObject({ sharedWith: 1 });
    // The index (sidebar, Projects page) says the same.
    const index = await ok(mo.request("GET", "/api/v1/work-projects"));
    expect(index.personalRepos).toEqual([
      expect.objectContaining({ projectId: folder.secret, sharedBy: { userId: deeId, name: "Dee" } }),
    ]);
    // The computer appears only as the place of that folder, with no right on it.
    const devices = (await ok(mo.request("GET", "/api/v1/devices"))).devices;
    expect(devices).toEqual([
      expect.objectContaining({ id: deviceId, projectsOnly: true, viewerCan: [], viewerMaxMode: null }),
    ]);
    expect(devices[0]).not.toHaveProperty("grants");
    expect(devices[0].projectCount).toBe(0);
    expect((await start(mo, folder.other)).status).toBe(403);
    for (const other of [nil, ann, olga, tess]) expect(await has(other, folder.secret)).toBe(false);
  });

  it("the controls and the start respect the folder's mode cap", async () => {
    const controls = `/api/v1/work-zone/controls?deviceId=${deviceId}&runtime=claude-code`;
    expect((await mo.request("GET", controls)).status).toBeGreaterThanOrEqual(403);
    const modes = (await ok(mo.request("GET", `${controls}&projectId=${folder.secret}`)))
      .permissionModes as Array<{ value: string; available: boolean }>;
    expect(modes.find((m) => m.value === "default")?.available).toBe(true);
    expect(modes.find((m) => m.value === "acceptEdits")?.available).toBe(false);
    expect((await mo.request("GET", `${controls}&projectId=${folder.other}`)).status).toBeGreaterThanOrEqual(
      403,
    );
    expect((await start(mo, folder.secret, "acceptEdits")).status).toBe(403);
  });

  it("a start still waits for the owner's yes, and goes ahead once they allow it without asking", async () => {
    const waiting = await start(mo, folder.secret);
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(202);
    await grantWorkHost(stack, dee, {
      deviceId,
      projectId: folder.secret,
      runtime: "claude-code",
      maxMode: "default",
    });
    const id = await startSession(mo, device, folder.secret, { runtime: "claude-code" });
    expect(await status(id)).toBe("idle");
    // The owner and the person read it; nobody else does.
    for (const reader of [mo, dee])
      expect((await reader.request("GET", `/api/v1/work-sessions/${id}`)).status).toBe(200);
    for (const other of [nil, tess, olga])
      expect([403, 404]).toContain((await other.request("GET", `/api/v1/work-sessions/${id}`)).status);
    // Removing them stops it, and they lose the folder at once.
    await ok(unshare(dee, folder.secret, "user", moId));
    await settled(stack, orgId);
    await eventually(async () => !["idle", "running", "provisioning"].includes(await status(id)));
    expect(await has(mo, folder.secret)).toBe(false);
    expect((await start(mo, folder.secret)).status).toBeGreaterThanOrEqual(403);
    expect((await unshare(dee, folder.secret, "user", moId)).status).toBe(404);
  });

  it("a session of the owner is read by the people the folder is shared with, and only while it is", async () => {
    const id = await startSession(dee, device, folder.secret, { runtime: "claude-code" });
    const read = async (as: TestClient) => (await as.request("GET", `/api/v1/work-sessions/${id}`)).status;
    expect([403, 404]).toContain(await read(tess));
    await ok(share(dee, folder.secret, "unit", deptId));
    expect(await has(tess, folder.secret)).toBe(true);
    expect(await read(tess)).toBe(200);
    expect([403, 404]).toContain(await read(mo));
    // The panel names the folder, and says that admins are not among those who always see it (ADR-0106).
    const panel = await ok(dee.request("GET", `/api/v1/work-sessions/${id}/visibility`));
    expect(panel.project).toMatchObject({ kind: "personal", name: "secret" });
    expect(panel.alwaysVisible.private).toBe(true);
    expect([403, 404]).toContain(await read(ann));
    await ok(unshare(dee, folder.secret, "unit", deptId));
    expect([403, 404]).toContain(await read(tess));
    expect(await status(id)).toBe("idle");
  });

  it("the owner's yes ends with the last person, and stays while someone else can use the folder", async () => {
    const remove = async (projectId: string, kind: "user" | "unit", id: string) => {
      await ok(unshare(dee, projectId, kind, id));
      return consents(projectId);
    };
    for (const id of [folder.secret, folder.other]) {
      await ok(share(dee, id, "user", moId));
      await ok(share(dee, id, "unit", deptId));
      if ((await consents(id)) === 0) await allow(id);
      expect(await remove(id, "user", moId)).toBe(1);
      expect(await remove(id, "unit", deptId)).toBe(0);
    }
    // On a shared computer everyone still uses an ordinary folder, so that yes is the owner's to take back.
    await ok(dee.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: true }));
    await ok(share(dee, folder.other, "user", moId));
    await allow(folder.other);
    expect(await remove(folder.other, "user", moId)).toBe(1);
    await ok(dee.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: false }));
    // Once the computer is theirs alone again, the next person let in starts without that old yes.
    await ok(share(dee, folder.other, "user", moId));
    expect(await consents(folder.other)).toBe(0);
    await allow(folder.other);
    await ok(share(dee, folder.other, "unit", deptId));
    expect(await consents(folder.other)).toBe(1);
    await ok(unshare(dee, folder.other, "user", moId));
    await ok(unshare(dee, folder.other, "unit", deptId));
  });

  it("a private folder stays private on a computer shared with everyone", async () => {
    await ok(dee.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: true }));
    expect(await has(nil, folder.notes)).toBe(true);
    expect(await has(nil, folder.secret)).toBe(false);
    expect((await start(nil, folder.secret)).status).toBeGreaterThanOrEqual(403);
    await ok(dee.request("PATCH", `/api/v1/devices/${deviceId}`, { shared: false }));
  });

  it("the person it is shared with can neither edit, reshare nor bring it to a team", async () => {
    await ok(share(dee, folder.secret, "user", annId));
    expect((await share(ann, folder.secret, "user", moId)).status).toBe(404);
    const { unitId } = await createTeamProject(stack, ann, { name: "Ann's", members: [], parentId: deptId });
    expect(
      (await ann.request("POST", `/api/v1/work-projects/${unitId}/repos`, { projectId: folder.secret }))
        .status,
    ).toBe(404);
    const app = new pg.Client({ connectionString: stack.db.appUrl });
    await app.connect();
    try {
      await app.query("begin");
      await app.query(
        "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
        [orgId, annId],
      );
      expect((await app.query("select id from app.projects where id = $1", [folder.secret])).rowCount).toBe(
        1,
      );
      await expect(
        app.query("update app.projects set personal = false where id = $1", [folder.secret]),
      ).rejects.toThrow(/row-level security/);
      await app.query("rollback");
      // Another organization sees no grant at all.
      await app.query("begin");
      await app.query("select set_config('app.organization_id', $1, true)", [randomUUID()]);
      expect((await app.query("select 1 from app.project_grants")).rowCount).toBe(0);
      await app.query("rollback");
    } finally {
      await app.end();
    }
    await ok(unshare(dee, folder.secret, "user", annId));
  });

  it("joining a team project ends the folder's sharing and its standing consent", async () => {
    await ok(share(dee, folder.notes, "user", moId));
    await allow(folder.notes);
    const { unitId } = await createTeamProject(stack, ann, {
      name: "Campaign",
      members: [{ userId: deeId, role: "lead" }],
      parentId: deptId,
    });
    await ok(dee.request("POST", `/api/v1/work-projects/${unitId}/repos`, { projectId: folder.notes }));
    expect(await has(mo, folder.notes)).toBe(false);
    expect(
      (await su.query("select 1 from app.project_grants where project_id = $1", [folder.notes])).rowCount,
    ).toBe(0);
    expect(await consents(folder.notes)).toBe(0);
    expect(errorCode(await share(dee, folder.notes, "user", moId))).toBe("project_linked");
  });

  it("ends the owner's consent also when someone else links the folder, and stops who lost it", async () => {
    await ok(share(dee, folder.kit, "user", moId));
    await allow(folder.kit);
    const id = await startSession(mo, device, folder.kit, { runtime: "claude-code" });
    // Ann may use the computer, so she may bring a folder of it to a project she manages.
    await ok(dee.request("PUT", `/api/v1/devices/${deviceId}/grants/user/${annId}`, { maxMode: "default" }));
    const { unitId } = await createTeamProject(stack, ann, { name: "Launch", members: [], parentId: deptId });
    await ok(ann.request("POST", `/api/v1/work-projects/${unitId}/repos`, { projectId: folder.kit }));
    expect(await consents(folder.kit)).toBe(0);
    expect(await has(mo, folder.kit)).toBe(false);
    await settled(stack, orgId);
    await eventually(async () => !["idle", "running", "provisioning"].includes(await status(id)));
    await ok(dee.request("DELETE", `/api/v1/devices/${deviceId}/grants/user/${annId}`));
  });

  it("a folder taken off the computer is no longer shared, also when it comes back", async () => {
    await ok(share(dee, folder.trip, "user", moId));
    await allow(folder.trip);
    const id = await startSession(mo, device, folder.trip, { runtime: "claude-code" });
    await announce(Object.keys(folder).filter((name) => name !== "trip"));
    expect(await has(mo, folder.trip)).toBe(false);
    expect(await consents(folder.trip)).toBe(0);
    await settled(stack, orgId);
    await eventually(async () => !["idle", "running", "provisioning"].includes(await status(id)));
    await announce(Object.keys(folder));
    expect(await has(dee, folder.trip)).toBe(true);
    expect(await has(mo, folder.trip)).toBe(false);
    expect((await ok(dee.request("GET", grants(folder.trip)))).grants).toEqual([]);
  });

  it("every change is audited with ids only", async () => {
    const { rows } = await su.query(
      "select action, user_id, metadata from app.audit_events where action like 'project.grant_%' order by occurred_at",
    );
    expect(new Set(rows.map((r) => r.action))).toEqual(
      new Set(["project.grant_added", "project.grant_removed"]),
    );
    expect(rows.every((r) => r.user_id === deeId)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });
});
