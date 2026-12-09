import { randomUUID } from "node:crypto";
import { WorkProjectCreation, WorkProjectCreationTargets } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice, sleep } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.22-07 (D-04, D-07, D-08, D-16, D-21; WZE-01): a member's request becomes a linked, listed team project only
 * once the device reports the folder it created under its managed root. Organization A: Víctor (admin), Dee and Mo
 * (developers, direct members of team Web under department Engineering). Devices: Víctor's "Company server" (service,
 * shared with everyone, announces project creation with a root), his "Private box" (service, not shared), his "Old box"
 * (paired, never connected), Mo's desktop (shared with everyone) and Dee's own desktop.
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
): Promise<{ deviceId: string; device: FakeDevice }> {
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

beforeAll(async () => {
  stack = await startTestStack();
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
  async function refused(as: TestClient, body: Record<string, unknown>, status: number, code: string) {
    const before = await commandCount();
    const creations = Number(
      (await su.query("select count(*)::int as n from app.work_project_creations")).rows[0].n,
    );
    const error = await fails(create(as, body), status);
    expect(error.code).toBe(code);
    expect(await commandCount()).toBe(before);
    expect(
      Number((await su.query("select count(*)::int as n from app.work_project_creations")).rows[0].n),
    ).toBe(creations);
    expect(await projectUnits(body.name as string)).toBe(0);
    return error;
  }

  it("a project unit as the parent", async () => {
    const projectId = (await su.query("select id from app.org_units where kind = 'project' limit 1")).rows[0]
      .id as string;
    await refused(dee, request("Under a project", { parentId: projectId }), 400, "parent_invalid");
  });

  it("an unknown parent", async () => {
    await refused(dee, request("Nowhere", { parentId: randomUUID() }), 400, "parent_invalid");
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

  it("an unknown device", async () => {
    await refused(dee, request("Ghost", { deviceId: randomUUID() }), 403, "device_not_usable");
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

  it("a copy from Git (until clone ships)", async () => {
    await refused(
      dee,
      request("Copied", { source: { kind: "clone", url: "https://github.com/acme/site" } }),
      400,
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

  it("maps device text that is not a known code to create_failed, never storing it", async () => {
    const pending = await ok(create(dee, request("Winter fair")), 202);
    const cmd = await server.device.command("project.create");
    server.device.ack(cmd.id, false, "invalid command frame");
    await eventually(async () => (await creationRow(pending.id)).state === "failed");
    expect((await creationRow(pending.id)).error_code).toBe("create_failed");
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
    });
    expect(targets.devices).toContainEqual({
      deviceId: deeDesktop.deviceId,
      name: "Dee's laptop",
      hostKind: "desktop",
      online: true,
      mine: true,
      clone: false,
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
