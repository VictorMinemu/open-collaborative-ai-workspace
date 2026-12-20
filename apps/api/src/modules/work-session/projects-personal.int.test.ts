import { WorkProjectCreation, WorkProjectCreationTargets } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { invite, pairDevice, startSession } from "../../testing-workzone";

/**
 * ADR-0106: a personal project is created on one of the requester's OWN devices with `parentId: null`. It is a folder
 * (no org unit, no team link) private to its creator, even on a device shared with everyone. Organization A: Víctor
 * (admin), Dee and Mo (developers, no team). Dee owns "Dee laptop" (desktop), "Dee server" (service, shared with
 * everyone), "Dee old box" (paired, never online) and "Dee bare box" (online, no projects folder). Mo owns a desktop
 * shared with everyone. Olga is moved to another organization.
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let dee: TestClient;
let mo: TestClient;
let olga: TestClient;
let deeId = "";
let moId = "";
let laptop = { deviceId: "", device: null as unknown as FakeDevice };
let deeServer = { deviceId: "", device: null as unknown as FakeDevice };
let oldBox = "";
let bareBox = "";
let moDesktop = "";
let victorServer = "";
const devicesToClose: FakeDevice[] = [];

const CAPABLE = { projectCreate: { version: 1 as const, root: true, clone: false } };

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
  return (r.body as { error: { code: string } }).error;
}

async function connected(owner: TestClient, name: string, opts: Parameters<typeof FakeDevice.connect>[3]) {
  const { deviceId, token } = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, token, undefined, opts);
  devicesToClose.push(device);
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id = $1", [deviceId])).rows[0]?.status ===
      "online",
  );
  return { deviceId, device };
}

const create = (as: TestClient, body: Record<string, unknown>) =>
  as.request("POST", "/api/v1/work-projects/creations", body);

const personal = (name: string, deviceId: string) => ({
  name,
  parentId: null,
  deviceId,
  source: { kind: "empty" },
});

/** The device creates the folder and acks; resolves with the done creation as the requester reads it. */
async function succeed(
  as: TestClient,
  device: FakeDevice,
  creationId: string,
  localId: string,
  folder: string,
) {
  device.answerProjectCreate(creationId, { localId, name: localId }, folder);
  device.ack(creationId);
  return eventually(async () => {
    const r = await as.request("GET", `/api/v1/work-projects/creations/${creationId}`);
    return r.body?.state === "done" ? (r.body as Record<string, unknown>) : undefined;
  });
}

const personalRepos = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/work-projects"))).personalRepos as Array<{ projectId: string }>).map(
    (r) => r.projectId,
  );
const deviceProjects = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/projects"))).projects as Array<{ id: string }>).map((p) => p.id);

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
  ({ client: dee, userId: deeId } = await invite(stack, victor, "dee@example.test", "Dee", "developer"));
  ({ client: mo, userId: moId } = await invite(stack, victor, "mo@example.test", "Mo", "developer"));
  const o = await invite(stack, victor, "olga@example.test", "Olga", "developer");
  olga = o.client;

  laptop = await connected(dee, "Dee laptop", { host: "desktop", ...CAPABLE });
  deeServer = await connected(dee, "Dee server", { host: "service", ...CAPABLE });
  await ok(dee.request("PATCH", `/api/v1/devices/${deeServer.deviceId}`, { shared: true }));
  oldBox = (await pairDevice(stack, dee, "Dee old box")).deviceId;
  await su.query(
    "update app.devices set host_kind = 'desktop', project_create_version = 1, project_root_configured = true where id = $1",
    [oldBox],
  );
  bareBox = (
    await connected(dee, "Dee bare box", {
      host: "desktop",
      projectCreate: { version: 1, root: false, clone: false },
    })
  ).deviceId;
  moDesktop = (await connected(mo, "Mo laptop", { host: "desktop", ...CAPABLE })).deviceId;
  await ok(mo.request("PATCH", `/api/v1/devices/${moDesktop}`, { shared: true }));
  victorServer = (await connected(victor, "Company server", { host: "service", ...CAPABLE })).deviceId;
  await ok(victor.request("PATCH", `/api/v1/devices/${victorServer}`, { shared: true }));
  await moveToNewOrganization(su, o.userId, "developer");
}, 120_000);

afterAll(async () => {
  for (const d of devicesToClose) d.close();
  await su?.end();
  await stack?.stop();
});

describe("ADR-0106 personal projects", () => {
  it("Where lists every own device by name, with why it can't create", async () => {
    const t = WorkProjectCreationTargets.parse(
      await ok(dee.request("GET", "/api/v1/work-projects/creation-targets")),
    );
    const mine = new Map(t.devices.filter((d) => d.mine).map((d) => [d.name, d]));
    expect(mine.get("Dee laptop")).toMatchObject({ ready: true, reason: null, online: true });
    expect(mine.get("Dee server")).toMatchObject({ ready: true, reason: null, hostKind: "service" });
    expect(mine.get("Dee old box")).toMatchObject({ ready: false, reason: "offline", online: false });
    expect(mine.get("Dee bare box")).toMatchObject({ ready: false, reason: "no_root", online: true });
    // Another member's desktop is never offered; a shared server is (for team projects), ready.
    expect(t.devices.some((d) => d.deviceId === moDesktop)).toBe(false);
    expect(t.devices.find((d) => d.deviceId === victorServer)).toMatchObject({ ready: true, mine: false });
  });

  let folderId = "";

  it("creates a personal project on another own device: a private folder, no unit, the Personal folder", async () => {
    const units = Number((await su.query("select count(*)::int as n from app.org_units")).rows[0].n);
    const body = WorkProjectCreation.parse(
      await ok(create(dee, personal("Side quest", deeServer.deviceId)), 202),
    );
    expect(body.parentId).toBeNull();
    const cmd = await deeServer.device.command("project.create");
    expect(cmd.id).toBe(body.id);
    // The device's own per-team folder logic puts it under a stable "Personal" folder keyed by the requester.
    expect(cmd.payload).toMatchObject({
      unitId: deeId,
      teamName: "Personal",
      name: "Side quest",
      slug: "side-quest",
    });
    const done = WorkProjectCreation.parse(
      await succeed(dee, deeServer.device, body.id, "side-quest", "personal/side-quest"),
    );
    expect(done).toMatchObject({
      state: "done",
      unitId: null,
      parentId: null,
      folder: "personal/side-quest",
    });
    folderId = done.folderId!;
    const [row] = (
      await su.query("select personal, created_by, kind from app.projects where id = $1", [folderId])
    ).rows;
    expect(row).toEqual({ personal: true, created_by: deeId, kind: "folder" });
    expect(Number((await su.query("select count(*)::int as n from app.org_units")).rows[0].n)).toBe(units);
    expect(
      Number(
        (
          await su.query("select count(*)::int as n from app.work_project_repos where project_id = $1", [
            folderId,
          ])
        ).rows[0].n,
      ),
    ).toBe(0);
    const [audit] = (
      await su.query(
        "select metadata from app.audit_events where action = 'work_project.created' and resource_id = $1",
        [folderId],
      )
    ).rows;
    expect(audit?.metadata).toMatchObject({
      personal: true,
      projectId: folderId,
      deviceId: deeServer.deviceId,
    });
    expect(JSON.stringify(audit?.metadata)).not.toContain("side-quest");
  });

  it("a member in no team may still create: New project is offered for their own devices", async () => {
    expect((await ok(dee.request("GET", "/api/v1/work-projects"))).viewerCan).toEqual({ create: true });
    expect((await ok(olga.request("GET", "/api/v1/work-projects"))).viewerCan).toEqual({ create: false });
  });

  it("only its creator lists it, even on a device shared with everyone (admins included)", async () => {
    expect(await personalRepos(dee)).toContain(folderId);
    expect(await deviceProjects(dee)).toContain(folderId);
    for (const other of [mo, victor]) {
      expect(await personalRepos(other)).not.toContain(folderId);
      expect(await deviceProjects(other)).not.toContain(folderId);
    }
    expect(await personalRepos(olga)).not.toContain(folderId);
  });

  it("only its creator starts and reads sessions in it", async () => {
    const sessionId = await startSession(dee, deeServer.device, folderId);
    expect((await ok(dee.request("GET", `/api/v1/work-sessions/${sessionId}`))).session.id).toBe(sessionId);
    // Mo may use the shared server, yet neither reads the session nor starts one in the folder.
    expect([403, 404]).toContain((await mo.request("GET", `/api/v1/work-sessions/${sessionId}`)).status);
    expect([403, 404]).toContain(
      (await mo.request("POST", "/api/v1/work-sessions", { projectId: folderId })).status,
    );
    expect([403, 404]).toContain((await victor.request("GET", `/api/v1/work-sessions/${sessionId}`)).status);
    expect([403, 404]).toContain((await olga.request("GET", `/api/v1/work-sessions/${sessionId}`)).status);
    const facts = async (userId: string) => {
      await su.query("begin");
      await su.query(
        "select set_config('app.organization_id', (select organization_id::text from app.work_sessions where id = $1), true)",
        [sessionId],
      );
      const r = await su.query("select app.work_session_access($1, $2) as a", [sessionId, userId]);
      await su.query("rollback");
      return r.rows[0].a as string[];
    };
    expect(await facts(moId)).toEqual([]);
    expect(await facts(deeId)).toEqual(expect.arrayContaining(["creator", "device_owner"]));
  });

  it("refuses another member's device, even shared, and another organization's device", async () => {
    for (const deviceId of [moDesktop, victorServer]) {
      expect((await fails(create(dee, personal("Nope", deviceId)), 403)).code).toBe("device_not_usable");
    }
    expect((await fails(create(olga, personal("Nope", laptop.deviceId)), 404)).code).toBe("device_not_found");
    expect((await fails(create(dee, personal("Nope", oldBox)), 409)).code).toBe("device_offline");
    expect((await fails(create(dee, personal("Nope", bareBox)), 409)).code).toBe("device_not_accepting");
  });

  it("an app-role transaction of another member never sees the folder row (RLS)", async () => {
    const app = new pg.Client({ connectionString: stack.db.appUrl });
    await app.connect();
    try {
      const seen = async (userId: string) => {
        await app.query("begin");
        await app.query(
          "select set_config('app.organization_id', $1, true), set_config('app.user_id', $2, true)",
          [
            (await su.query("select organization_id::text from app.projects where id = $1", [folderId]))
              .rows[0].organization_id,
            userId,
          ],
        );
        const n = (await app.query("select count(*)::int as n from app.projects where id = $1", [folderId]))
          .rows[0].n;
        await app.query("rollback");
        return n;
      };
      expect(await seen(moId)).toBe(0);
      expect(await seen(deeId)).toBe(1);
    } finally {
      await app.end();
    }
  });

  /** The device announces exactly these folders (a sync replaces its list). */
  async function sync(localIds: string[]) {
    deeServer.device.send({
      type: "projects.sync",
      projects: localIds.map((localId) => ({
        localId,
        name: localId,
        gitRemote: null,
        defaultBranch: "main",
      })),
    });
    await deeServer.device.next((f) => f.type === "projects.ack");
  }
  const folderRow = async (localId: string) =>
    (
      await su.query(
        "select id, personal, created_by from app.projects where device_id = $1 and local_id = $2",
        [deeServer.deviceId, localId],
      )
    ).rows[0] as { id: string; personal: boolean; created_by: string } | undefined;

  it("a device's answer never takes over an existing shared folder (no flip, no new creator)", async () => {
    await sync(["side-quest", "shared-repo"]);
    const shared = await folderRow("shared-repo");
    expect(shared).toMatchObject({ personal: false, created_by: deeId });
    // Dee already works in that folder; Mo may use the shared server and lists it.
    await startSession(dee, deeServer.device, shared!.id);
    expect(await deviceProjects(mo)).toContain(shared!.id);
    const body = WorkProjectCreation.parse(await ok(create(dee, personal("Grab", deeServer.deviceId)), 202));
    await deeServer.device.command("project.create");
    deeServer.device.answerProjectCreate(
      body.id,
      { localId: "shared-repo", name: "shared-repo" },
      "personal/grab",
    );
    deeServer.device.ack(body.id);
    const failed = await eventually(async () => {
      const r = await dee.request("GET", `/api/v1/work-projects/creations/${body.id}`);
      return r.body?.state === "failed" ? (r.body as Record<string, unknown>) : undefined;
    });
    expect(failed.error).toBe("invalid");
    expect(await folderRow("shared-repo")).toEqual(shared);
    expect(await deviceProjects(mo)).toContain(shared!.id);
  });

  it("accepts its own new folder announced before the replayed result (a reconnect), and makes it private", async () => {
    const body = WorkProjectCreation.parse(
      await ok(create(dee, personal("Replay", deeServer.deviceId)), 202),
    );
    await deeServer.device.command("project.create");
    await sync(["side-quest", "shared-repo", "replay"]);
    expect(await folderRow("replay")).toMatchObject({ personal: false });
    const done = WorkProjectCreation.parse(
      await succeed(dee, deeServer.device, body.id, "replay", "personal/replay"),
    );
    expect(await folderRow("replay")).toMatchObject({ id: done.folderId, personal: true, created_by: deeId });
    expect(await deviceProjects(mo)).not.toContain(done.folderId);
  });
});
