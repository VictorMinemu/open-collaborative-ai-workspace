import { randomUUID } from "node:crypto";
import { WorkProjectIndex } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { grantWorkHost, invite, pairDevice, startSession } from "../../testing-workzone";

/**
 * ADR-0132: deleting a team project and removing a personal folder. Organization A: Víctor (admin) owns the "Studio"
 * computer; Dee (developer) owns "Dee laptop"; Lea (lead) leads team Web; Mia (standard) is in Web. Olga is moved to
 * another organization.
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let dee: TestClient;
let lea: TestClient;
let mia: TestClient;
let olga: TestClient;
let miaId = "";
let web = "";
let studio = { deviceId: "", device: null as unknown as FakeDevice, token: "" };
let laptop = { deviceId: "", device: null as unknown as FakeDevice, token: "" };

type Res = { status: number; body: Record<string, unknown> | null };
async function ok(res: Promise<Res>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return r.body as Record<string, any>;
}
async function fails(res: Promise<Res>, status: number) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return (r.body as { error: { code: string } }).error.code;
}

type Ack = { projects: Array<{ localId: string; projectId: string }>; forget?: string[] };
/** What the computer announces, and what the server answers. */
async function sync(device: FakeDevice, localIds: string[]): Promise<Ack> {
  device.send({
    type: "projects.sync",
    projects: localIds.map((r) => ({
      localId: r,
      name: r,
      gitRemote: null,
      defaultBranch: null,
      git: false,
    })),
  });
  // The answer to a sync names projects; a push after a deletion names none.
  return (await device.next(
    (f) => f.type === "projects.ack" && (f.projects as unknown[]).length > 0,
  )) as unknown as Ack;
}
const idOf = (ack: Ack, localId: string) => ack.projects.find((p) => p.localId === localId)!.projectId;
const row = async (id: string) =>
  (await su.query("select removed_at, forgotten_at from app.projects where id = $1", [id])).rows[0] as {
    removed_at: Date | null;
    forgotten_at: Date | null;
  };
const audits = async (action: string, resourceId: string) =>
  (
    await su.query("select metadata from app.audit_events where action = $1 and resource_id = $2", [
      action,
      resourceId,
    ])
  ).rows.map((r) => r.metadata as Record<string, unknown>);
const index = async (as: TestClient) =>
  WorkProjectIndex.parse(await ok(as.request("GET", "/api/v1/work-projects")));
const statusOf = async (sessionId: string) =>
  (await su.query("select status from app.work_sessions where id = $1", [sessionId])).rows[0]?.status;
const teamProject = async (name: string, folders: string[]) => {
  const id = (await ok(victor.request("POST", "/api/v1/work-projects", { name, parentId: web })))
    .id as string;
  for (const projectId of folders)
    await ok(victor.request("POST", `/api/v1/work-projects/${id}/repos`, { projectId }));
  return id;
};

async function computer(owner: TestClient, name: string) {
  const { deviceId, token } = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, token);
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id = $1", [deviceId])).rows[0]?.status ===
      "online",
  );
  return { deviceId, device, token };
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  ({ client: dee } = await invite(stack, victor, "dee@example.test", "Dee", "developer"));
  const l = await invite(stack, victor, "lea@example.test", "Lea", "lead");
  lea = l.client;
  ({ client: mia, userId: miaId } = await invite(stack, victor, "mia@example.test", "Mia", "standard"));
  const o = await invite(stack, victor, "olga@example.test", "Olga", "developer");
  olga = o.client;
  const department = await ok(
    victor.request("POST", "/api/v1/units", { kind: "department", name: "Growth", parentId: null }),
  );
  web = (
    await ok(victor.request("POST", "/api/v1/units", { kind: "team", name: "Web", parentId: department.id }))
  ).id;
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: l.userId, role: "lead" }));
  studio = await computer(victor, "Studio");
  laptop = await computer(dee, "Dee laptop");
  await ok(dee.request("PATCH", `/api/v1/devices/${laptop.deviceId}`, { shared: true }));
  await moveToNewOrganization(su, o.userId, "developer");
}, 180_000);

afterAll(async () => {
  for (const c of [studio, laptop]) await c.device?.close();
  await su?.end();
  await stack?.stop();
});

describe("deleting a team project", () => {
  it("an archived one goes too: its folder leaves Tandem, is free on the computer and can come back", async () => {
    const folder = idOf(await sync(studio.device, ["campaign", "other"]), "campaign");
    const project = await teamProject("Campaign", [folder]);
    await grantWorkHost(stack, victor, {
      deviceId: studio.deviceId,
      projectId: folder,
      runtime: "claude-code",
      maxMode: "default",
    });
    const session = await startSession(victor, studio.device, folder, { title: "Plan it" });
    await ok(victor.request("POST", `/api/v1/work-projects/${project}/archive`));

    // Archived, it is still listed for whoever may restore or delete it, and for nobody else.
    for (const as of [victor, lea])
      expect((await index(as)).archivedProjects).toEqual([
        expect.objectContaining({ id: project, name: "Campaign", trail: ["Growth", "Web"] }),
      ]);
    expect((await index(mia).catch(() => ({ archivedProjects: [] }))).archivedProjects).toEqual([]);
    expect((await ok(victor.request("GET", `/api/v1/work-projects/${project}`))).viewerCan.delete).toBe(true);

    await ok(victor.request("DELETE", `/api/v1/work-projects/${project}`));
    const told = (await studio.device.next(
      (f) => f.type === "projects.ack" && Array.isArray(f.forget),
    )) as unknown as Ack;
    expect(told).toMatchObject({ projects: [], forget: ["campaign"] });
    expect(await fails(victor.request("GET", `/api/v1/work-projects/${project}`), 404)).toBeTruthy();
    expect((await index(victor)).archivedProjects).toEqual([]);
    expect((await index(victor)).personalRepos.map((r) => r.name)).not.toContain("campaign");
    // Its history stays, archived.
    expect(await statusOf(session)).toBe("archived");
    expect((await ok(victor.request("GET", `/api/v1/work-sessions/${session}`))).session.id).toBe(session);
    expect(await audits("project.removed", folder)).toEqual([{ sessions: 1 }]);
    expect(await audits("work_project.repo_unlinked", project)).toHaveLength(1);
    expect(await audits("unit.deleted", project)).toHaveLength(1);

    // A computer that missed it and still announces the folder never brings it back, and is told again.
    const again = await sync(studio.device, ["campaign", "other"]);
    expect(again.projects.map((p) => p.localId)).toEqual(["other"]);
    expect(again.forget).toEqual(["campaign"]);
    expect((await row(folder)).removed_at).not.toBeNull();
    // Added again, the computer gives it a new id: a new project.
    const back = await sync(studio.device, ["campaign-2", "other"]);
    expect(back.forget).toBeUndefined();
    expect(idOf(back, "campaign-2")).not.toBe(folder);
  });

  it("a folder on someone else's computer is only unlinked", async () => {
    const theirs = idOf(await sync(laptop.device, ["shop"]), "shop");
    const project = await teamProject("Shop", [theirs]);
    await ok(victor.request("DELETE", `/api/v1/work-projects/${project}`));
    expect(await row(theirs)).toEqual({ removed_at: null, forgotten_at: null });
    expect((await index(dee)).personalRepos.map((r) => r.name)).toContain("shop");
  });

  it("not while a session works in it: nothing changes", async () => {
    const folder = idOf(await sync(studio.device, ["busy", "other"]), "busy");
    const project = await teamProject("Busy", [folder]);
    await grantWorkHost(stack, victor, {
      deviceId: studio.deviceId,
      projectId: folder,
      runtime: "claude-code",
      maxMode: "default",
    });
    const session = await startSession(victor, studio.device, folder, { title: "Working" });
    await su.query("update app.work_sessions set status = 'running' where id = $1", [session]);
    expect(await fails(victor.request("DELETE", `/api/v1/work-projects/${project}`), 409)).toBe(
      "folder_busy",
    );
    expect(await row(folder)).toEqual({ removed_at: null, forgotten_at: null });
    expect((await ok(victor.request("GET", `/api/v1/work-projects/${project}`))).repos).toHaveLength(1);
    await su.query("update app.work_sessions set status = 'idle' where id = $1", [session]);
    await ok(victor.request("DELETE", `/api/v1/work-projects/${project}`));
  });

  it("nor while someone's session the caller can't see is open in it", async () => {
    const folder = idOf(await sync(studio.device, ["hidden", "other"]), "hidden");
    const project = await teamProject("Hidden", [folder]);
    await grantWorkHost(stack, victor, {
      deviceId: studio.deviceId,
      projectId: folder,
      runtime: "claude-code",
      maxMode: "default",
    });
    const session = await startSession(victor, studio.device, folder, { title: "Theirs" });
    // Bound to a private MCP audience without Víctor: not even the computer's owner reads it.
    await su.query(
      "update app.work_sessions set created_by = $2, mcp_bound = true, status = 'running' where id = $1",
      [session, miaId],
    );
    await fails(victor.request("GET", `/api/v1/work-sessions/${session}`), 404);
    expect(await fails(victor.request("DELETE", `/api/v1/work-projects/${project}`), 409)).toBe(
      "folder_busy",
    );
    expect(await row(folder)).toEqual({ removed_at: null, forgotten_at: null });
    expect(await statusOf(session)).toBe("running");
  });

  it("only whoever may archive it: not a member, not another organization", async () => {
    const project = await teamProject("Kept", []);
    await ok(victor.request("POST", `/api/v1/units/${project}/members`, { userId: miaId }));
    const path = `/api/v1/work-projects/${project}`;
    expect((await ok(mia.request("GET", path))).viewerCan.delete).toBe(false);
    expect(await fails(mia.request("DELETE", path), 403)).toBe("forbidden");
    expect(await fails(olga.request("DELETE", path), 404)).toBe(
      await fails(olga.request("DELETE", `/api/v1/work-projects/${randomUUID()}`), 404),
    );
    await ok(lea.request("DELETE", path));
    await fails(victor.request("GET", path), 404);
  });
});

describe("removing a personal folder", () => {
  it("its computer's owner only, also while the computer is off", async () => {
    const folder = idOf(await sync(laptop.device, ["shop", "notes"]), "notes");
    const path = `/api/v1/projects/${folder}`;
    // The laptop is shared with everyone, and Víctor is an admin: still not theirs to remove.
    for (const as of [victor, mia, olga])
      expect(await fails(as.request("DELETE", path), 404)).toBe("project_not_found");

    await laptop.device.close();
    await ok(dee.request("DELETE", path));
    expect((await index(dee)).personalRepos.map((r) => r.name)).toEqual(["shop"]);
    expect(await fails(dee.request("DELETE", path), 404)).toBe("project_not_found");

    laptop.device = await FakeDevice.connect(stack.baseUrl, laptop.token);
    const ack = await sync(laptop.device, ["shop", "notes"]);
    expect(ack.forget).toEqual(["notes"]);
    expect(ack.projects.map((p) => p.localId)).toEqual(["shop"]);
  });

  it("a folder of a team project is deleted from the project", async () => {
    const folder = idOf(await sync(studio.device, ["linked"]), "linked");
    await teamProject("Linked", [folder]);
    expect(await fails(victor.request("DELETE", `/api/v1/projects/${folder}`), 409)).toBe("project_linked");
  });
});
