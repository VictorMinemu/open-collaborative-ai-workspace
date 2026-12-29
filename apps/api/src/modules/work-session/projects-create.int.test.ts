import { randomUUID } from "node:crypto";
import { WorkProjectCreation, WorkProjectCreationTargets } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { invite, pairDevice } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import type { CloneLookup } from "./clone-url";
import { creationGaps } from "./projects-create";

/**
 * Phase 07.22-07 (D-04, D-07, D-08, D-16, D-21; WZE-01): a member's request becomes a linked, listed team project only
 * once the device reports the folder it created under its managed root. Organization A: Víctor (admin), Dee and Mo
 * (developers, direct members of team Web under department Engineering). Devices: Víctor's "Company server" (service,
 * shared with everyone, announces project creation with a root), his "Private box" (service, not shared), his "Old box"
 * (paired, never connected), Mo's desktop (shared with everyone) and Dee's own desktop.
 *
 * 07.22-12 (D-01, D-06, D-16, D-18, D-21; WZE-01, WZE-04) adds: department Marketing (lead Dan) with teams Campaigns
 * (lead Lea, standard member Sia), Brand (no member of note) and Events (no lead, Sia a member); Víctor's "Clone server"
 * (service, shared, announces clone) and "Expiry box" (service, shared, capable). The stack's Device Link frame limit
 * is lowered so an oversized copy command is undeliverable, and its resolver is a fixed table (no network).
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let dee: TestClient;
let mo: TestClient;
let orgA = "";
let deeId = "";
let engineering = "";
let web = "";
let server = { deviceId: "", device: null as unknown as FakeDevice };
let privateBox = "";
let oldBox = "";
let moDesktop = "";
let deeDesktop = { deviceId: "", device: null as unknown as FakeDevice };
const devicesToClose: FakeDevice[] = [];

const CAPABLE = { projectCreate: { version: 1 as const, root: true, clone: false } };
const CLONE_CAPABLE = { projectCreate: { version: 1 as const, root: true, clone: true } };
/** Small enough that a copy command with a ~1900-character URL does not fit; every other frame here does. */
const FRAME_LIMIT = 2000;

/** The stack's resolver (D-18: no network): a fixed answer table; an unknown name fails like NXDOMAIN. */
const DNS: Record<string, string[]> = {
  "github.com": ["140.82.112.3"],
  "gitlab.com": ["172.65.251.78"],
  "git.example.com": ["93.184.216.34"],
  "codeberg.org": ["10.0.0.5"],
  "bitbucket.org": ["104.192.141.1", "169.254.169.254"],
};
const cloneLookup: CloneLookup = async (host) => {
  const answers = DNS[host];
  if (!answers) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  return answers.map((address) => ({ address, family: 4 }));
};

let sia: TestClient;
let siaId = "";
let lea: TestClient;
let leaId = "";
let danId = "";
let marketing = "";
let campaigns = "";
let brand = "";
let events = "";
let cloneServer = { deviceId: "", device: null as unknown as FakeDevice };
let expiryBox = { deviceId: "", device: null as unknown as FakeDevice, token: "" };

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
  return (r.body as { error: { code: string; message: string; details?: unknown } }).error;
}

const unit = async (kind: string, name: string, parentId: string | null) =>
  (await ok(victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;

/** Pair a device for `owner`, connect it with `opts` and wait until it is online. */
async function connected(
  owner: TestClient,
  name: string,
  opts: Parameters<typeof FakeDevice.connect>[3],
): Promise<{ deviceId: string; device: FakeDevice; token: string }> {
  const { deviceId, token } = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, token, undefined, opts);
  devicesToClose.push(device);
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id = $1", [deviceId])).rows[0]?.status ===
      "online",
  );
  return { deviceId, device, token };
}

const create = (as: TestClient, body: Record<string, unknown>) =>
  as.request("POST", "/api/v1/work-projects/creations", body);

const request = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  parentId: web,
  deviceId: server.deviceId,
  source: { kind: "empty" },
  ...extra,
});

const projectUnits = async (name: string) =>
  Number(
    (
      await su.query(
        "select count(*)::int as n from app.org_units where kind = 'project' and lower(name) = lower($1)",
        [name],
      )
    ).rows[0].n,
  );

const creationRow = async (id: string) =>
  (await su.query("select * from app.work_project_creations where id = $1", [id])).rows[0] as Record<
    string,
    unknown
  >;

const commandCount = async () =>
  Number(
    (await su.query("select count(*)::int as n from app.device_commands where kind = 'project.create'"))
      .rows[0].n,
  );

const audits = async (action: string) =>
  (
    await su.query(
      "select resource_type, resource_id, device_id, user_id, metadata from app.audit_events where action = $1 order by occurred_at",
      [action],
    )
  ).rows as Array<{
    resource_type: string;
    resource_id: string;
    device_id: string | null;
    user_id: string | null;
    metadata: Record<string, unknown>;
  }>;

/** A frame the device sends and the API answers on the same socket: everything it sent before was handled. */
async function settled(device: FakeDevice): Promise<void> {
  device.send({ type: "projects.sync", projects: [] });
  await device.next((f) => f.type === "projects.ack");
}

/** A refusal at request time: the code, and nothing written (no creation, no command, no team project, no job). */
async function refused(as: TestClient, body: Record<string, unknown>, status: number, code: string) {
  const before = await commandCount();
  const creations = Number(
    (await su.query("select count(*)::int as n from app.work_project_creations")).rows[0].n,
  );
  const jobs = await expiryJobs();
  const error = await fails(create(as, body), status);
  expect(error.code).toBe(code);
  expect(await commandCount()).toBe(before);
  expect(
    Number((await su.query("select count(*)::int as n from app.work_project_creations")).rows[0].n),
  ).toBe(creations);
  expect(await expiryJobs()).toBe(jobs);
  expect(await projectUnits(body.name as string)).toBe(0);
  return error;
}

/** How many `work_project.creation_expire` jobs exist (any state). */
const expiryJobs = async () =>
  Number(
    (await su.query("select count(*)::int as n from pgboss.job where name = 'work_project.creation_expire'"))
      .rows[0].n,
  );

/** The `user:` events of `type` on `userId`'s stream, oldest first. */
const userEvents = async (userId: string, type: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `user:${userId}`,
      type,
    ])
  ).rows.map((r) => r.payload as Record<string, unknown>);

/** Wait until the creation is no longer pending; returns its row. */
const settledCreation = (id: string) =>
  eventually(async () => {
    const row = await creationRow(id);
    return row.state !== "pending" ? row : undefined;
  });

/** The device reports the folder and acks; resolves with the done creation as its requester reads it. */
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

beforeAll(async () => {
  stack = await startTestStack({ deviceFrameMaxBytes: FRAME_LIMIT, cloneLookup });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgA = setup.organization.id;
  ({ client: dee, userId: deeId } = await invite(stack, victor, "dee@example.test", "Dee Dev", "developer"));
  const { client: moClient, userId: moId } = await invite(
    stack,
    victor,
    "mo@example.test",
    "Mo",
    "developer",
  );
  mo = moClient;

  engineering = await unit("department", "Engineering", null);
  web = await unit("team", "Web", engineering);
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: deeId }));
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: moId }));

  server = await connected(victor, "Company server", { host: "service", ...CAPABLE });
  await ok(victor.request("PATCH", `/api/v1/devices/${server.deviceId}`, { shared: true }));
  privateBox = (await connected(victor, "Private box", { host: "service", ...CAPABLE })).deviceId;
  oldBox = (await pairDevice(stack, victor, "Old box")).deviceId;
  await ok(victor.request("PATCH", `/api/v1/devices/${oldBox}`, { shared: true }));
  await su.query(
    "update app.devices set host_kind = 'service', project_create_version = 1, project_root_configured = true where id = $1",
    [oldBox],
  );
  moDesktop = (await connected(mo, "Mo's laptop", { host: "desktop", ...CAPABLE })).deviceId;
  await ok(mo.request("PATCH", `/api/v1/devices/${moDesktop}`, { shared: true }));
  deeDesktop = await connected(dee, "Dee's laptop", { host: "desktop", ...CAPABLE });

  // 07.22-12: a standard member, two leads and the Marketing department.
  ({ client: sia, userId: siaId } = await invite(stack, victor, "sia@example.test", "Sia", "standard"));
  ({ client: lea, userId: leaId } = await invite(stack, victor, "lea@example.test", "Lea", "lead"));
  ({ userId: danId } = await invite(stack, victor, "dan@example.test", "Dan", "lead"));
  marketing = await unit("department", "Marketing", null);
  campaigns = await unit("team", "Campaigns", marketing);
  brand = await unit("team", "Brand", marketing);
  events = await unit("team", "Events", marketing);
  await ok(victor.request("POST", `/api/v1/units/${marketing}/members`, { userId: danId, role: "lead" }));
  await ok(victor.request("POST", `/api/v1/units/${campaigns}/members`, { userId: leaId, role: "lead" }));
  await ok(victor.request("POST", `/api/v1/units/${campaigns}/members`, { userId: siaId }));
  await ok(victor.request("POST", `/api/v1/units/${events}/members`, { userId: siaId }));
  const cs = await connected(victor, "Clone server", { host: "service", ...CLONE_CAPABLE });
  cloneServer = { deviceId: cs.deviceId, device: cs.device };
  await ok(victor.request("PATCH", `/api/v1/devices/${cloneServer.deviceId}`, { shared: true }));
  expiryBox = await connected(victor, "Expiry box", { host: "service", ...CAPABLE });
  await ok(victor.request("PATCH", `/api/v1/devices/${expiryBox.deviceId}`, { shared: true }));
});

afterAll(async () => {
  for (const d of devicesToClose) await d.close();
  await su?.end();
  await stack?.stop();
});

describe("the capability a device announces (hello, capabilities)", () => {
  it("is stored from the device's own hello only", async () => {
    const row = (
      await su.query(
        "select project_create_version, project_root_configured, project_clone_supported, project_create_enabled from app.devices where id = $1",
        [server.deviceId],
      )
    ).rows[0];
    expect(row).toEqual({
      project_create_version: 1,
      project_root_configured: true,
      project_clone_supported: false,
      project_create_enabled: true,
    });
  });
});

describe("TRACER: a member creates a team project with its folder (D-07, D-21)", () => {
  let creationId = "";
  let unitId = "";

  it("answers 202 with a pending creation, writes no unit and sends the device one project.create", async () => {
    const body = await ok(create(dee, request("Spring campaign")), 202);
    expect(WorkProjectCreation.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      state: "pending",
      phase: "creating",
      name: "Spring campaign",
      parentId: web,
      deviceId: server.deviceId,
      sourceKind: "empty",
      cloneHost: null,
      error: null,
      unitId: null,
      folderId: null,
      folder: null,
      suffixed: false,
    });
    creationId = body.id;
    expect(await projectUnits("Spring campaign")).toBe(0);

    const cmd = await server.device.command("project.create");
    expect(cmd.id).toBe(creationId);
    expect(cmd.sessionId).toBe("00000000-0000-0000-0000-000000000000");
    expect(cmd.payload).toEqual({
      unitId: web,
      teamName: "Web",
      name: "Spring campaign",
      slug: "spring-campaign",
      source: { kind: "empty" },
      deadlineMs: 60_000,
    });
  });

  it("reserves the name while pending (any member, under the same parent)", async () => {
    expect((await fails(create(dee, request("spring CAMPAIGN")), 409)).code).toBe("name_taken");
    // Mo cannot read Dee's creation (requester only), yet the reservation holds for him too.
    expect((await fails(create(mo, request("Spring campaign")), 409)).code).toBe("name_taken");
    expect(server.device.pending("project.create")).toHaveLength(0);
  });

  it("creates the unit, the folder row and the link once the device reports success", async () => {
    server.device.answerProjectCreate(
      creationId,
      { localId: "creation-spring", name: "Spring campaign" },
      "web/spring-campaign",
    );
    server.device.ack(creationId);
    const done = await eventually(async () => {
      const r = await dee.request("GET", `/api/v1/work-projects/creations/${creationId}`);
      return r.body?.state === "done" ? r.body : undefined;
    });
    expect(WorkProjectCreation.safeParse(done).success).toBe(true);
    expect(done).toMatchObject({ state: "done", phase: "done", folder: "web/spring-campaign", error: null });
    unitId = done.unitId as string;
    const folderId = done.folderId as string;

    const unitRow = (
      await su.query("select kind, parent_id, created_by, name from app.org_units where id = $1", [unitId])
    ).rows[0];
    expect(unitRow).toEqual({ kind: "project", parent_id: web, created_by: deeId, name: "Spring campaign" });
    const folder = (
      await su.query("select device_id, local_id, name, git from app.projects where id = $1", [folderId])
    ).rows[0];
    expect(folder).toEqual({
      device_id: server.deviceId,
      local_id: "creation-spring",
      name: "Spring campaign",
      git: true,
    });
    const link = (
      await su.query("select unit_id, device_id from app.work_project_repos where project_id = $1", [
        folderId,
      ])
    ).rows[0];
    expect(link).toEqual({ unit_id: unitId, device_id: server.deviceId });
    // ADR-0168 recognises the link this creation wrote by its person, its project and its transaction's time.
    const own = await su.query(
      `select r.linked_by = c.requested_by and r.unit_id = c.unit_id and r.linked_at = c.finished_at as own
         from app.work_project_repos r join app.work_project_creations c on c.project_id = r.project_id
        where r.project_id = $1`,
      [folderId],
    );
    expect(own.rows).toEqual([{ own: true }]);
    const membership = (
      await su.query("select role from app.unit_memberships where unit_id = $1 and user_id = $2", [
        unitId,
        deeId,
      ])
    ).rows[0];
    expect(membership).toEqual({ role: "member" });
  });

  it("lists the new project with its folder for Dee (D-07)", async () => {
    const index = await ok(dee.request("GET", "/api/v1/work-projects"));
    const listed = (index.teamProjects as Array<{ id: string; name: string; repoCount: number }>).find(
      (p) => p.id === unitId,
    );
    expect(listed).toMatchObject({ name: "Spring campaign", repoCount: 1 });
    const detail = await ok(dee.request("GET", `/api/v1/work-projects/${unitId}`));
    expect(detail.repos).toHaveLength(1);
    expect(detail.repos[0]).toMatchObject({ deviceId: server.deviceId, name: "Spring campaign" });
  });

  it("audits the request and the creation by ids only, never a path or a URL (D-08)", async () => {
    const [requested] = await audits("work_project.creation_requested");
    expect(requested).toMatchObject({
      resource_type: "work_project_creation",
      resource_id: creationId,
      device_id: server.deviceId,
      user_id: deeId,
    });
    expect(Object.keys(requested!.metadata).sort()).toEqual(["creationId", "deviceId", "parentId", "source"]);
    expect(requested!.metadata).toEqual({
      creationId,
      deviceId: server.deviceId,
      parentId: web,
      source: "empty",
    });
    const [created] = await audits("work_project.created");
    expect(created).toMatchObject({
      resource_type: "org_unit",
      resource_id: unitId,
      device_id: server.deviceId,
      user_id: deeId,
    });
    expect(Object.keys(created!.metadata).sort()).toEqual([
      "creationId",
      "deviceId",
      "parentId",
      "projectId",
      "source",
      "unitId",
    ]);
    for (const row of [requested, created]) {
      const text = JSON.stringify(row);
      expect(text).not.toMatch(/\/(Users|home|root|var|tmp)\//);
      expect(text).not.toContain("https://");
      expect(text).not.toContain("web/spring-campaign");
    }
    const events = (
      await su.query("select payload from app.stream_events where stream_id = $1 and type = $2", [
        `user:${deeId}`,
        "work_project.creation",
      ])
    ).rows.map((r) => r.payload);
    expect(events).toContainEqual({ creationId });
    const updated = (
      await su.query("select payload from app.stream_events where stream_id = $1 and type = $2", [
        `org:${orgA}`,
        "work_project.updated",
      ])
    ).rows.map((r) => r.payload);
    expect(updated).toContainEqual({ unitId });
  });

  it("shows a creation to its requester only (404 for anyone else)", async () => {
    await ok(dee.request("GET", `/api/v1/work-projects/creations/${creationId}`));
    expect((await fails(mo.request("GET", `/api/v1/work-projects/creations/${creationId}`), 404)).code).toBe(
      "not_found",
    );
    expect(
      (await fails(victor.request("GET", `/api/v1/work-projects/creations/${creationId}`), 404)).code,
    ).toBe("not_found");
    await fails(dee.request("GET", `/api/v1/work-projects/creations/${randomUUID()}`), 404);
  });

  it("refuses the name of an existing project of the team", async () => {
    expect((await fails(create(dee, request("SPRING campaign")), 409)).code).toBe("name_taken");
  });

  it("ignores a result repeated for a done creation", async () => {
    server.device.send({
      type: "project.create.result",
      requestId: creationId,
      project: {
        localId: "creation-spring-again",
        name: "Spring campaign",
        gitRemote: null,
        defaultBranch: "main",
      },
      folder: "web/spring-campaign-2",
      suffixed: true,
    });
    await settled(server.device);
    expect(await projectUnits("Spring campaign")).toBe(1);
    expect(await creationRow(creationId)).toMatchObject({ folder: "web/spring-campaign", suffixed: false });
  });
});

describe("refusals: nothing enqueued, no row (D-16, D-21)", () => {
  it("a project unit as the parent", async () => {
    const projectId = (await su.query("select id from app.org_units where kind = 'project' limit 1")).rows[0]
      .id as string;
    await refused(dee, request("Under a project", { parentId: projectId }), 400, "parent_invalid");
  });

  it("an unknown parent (404, the answer another organization's unit gets too)", async () => {
    await refused(dee, request("Nowhere", { parentId: randomUUID() }), 404, "unit_not_found");
  });

  it("Dee on her team's parent department (direct membership only, D-16)", async () => {
    const error = await refused(
      dee,
      request("Department wide", { parentId: engineering }),
      403,
      "not_in_unit",
    );
    expect(error.details).toMatchObject({ permission: "work_project.create", reason: "not_in_unit" });
  });

  it("a device not shared with Dee", async () => {
    await refused(dee, request("Private", { deviceId: privateBox }), 403, "device_not_usable");
  });

  it("another member's computer, even one shared with everyone (Pitfall 7)", async () => {
    await refused(dee, request("On Mo's laptop", { deviceId: moDesktop }), 403, "device_not_usable");
  });

  it("an unknown device (404, the answer another organization's device gets too)", async () => {
    await refused(dee, request("Ghost", { deviceId: randomUUID() }), 404, "device_not_found");
  });

  it("an offline device", async () => {
    await refused(dee, request("Offline", { deviceId: oldBox }), 409, "device_offline");
  });

  it("a device switched off for project creation", async () => {
    await su.query("update app.devices set project_create_enabled = false where id = $1", [server.deviceId]);
    try {
      await refused(dee, request("Switched off"), 409, "device_not_accepting");
    } finally {
      await su.query("update app.devices set project_create_enabled = true where id = $1", [server.deviceId]);
    }
  });

  it("a device without a managed root (reported in a capabilities frame)", async () => {
    server.device.send({
      type: "capabilities",
      catalogs: [],
      fullAccessOptIn: false,
      projectCreate: { version: 1, root: false, clone: false },
    });
    await eventually(
      async () =>
        (await su.query("select project_root_configured from app.devices where id = $1", [server.deviceId]))
          .rows[0]?.project_root_configured === false,
    );
    try {
      await refused(dee, request("No root"), 409, "device_not_accepting");
    } finally {
      server.device.send({ type: "capabilities", catalogs: [], fullAccessOptIn: false, ...CAPABLE });
      await eventually(
        async () =>
          (await su.query("select project_root_configured from app.devices where id = $1", [server.deviceId]))
            .rows[0]?.project_root_configured === true,
      );
    }
  });

  it("a device that never announced project creation", async () => {
    await su.query("update app.devices set project_create_version = null where id = $1", [server.deviceId]);
    try {
      await refused(dee, request("Old daemon"), 409, "device_not_accepting");
    } finally {
      await su.query("update app.devices set project_create_version = 1 where id = $1", [server.deviceId]);
    }
  });

  it("a copy from Git on a device that does not announce copying (D-06)", async () => {
    await refused(
      dee,
      request("Copied", { source: { kind: "clone", url: "https://github.com/acme/site" } }),
      409,
      "clone_unsupported",
    );
  });
});

describe("results the API ignores, and failures (T-07.22-07-03, T-07.22-07-06)", () => {
  it("ignores a result for an unknown id and one sent by another device, then fails on the device's error ack", async () => {
    const pending = await ok(create(dee, request("Summer launch")), 202);
    const cmd = await server.device.command("project.create");
    expect(cmd.id).toBe(pending.id);

    const result = (requestId: string) => ({
      type: "project.create.result",
      requestId,
      project: { localId: "spoofed", name: "Summer launch", gitRemote: null, defaultBranch: "main" },
      folder: "web/summer-launch",
      suffixed: false,
    });
    server.device.send(result(randomUUID()));
    await settled(server.device);
    // Dee's own desktop never got this command: its result for the server's creation is spoofing (refused by the
    // handler; the composite folder foreign key of the creation is the database backstop).
    deeDesktop.device.send(result(pending.id));
    await settled(deeDesktop.device);
    expect(await creationRow(pending.id)).toMatchObject({
      state: "pending",
      unit_id: null,
      project_id: null,
    });
    expect(await projectUnits("Summer launch")).toBe(0);
    expect(
      Number(
        (await su.query("select count(*)::int as n from app.projects where local_id = 'spoofed'")).rows[0].n,
      ),
    ).toBe(0);

    server.device.ack(cmd.id, false, "create_failed");
    const failed = await eventually(async () => {
      const r = await dee.request("GET", `/api/v1/work-projects/creations/${pending.id}`);
      return r.body?.state === "failed" ? r.body : undefined;
    });
    expect(WorkProjectCreation.safeParse(failed).success).toBe(true);
    expect(failed).toMatchObject({ state: "failed", phase: "failed", error: "create_failed", unitId: null });
    expect(await projectUnits("Summer launch")).toBe(0);
    // A failed creation frees the name.
    const again = await ok(create(dee, request("Summer launch")), 202);
    const retry = await server.device.command("project.create");
    expect(retry.id).toBe(again.id);
    server.device.ack(retry.id, false, "root_unavailable");
    await eventually(async () => (await creationRow(again.id)).state === "failed");
    expect((await creationRow(again.id)).error_code).toBe("root_unavailable");
  });

  it("fails a creation the device acked without a result (an older daemon acks unknown commands)", async () => {
    const pending = await ok(create(dee, request("Autumn sale")), 202);
    const cmd = await server.device.command("project.create");
    server.device.ack(cmd.id);
    await eventually(async () => (await creationRow(pending.id)).state === "failed");
    expect((await creationRow(pending.id)).error_code).toBe("invalid");
    expect(await projectUnits("Autumn sale")).toBe(0);
  });

  it("maps an older daemon's `invalid command frame` to runtime_too_old (07.22-12)", async () => {
    const pending = await ok(create(dee, request("Winter fair")), 202);
    const cmd = await server.device.command("project.create");
    server.device.ack(cmd.id, false, "invalid command frame");
    expect(await settledCreation(pending.id)).toMatchObject({
      state: "failed",
      error_code: "runtime_too_old",
    });
    expect(await projectUnits("Winter fair")).toBe(0);
  });

  it("maps device text that is not a known code to create_failed, never storing it", async () => {
    const pending = await ok(create(dee, request("Spring fair")), 202);
    const cmd = await server.device.command("project.create");
    server.device.ack(cmd.id, false, "fatal: something at /Users/dee/projects went wrong");
    expect(await settledCreation(pending.id)).toMatchObject({ state: "failed", error_code: "create_failed" });
    expect(JSON.stringify(await creationRow(pending.id))).not.toContain("/Users/");
  });

  it("ignores a result that arrives after the creation expired", async () => {
    const pending = await ok(create(dee, request("Late result")), 202);
    const cmd = await server.device.command("project.create");
    await su.query(
      "update app.work_project_creations set expires_at = now() - interval '1 second' where id = $1",
      [pending.id],
    );
    server.device.send({
      type: "project.create.result",
      requestId: cmd.id,
      project: { localId: "late", name: "Late result", gitRemote: null, defaultBranch: "main" },
      folder: "web/late-result",
      suffixed: false,
    });
    await settled(server.device);
    await sleep(50);
    expect(await projectUnits("Late result")).toBe(0);
    expect((await creationRow(pending.id)).state).toBe("pending");
  });
});

describe("07.22-12: a standard member creates in their own team, and its leads are told (D-01, D-16, WZE-04)", () => {
  const created = "work_project.created";

  it("Sia (standard) creates in Campaigns on the shared server; she joins as a member, Lea is told once, Dan and Sia are not", async () => {
    const body = await ok(create(sia, request("Spring campaign 2027", { parentId: campaigns })), 202);
    expect(body).toMatchObject({ state: "pending", parentId: campaigns, deviceId: server.deviceId });
    const cmd = await server.device.command("project.create");
    expect(cmd.id).toBe(body.id);
    expect(await projectUnits("Spring campaign 2027")).toBe(0);

    const done = await succeed(sia, server.device, body.id, "sia-spring", "campaigns/spring-campaign-2027");
    const unitId = done.unitId as string;
    expect(
      (
        await su.query("select role from app.unit_memberships where unit_id = $1 and user_id = $2", [
          unitId,
          siaId,
        ])
      ).rows,
    ).toEqual([{ role: "member" }]);
    const index = await ok(sia.request("GET", "/api/v1/work-projects"));
    expect((index.teamProjects as Array<{ id: string }>).map((p) => p.id)).toContain(unitId);

    // D-01 (Pattern 10): ids only, on the lead's own stream; never the creator's.
    expect(await userEvents(leaId, created)).toEqual([{ unitId, parentId: campaigns, actorId: siaId }]);
    expect(await userEvents(danId, created)).toEqual([]);
    expect(await userEvents(siaId, created)).toEqual([]);
    expect(await userEvents(siaId, "work_project.creation")).toContainEqual({ creationId: body.id });
  });

  it("a team without a lead: the nearest ancestor's lead (Dan, Marketing) is told", async () => {
    const body = await ok(create(sia, request("Expo stand", { parentId: events })), 202);
    await server.device.command("project.create");
    const done = await succeed(sia, server.device, body.id, "sia-expo", "events/expo-stand");
    expect(await userEvents(danId, created)).toEqual([
      { unitId: done.unitId as string, parentId: events, actorId: siaId },
    ]);
    expect(await userEvents(leaId, created)).toHaveLength(1);
    expect(await userEvents(siaId, created)).toEqual([]);
  });

  it("a lead creating in her own team is not told about her own project (and the department lead is not either)", async () => {
    const body = await ok(create(lea, request("Launch plan", { parentId: campaigns })), 202);
    await server.device.command("project.create");
    await succeed(lea, server.device, body.id, "lea-launch", "campaigns/launch-plan");
    expect(await userEvents(leaId, created)).toHaveLength(1);
    expect(await userEvents(danId, created)).toHaveLength(1);
  });

  it("Sia is refused outside her own units: the parent department, a sibling team, another department, the top level", async () => {
    for (const parentId of [marketing, brand, engineering]) {
      const error = await refused(sia, request("Outside", { parentId }), 403, "not_in_unit");
      expect(error.details).toMatchObject({ permission: "work_project.create", reason: "not_in_unit" });
    }
    // The organization itself is not a unit: nothing is created at the top level.
    await refused(sia, request("Top level", { parentId: orgA }), 404, "unit_not_found");
  });

  it("Work Zone switched off on Campaigns (module deny) refuses her there, and only there", async () => {
    const off = await victor.request("PUT", "/api/v1/module-access", {
      module: "work_zone",
      scopeUnitId: campaigns,
      subject: { kind: "everyone" },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      const error = await refused(sia, request("Module off", { parentId: campaigns }), 403, "forbidden");
      expect(error.details).toMatchObject({
        permission: "work_project.create",
        layer: "unit",
        unitId: campaigns,
      });
    } finally {
      const on = await victor.request("PUT", "/api/v1/module-access", {
        module: "work_zone",
        scopeUnitId: campaigns,
        subject: { kind: "everyone" },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
  });

  it("an explicit deny of work_project.create beats her role (principle 6)", async () => {
    const rule = await ok(
      victor.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: campaigns,
        subjectKind: "user",
        subjectId: siaId,
        permission: "work_project.create",
        effect: "deny",
      }),
    );
    try {
      const error = await refused(sia, request("Denied", { parentId: campaigns }), 403, "forbidden");
      expect(error.details).toMatchObject({
        permission: "work_project.create",
        reason: "denied_by_rule",
        ruleId: rule.id,
      });
    } finally {
      await ok(victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
  });

  it("organization B's member gets 404 for organization A's unit and for A's device, and nothing is written in A", async () => {
    const { client: bo, userId: boId } = await invite(stack, victor, "bo@example.test", "Bo", "standard");
    const orgB = await moveToNewOrganization(su, boId, "admin");
    const bDept = (
      await ok(bo.request("POST", "/api/v1/units", { kind: "department", name: "B dept", parentId: null }))
    ).id as string;
    const bTeam = (
      await ok(bo.request("POST", "/api/v1/units", { kind: "team", name: "B team", parentId: bDept }))
    ).id as string;
    const inA = await refused(bo, request("Intruder", { parentId: campaigns }), 404, "unit_not_found");
    const onA = await refused(bo, request("Intruder", { parentId: bTeam }), 404, "device_not_found");
    for (const error of [inA, onA]) {
      const text = JSON.stringify(error);
      expect(text).not.toContain("Campaigns");
      expect(text).not.toContain("Company server");
    }
    expect(
      (await su.query("select 1 from app.work_project_creations where organization_id = $1", [orgB]))
        .rowCount,
    ).toBe(0);
  });
});

describe("07.22-12: every way a creation fails ends failed, frees the name and leaves no team project (D-07, D-21)", () => {
  /** The failure every case ends in: failed with `code`, no team project of that name, the requester told. */
  async function failedCleanly(id: string, name: string, code: string, requesterId = deeId) {
    expect(await settledCreation(id)).toMatchObject({ state: "failed", error_code: code, unit_id: null });
    expect(await projectUnits(name)).toBe(0);
    expect(await userEvents(requesterId, "work_project.creation")).toContainEqual({ creationId: id });
    const [audit] = (
      await su.query(
        "select metadata, result from app.audit_events where action = 'work_project.creation_failed' and resource_id = $1",
        [id],
      )
    ).rows;
    expect(audit).toMatchObject({ result: "error", metadata: { creationId: id, error: code } });
  }

  it("schedules the expiry job with the creation, at its expiry", async () => {
    const pending = await ok(create(dee, request("Scheduled")), 202);
    await server.device.command("project.create");
    const [job] = (
      await su.query(
        "select data, start_after from pgboss.job where name = 'work_project.creation_expire' and data->>'creationId' = $1",
        [pending.id],
      )
    ).rows;
    expect(job.data).toEqual({ organizationId: orgA, creationId: pending.id });
    expect(
      Math.abs(new Date(job.start_after).getTime() - new Date(pending.expiresAt).getTime()),
    ).toBeLessThan(1_000);
    server.device.ack(pending.id, false, "create_failed");
    await failedCleanly(pending.id, "Scheduled", "create_failed");
  });

  it("the hub cannot deliver the command (frame too large) → undeliverable", async () => {
    const url = `https://github.com/acme/${"a".repeat(1_900)}`;
    const pending = await ok(
      create(dee, request("Too big", { deviceId: cloneServer.deviceId, source: { kind: "clone", url } })),
      202,
    );
    await failedCleanly(pending.id, "Too big", "undeliverable");
    expect(cloneServer.device.pending("project.create")).toHaveLength(0);
    expect(
      (await su.query("select status, error from app.device_commands where id = $1", [pending.id])).rows[0],
    ).toEqual({ status: "failed", error: "frame_too_large" });
  });

  it("expiry: the job fails a creation the device never answered, the command is never delivered again, a late result is ignored, and the name is free at once", async () => {
    const pending = await ok(create(dee, request("Never answered", { deviceId: expiryBox.deviceId })), 202);
    const cmd = await expiryBox.device.command("project.create");
    expect(cmd.id).toBe(pending.id);
    // The device goes away without answering; the creation's time runs out.
    await expiryBox.device.close();
    await su.query(
      "update app.work_project_creations set expires_at = now() - interval '1 second' where id = $1",
      [pending.id],
    );
    await su.query(
      "update pgboss.job set start_after = now() where name = 'work_project.creation_expire' and state in ('created', 'retry')",
    );
    expect(await stack.built.core.jobs.drain("work_project.creation_expire")).toBeGreaterThanOrEqual(1);
    await failedCleanly(pending.id, "Never answered", "expired");
    expect(
      (await su.query("select status, error from app.device_commands where id = $1", [pending.id])).rows[0],
    ).toEqual({ status: "failed", error: "superseded: the creation expired" });

    // The reconnecting device does not receive it.
    const back = await FakeDevice.connect(stack.baseUrl, expiryBox.token, undefined, {
      host: "service",
      ...CAPABLE,
    });
    devicesToClose.push(back);
    expiryBox.device = back;
    await settled(back);
    await sleep(100);
    expect(back.pending("project.create")).toHaveLength(0);

    // A result arriving after the expiry creates nothing.
    back.answerProjectCreate(
      pending.id,
      { localId: "late-expired", name: "Never answered" },
      "web/never-answered",
    );
    await settled(back);
    expect(await creationRow(pending.id)).toMatchObject({
      state: "failed",
      error_code: "expired",
      unit_id: null,
    });
    expect(await projectUnits("Never answered")).toBe(0);

    // The name is free again at once.
    const again = await ok(create(dee, request("Never answered", { deviceId: expiryBox.deviceId })), 202);
    await back.command("project.create");
    back.ack(again.id, false, "create_failed");
    await failedCleanly(again.id, "Never answered", "create_failed");
  });

  it("a job that runs before the creation's expiry settles nothing and is scheduled again", async () => {
    const pending = await ok(create(dee, request("Not yet")), 202);
    await server.device.command("project.create");
    await su.query(
      "update pgboss.job set start_after = now() where name = 'work_project.creation_expire' and data->>'creationId' = $1",
      [pending.id],
    );
    expect(await stack.built.core.jobs.drain("work_project.creation_expire")).toBe(1);
    expect((await creationRow(pending.id)).state).toBe("pending");
    expect(
      Number(
        (
          await su.query(
            "select count(*)::int as n from pgboss.job where name = 'work_project.creation_expire' and data->>'creationId' = $1 and state = 'created' and start_after > now()",
            [pending.id],
          )
        ).rows[0].n,
      ),
    ).toBe(1);
    server.device.ack(pending.id, false, "create_failed");
    await failedCleanly(pending.id, "Not yet", "create_failed");
  });

  it("a sibling of the same name created meanwhile → name_taken; the folder stays an unlinked folder of the device", async () => {
    const pending = await ok(create(dee, request("Fall launch")), 202);
    await server.device.command("project.create");
    const sibling = await ok(
      victor.request("POST", "/api/v1/work-projects", { name: "Fall launch", parentId: web }),
    );
    server.device.answerProjectCreate(
      pending.id,
      { localId: "fall-folder", name: "Fall launch" },
      "web/fall-launch",
    );
    server.device.ack(pending.id);
    expect(await settledCreation(pending.id)).toMatchObject({
      state: "failed",
      error_code: "name_taken",
      unit_id: null,
    });
    // Only the admin's project exists, without a folder.
    expect(
      (
        await su.query("select id from app.org_units where kind = 'project' and lower(name) = lower($1)", [
          "Fall launch",
        ])
      ).rows.map((r) => r.id),
    ).toEqual([sibling.id]);
    const folder = (
      await su.query("select id from app.projects where device_id = $1 and local_id = 'fall-folder'", [
        server.deviceId,
      ])
    ).rows;
    expect(folder).toHaveLength(1);
    expect(
      (await su.query("select 1 from app.work_project_repos where project_id = $1", [folder[0].id])).rowCount,
    ).toBe(0);
    expect(await userEvents(deeId, "work_project.creation")).toContainEqual({ creationId: pending.id });
  });

  it("the requester left the team before the device answered → no_longer_allowed", async () => {
    const pending = await ok(create(sia, request("Pop-up store", { parentId: events })), 202);
    await server.device.command("project.create");
    await ok(victor.request("DELETE", `/api/v1/units/${events}/members/${siaId}`));
    try {
      server.device.answerProjectCreate(
        pending.id,
        { localId: "popup", name: "Pop-up store" },
        "events/pop-up-store",
      );
      server.device.ack(pending.id);
      await failedCleanly(pending.id, "Pop-up store", "no_longer_allowed", siaId);
    } finally {
      await ok(victor.request("POST", `/api/v1/units/${events}/members`, { userId: siaId }));
    }
  });

  it("a member has at most 3 pending creations (429 too_many_pending, nothing written)", async () => {
    const ids: string[] = [];
    for (const name of ["Cap one", "Cap two", "Cap three"]) {
      ids.push((await ok(create(dee, request(name)), 202)).id as string);
      await server.device.command("project.create");
    }
    await refused(dee, request("Cap four"), 429, "too_many_pending");
    // Another member is not held by Dee's.
    const mine = await ok(create(mo, request("Mo's own")), 202);
    ids.push(mine.id as string);
    await server.device.command("project.create");
    for (const id of ids) server.device.ack(id, false, "create_failed");
    for (const id of ids) expect((await settledCreation(id)).state).toBe("failed");
    // Settled creations no longer count.
    const next = await ok(create(dee, request("Cap four")), 202);
    await server.device.command("project.create");
    server.device.ack(next.id, false, "create_failed");
    await settledCreation(next.id);
  });
});

describe("07.22-12: copying a project from Git (D-06, D-08, D-18; T-07.22-12-01, T-07.22-12-02)", () => {
  const clone = (name: string, url: string, extra: Record<string, unknown> = {}) =>
    request(name, { deviceId: cloneServer.deviceId, source: { kind: "clone", url }, ...extra });

  it("an allowed public repository: 202 cloning, the device gets the URL and the allowed sites, only the host is kept", async () => {
    const url = "https://github.com/acme/site";
    const body = await ok(create(dee, clone("Acme site", url)), 202);
    expect(WorkProjectCreation.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({
      state: "pending",
      phase: "cloning",
      sourceKind: "clone",
      cloneHost: "github.com",
    });
    const cmd = await cloneServer.device.command("project.create");
    expect(cmd.payload).toEqual({
      unitId: web,
      teamName: "Web",
      name: "Acme site",
      slug: "acme-site",
      source: {
        kind: "clone",
        url,
        allowedHosts: ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"],
      },
      deadlineMs: 600_000,
    });
    const row = await creationRow(body.id);
    expect(row).toMatchObject({ source: "clone", clone_host: "github.com" });
    expect(JSON.stringify(row)).not.toContain("acme/site");
    const [audit] = (
      await su.query(
        "select metadata from app.audit_events where action = 'work_project.creation_requested' and resource_id = $1",
        [body.id],
      )
    ).rows;
    expect(Object.keys(audit.metadata).sort()).toEqual([
      "cloneHost",
      "creationId",
      "deviceId",
      "parentId",
      "source",
    ]);
    expect(audit.metadata).toMatchObject({ cloneHost: "github.com", source: "clone" });
    expect(JSON.stringify(audit)).not.toContain("https://");
    expect(JSON.stringify(audit)).not.toContain("acme/site");
    cloneServer.device.ack(body.id, false, "clone_not_found");
    expect(await settledCreation(body.id)).toMatchObject({ state: "failed", error_code: "clone_not_found" });
  });

  it("a site that is not on the organization's list → 400 clone_host_not_allowed, nothing written", async () => {
    await refused(
      dee,
      clone("Elsewhere", "https://git.example.com/acme/site"),
      400,
      "clone_host_not_allowed",
    );
  });

  it("an allowed site that resolves to a private address, or to a metadata address next to a public one → 400 clone_address_refused", async () => {
    await refused(
      dee,
      clone("Private answer", "https://codeberg.org/acme/site"),
      400,
      "clone_address_refused",
    );
    await refused(
      dee,
      clone("Mixed answers", "https://bitbucket.org/acme/site"),
      400,
      "clone_address_refused",
    );
  });

  it("a URL with credentials never gets in (refused by the request shape, never stored)", async () => {
    const before = await commandCount();
    const res = await create(dee, clone("Token", "https://user:secret-token@github.com/acme/site"));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("secret-token");
    expect(await commandCount()).toBe(before);
  });

  it("the admin's own list decides: git.example.com allowed, github.com no longer", async () => {
    const put = (allowedCloneHosts: string[]) =>
      ok(victor.request("PUT", "/api/v1/work-zone-policy", { allowedCloneHosts }));
    await put(["git.example.com"]);
    try {
      const body = await ok(create(dee, clone("Example app", "https://git.example.com/team/app")), 202);
      expect(body.cloneHost).toBe("git.example.com");
      const cmd = await cloneServer.device.command("project.create");
      expect((cmd.payload.source as { allowedHosts: string[] }).allowedHosts).toEqual(["git.example.com"]);
      cloneServer.device.ack(body.id, false, "clone_failed");
      await settledCreation(body.id);
      await refused(
        dee,
        clone("Back to GitHub", "https://github.com/acme/site"),
        400,
        "clone_host_not_allowed",
      );
    } finally {
      await put(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
    }
  });
});

describe("GET /work-projects/creation-targets (UI-SPEC R1, U-9)", () => {
  it("lists the usable, switched-on servers and the viewer's own computer, never another member's", async () => {
    const targets = await ok(dee.request("GET", "/api/v1/work-projects/creation-targets"));
    expect(WorkProjectCreationTargets.safeParse(targets).success).toBe(true);
    const ids = (targets.devices as Array<{ deviceId: string }>).map((d) => d.deviceId);
    expect(targets.devices).toContainEqual({
      deviceId: server.deviceId,
      name: "Company server",
      hostKind: "service",
      online: true,
      mine: false,
      clone: false,
      folders: false,
      ready: true,
      reason: null,
    });
    expect(targets.devices).toContainEqual({
      deviceId: deeDesktop.deviceId,
      name: "Dee's laptop",
      hostKind: "desktop",
      online: true,
      mine: true,
      clone: false,
      folders: false,
      ready: true,
      reason: null,
    });
    // Mo's desktop is shared with everyone, yet it is Mo's computer; the private box is not usable; the old box is offline.
    expect(ids).not.toContain(moDesktop);
    expect(ids).not.toContain(privateBox);
    expect(ids).not.toContain(oldBox);
    // Servers first.
    expect(ids.indexOf(server.deviceId)).toBeLessThan(ids.indexOf(deeDesktop.deviceId));
    expect(targets.cloneHosts).toEqual(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
  });

  it("leaves out a device switched off for project creation", async () => {
    await su.query("update app.devices set project_create_enabled = false where id = $1", [server.deviceId]);
    try {
      const targets = await ok(dee.request("GET", "/api/v1/work-projects/creation-targets"));
      expect((targets.devices as Array<{ deviceId: string }>).map((d) => d.deviceId)).not.toContain(
        server.deviceId,
      );
    } finally {
      await su.query("update app.devices set project_create_enabled = true where id = $1", [server.deviceId]);
    }
  });

  it("OCW-006: says why a device the person may use is not a target, and never names one they may not use", async () => {
    const gaps = () =>
      stack.built.core.db.withTenant({ organizationId: orgA, userId: deeId }, (tx) =>
        creationGaps(tx, createPermissionService(stack.built.core), deeId),
      );
    const reasonOf = (list: Awaited<ReturnType<typeof gaps>>, name: string) =>
      list.find((g) => g.name === name)?.reason;
    // Mo's laptop is shared with Dee, yet it is Mo's computer; the old box never connected; the private box is not
    // Dee's to use (never listed, not even by name).
    let list = await gaps();
    expect(reasonOf(list, "Mo's laptop")).toBe("not_your_computer");
    expect(reasonOf(list, "Old box")).toBe("offline");
    expect(list.map((g) => g.name)).not.toContain("Private box");
    // Usable targets are never gaps.
    expect(list.map((g) => g.name)).not.toContain("Company server");
    expect(list.map((g) => g.name)).not.toContain("Dee's laptop");
    const set = (sql: string) => su.query(`update app.devices set ${sql} where id = $1`, [server.deviceId]);
    const restore =
      "project_create_enabled = true, project_root_configured = true, project_create_version = 1";
    try {
      await set("project_create_enabled = false");
      expect(reasonOf(await gaps(), "Company server")).toBe("creation_off");
      await set("project_create_enabled = true, project_root_configured = false");
      expect(reasonOf(await gaps(), "Company server")).toBe("no_projects_folder");
      await set("project_root_configured = true, project_create_version = null");
      list = await gaps();
      expect(reasonOf(list, "Company server")).toBe("update_needed");
      expect(list.find((g) => g.name === "Company server")).toEqual({
        name: "Company server",
        hostKind: "service",
        reason: "update_needed",
      });
    } finally {
      await set(restore);
    }
  });

  it("lists the organization's own allowed Git sites when it set them", async () => {
    await su.query(
      `insert into app.work_zone_policies (organization_id, allowed_clone_hosts) values ($1, '{git.example.test}')
         on conflict (organization_id) do update set allowed_clone_hosts = excluded.allowed_clone_hosts`,
      [orgA],
    );
    const targets = await ok(dee.request("GET", "/api/v1/work-projects/creation-targets"));
    expect(targets.cloneHosts).toEqual(["git.example.test"]);
  });
});
