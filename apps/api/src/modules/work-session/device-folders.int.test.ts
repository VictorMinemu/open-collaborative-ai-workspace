import { randomUUID } from "node:crypto";
import { DeviceFolderList, WorkProjectCreation, WorkProjectCreationTargets } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { invite, pairDevice, startSession } from "../../testing-workzone";

/**
 * ADR-0128: a project of a folder that already exists on one of the requester's own computers. Organization A: Víctor
 * (admin), Dee (developer in team Web) and Mo (developer). Dee owns "Dee laptop" (offers its folders), "Dee server"
 * (service, shared with everyone, offers them too) and "Dee old mac" (its runtime predates choosing a folder). Olga is
 * moved to another organization.
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let dee: TestClient;
let mo: TestClient;
let olga: TestClient;
let deeId = "";
let web = "";
let laptop = { deviceId: "", device: null as unknown as FakeDevice };
let server = { deviceId: "", device: null as unknown as FakeDevice };
let oldMac = "";
const devicesToClose: FakeDevice[] = [];

const CAPABLE = { projectCreate: { version: 1 as const, root: true, clone: false } };
const FOLDERS = { ...CAPABLE, projectFolders: 1 };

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

const look = (as: TestClient, deviceId: string, into?: string) =>
  as.request("GET", `/api/v1/devices/${deviceId}/folders${into ? `?in=${into}` : ""}`);
const answer = (device: FakeDevice, requestId: string, result: Record<string, unknown>) =>
  device.send({ type: "folders.list.result", requestId, result });
const garden = { id: randomUUID(), name: "Secret garden", git: true, project: false };

const create = (as: TestClient, deviceId: string, name: string, over: Record<string, unknown> = {}) =>
  as.request("POST", "/api/v1/work-projects/creations", {
    name,
    parentId: null,
    deviceId,
    source: { kind: "folder", folder: randomUUID() },
    ...over,
  });
const settledAs = (as: TestClient, id: string, state: "done" | "failed") =>
  eventually(async () => {
    const r = await as.request("GET", `/api/v1/work-projects/creations/${id}`);
    return r.body?.state === state ? WorkProjectCreation.parse(r.body) : undefined;
  });
const listCommands = async () =>
  Number(
    (await su.query("select count(*)::int as n from app.device_commands where kind = 'folders.list'")).rows[0]
      .n,
  );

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
  ({ client: mo } = await invite(stack, victor, "mo@example.test", "Mo", "developer"));
  const o = await invite(stack, victor, "olga@example.test", "Olga", "developer");
  olga = o.client;
  const department = await ok(
    victor.request("POST", "/api/v1/units", { kind: "department", name: "Engineering", parentId: null }),
  );
  web = (
    await ok(victor.request("POST", "/api/v1/units", { kind: "team", name: "Web", parentId: department.id }))
  ).id;
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: deeId }));

  laptop = await connected(dee, "Dee laptop", { host: "desktop", ...FOLDERS });
  server = await connected(dee, "Dee server", { host: "service", ...FOLDERS });
  await ok(dee.request("PATCH", `/api/v1/devices/${server.deviceId}`, { shared: true }));
  oldMac = (await connected(dee, "Dee old mac", { host: "desktop", ...CAPABLE })).deviceId;
  await moveToNewOrganization(su, o.userId, "developer");
}, 120_000);

afterAll(async () => {
  for (const d of devicesToClose) d.close();
  await su?.end();
  await stack?.stop();
});

describe("looking through a computer's folders", () => {
  it("answers its owner live, and keeps nothing of what is there", async () => {
    const pending = look(dee, laptop.deviceId);
    const cmd = await laptop.device.command("folders.list");
    expect(cmd.payload).toEqual({ in: null });
    answer(laptop.device, cmd.id, { ok: true, folders: [garden], truncated: false });
    laptop.device.ack(cmd.id);
    expect(DeviceFolderList.parse(await ok(pending))).toEqual({ folders: [garden], truncated: false });

    const inside = look(dee, laptop.deviceId, garden.id);
    const next = await laptop.device.command("folders.list");
    expect(next.payload).toEqual({ in: garden.id });
    answer(laptop.device, next.id, { ok: true, folders: [], truncated: false });
    laptop.device.ack(next.id);
    await ok(inside);

    const stored = await su.query(
      `select (select string_agg(row_to_json(c)::text, ' ') from app.device_commands c where kind = 'folders.list')
         || (select string_agg(row_to_json(a)::text, ' ') from app.audit_events a) as all`,
    );
    expect(stored.rows[0].all).not.toContain(garden.name);
    // One audit event per visit, not one per folder opened.
    const audit = await su.query(
      "select user_id, metadata from app.audit_events where action = 'device.folders_listed'",
    );
    expect(audit.rows).toEqual([{ user_id: deeId, metadata: { deviceId: laptop.deviceId } }]);
  });

  it("only its owner: not another member of a shared server, not an admin, not another organization", async () => {
    const before = await listCommands();
    for (const who of [mo, victor, olga])
      for (const deviceId of [server.deviceId, laptop.deviceId])
        expect(await fails(look(who, deviceId), 404)).toBe("device_not_found");
    expect((await look(new TestClient(stack.baseUrl), laptop.deviceId)).status).toBe(401);
    expect(await listCommands()).toBe(before);
  });

  it("an older runtime is never asked", async () => {
    const before = await listCommands();
    expect(await fails(look(dee, oldMac), 409)).toBe("folder_unsupported");
    expect(await listCommands()).toBe(before);
  });

  it("another device's answer is ignored; the computer's own refusal is said plainly", async () => {
    const pending = look(dee, laptop.deviceId);
    const cmd = await laptop.device.command("folders.list");
    answer(server.device, cmd.id, { ok: true, folders: [garden], truncated: false });
    server.device.send({ type: "projects.sync", projects: [] });
    await server.device.next((f) => f.type === "projects.ack");
    answer(laptop.device, cmd.id, { ok: false, reason: "denied" });
    laptop.device.ack(cmd.id);
    expect(await fails(pending, 409)).toBe("folder_denied");
  });

  it("a failed command ends the wait at once", async () => {
    const pending = look(dee, laptop.deviceId);
    const cmd = await laptop.device.command("folders.list");
    laptop.device.ack(cmd.id, false, "boom /Users/dee");
    expect(await fails(pending, 409)).toBe("folder_unavailable");
  });

  it("a computer that never answers: 504, and the command is not delivered later", async () => {
    const pending = look(dee, laptop.deviceId);
    const cmd = await laptop.device.command("folders.list");
    expect(await fails(pending, 504)).toBe("device_timeout");
    const [row] = (await su.query("select status from app.device_commands where id = $1", [cmd.id])).rows;
    expect(["pending", "sent"]).not.toContain(row.status);
  }, 30_000);
});

describe("a project of the chosen folder", () => {
  it("Where says which computers can offer a folder: own and recent only", async () => {
    const t = WorkProjectCreationTargets.parse(
      await ok(dee.request("GET", "/api/v1/work-projects/creation-targets")),
    );
    expect(Object.fromEntries(t.devices.map((d) => [d.name, d.folders]))).toEqual({
      "Dee laptop": true,
      "Dee server": true,
      "Dee old mac": false,
    });
    const theirs = WorkProjectCreationTargets.parse(
      await ok(victor.request("GET", "/api/v1/work-projects/creation-targets")),
    );
    expect(theirs.devices.find((d) => d.deviceId === server.deviceId)?.folders).toBe(false);
  });

  let folderId = "";
  it("a personal one: private to its owner, even on a shared server", async () => {
    const folder = randomUUID();
    const body = WorkProjectCreation.parse(
      await ok(create(dee, server.deviceId, "Garden", { source: { kind: "folder", folder } }), 202),
    );
    expect(body.sourceKind).toBe("folder");
    const cmd = await server.device.command("project.create");
    expect(cmd.payload).toMatchObject({ name: "Garden", source: { kind: "folder", folder } });
    server.device.answerProjectCreate(body.id, { localId: "garden", name: "Garden" }, "garden");
    server.device.ack(body.id);
    const done = await settledAs(dee, body.id, "done");
    expect(done).toMatchObject({ unitId: null, folder: "garden", suffixed: false });
    folderId = done.folderId!;
    const [row] = (await su.query("select personal, created_by from app.projects where id = $1", [folderId]))
      .rows;
    expect(row).toEqual({ personal: true, created_by: deeId });
    for (const other of [mo, victor]) {
      const seen = (await ok(other.request("GET", "/api/v1/projects"))).projects as Array<{ id: string }>;
      expect(seen.map((p) => p.id)).not.toContain(folderId);
    }
    await startSession(dee, server.device, folderId);
  });

  it("never takes over a folder that is already a project", async () => {
    const before = (await su.query("select * from app.projects where id = $1", [folderId])).rows;
    for (const parentId of [null, web]) {
      const body = await ok(create(dee, server.deviceId, "Again", { parentId }), 202);
      await server.device.command("project.create");
      server.device.answerProjectCreate(body.id, { localId: "garden", name: "Garden" }, "garden");
      server.device.ack(body.id);
      expect((await settledAs(dee, body.id, "failed")).error).toBe("folder_in_use");
    }
    expect((await su.query("select * from app.projects where id = $1", [folderId])).rows).toEqual(before);
    expect(
      (await su.query("select 1 from app.org_units where kind = 'project' and name = 'Again'")).rows,
    ).toEqual([]);
  });

  it("the computer's own refusal reaches the person as a fixed code", async () => {
    for (const code of ["folder_refused", "folder_unavailable", "folder_in_use"]) {
      const body = await ok(create(dee, laptop.deviceId, `Case ${code}`), 202);
      await laptop.device.command("project.create");
      laptop.device.ack(body.id, false, code);
      expect((await settledAs(dee, body.id, "failed")).error).toBe(code);
    }
  });

  /** What the computer says after every creation and reconnect; the ack names the projects the server knows. */
  async function sync(projects: Array<Record<string, unknown>>) {
    laptop.device.send({
      type: "projects.sync",
      projects: projects.map((p) => ({ gitRemote: null, defaultBranch: null, git: false, ...p })),
    });
    const ack = await laptop.device.next((f) => f.type === "projects.ack");
    return (ack.projects as Array<{ localId: string }>).map((p) => p.localId);
  }
  const rows = async (localId: string) =>
    (await su.query("select id, personal, removed_at from app.projects where local_id = $1", [localId])).rows;

  it("a failed creation shares nothing: the server never makes a project of an unconfirmed folder", async () => {
    // The name was taken while the computer worked: its folder must not stay behind as one of the computer's own.
    const body = await ok(create(dee, laptop.deviceId, "Clash", { parentId: web }), 202);
    await laptop.device.command("project.create");
    await ok(victor.request("POST", "/api/v1/work-projects", { name: "Clash", parentId: web }), 200);
    const chosen = { localId: "clash", name: "Clash", unconfirmed: true };
    expect(await sync([chosen])).toEqual([]);
    laptop.device.answerProjectCreate(body.id, chosen, "clash");
    laptop.device.ack(body.id);
    expect((await settledAs(dee, body.id, "failed")).error).toBe("name_taken");
    expect(await sync([chosen])).toEqual([]);
    expect(await rows("clash")).toEqual([]);
  });

  it("an accepted one is named back to the computer and stays private", async () => {
    const body = await ok(create(dee, laptop.deviceId, "Diary"), 202);
    await laptop.device.command("project.create");
    const chosen = { localId: "diary", name: "Diary", unconfirmed: true };
    // A reconnect announces it before the result is delivered again.
    expect(await sync([chosen])).toEqual([]);
    laptop.device.answerProjectCreate(body.id, chosen, "diary");
    laptop.device.ack(body.id);
    await settledAs(dee, body.id, "done");
    expect(await sync([chosen])).toEqual(["diary"]);
    expect(await rows("diary")).toEqual([expect.objectContaining({ personal: true, removed_at: null })]);
  });

  it("a name that reads as a path is refused before the computer is asked", async () => {
    for (const name of ["Web / Q4", "a\\b", "~notes"])
      expect((await create(dee, laptop.deviceId, name)).status).toBe(400);
  });

  it("a team project of a folder on the member's own computer", async () => {
    const body = await ok(create(dee, laptop.deviceId, "Shop", { parentId: web }), 202);
    await laptop.device.command("project.create");
    laptop.device.answerProjectCreate(body.id, { localId: "shop", name: "Shop" }, "shop");
    laptop.device.ack(body.id);
    const done = await settledAs(dee, body.id, "done");
    expect(done.unitId).not.toBeNull();
    const [link] = (
      await su.query("select project_id from app.work_project_repos where unit_id = $1", [done.unitId])
    ).rows;
    expect(link.project_id).toBe(done.folderId);
  });

  it("refuses anyone but the owner, an older runtime and a path in place of the reference", async () => {
    // Víctor may use the shared server and create a team project there, but not choose one of Dee's folders.
    expect(await fails(create(victor, server.deviceId, "Grab", { parentId: web }), 403)).toBe(
      "device_not_usable",
    );
    expect(await fails(create(mo, server.deviceId, "Grab"), 403)).toBe("device_not_usable");
    expect(await fails(create(olga, server.deviceId, "Grab"), 404)).toBe("device_not_found");
    expect(await fails(create(dee, oldMac, "Grab"), 409)).toBe("folder_unsupported");
    const path = { source: { kind: "folder", folder: "/Users/dee/garden" } };
    expect((await create(dee, laptop.deviceId, "Grab", path)).status).toBe(400);
    expect((await su.query("select 1 from app.work_project_creations where name = 'Grab'")).rows).toEqual([]);
  });
});
