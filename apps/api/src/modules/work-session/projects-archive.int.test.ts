import { randomUUID } from "node:crypto";
import { WorkProjectDetail } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { grantWorkHost, invite, pairDevice, startSession } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import type { WorkSessionService } from "./service";
import { createWorkSession, type WorkSessionStartDeps } from "./start";

/**
 * Phase 07.22 (D-17, Pattern 7; WZE-04): a lead archives a team project. Archived = hidden from the lists (the Projects
 * index and sidebar, the New session folder list), no new session and no new folder, its sessions still readable,
 * nothing deleted or unlinked; reversible by the same people; audited.
 *
 * Organization A: Víctor (admin) owns the shared "Team box" (folders `app`, linked to the project, and `extra`,
 * personal). Ops (department) › Field (team) › Atlas (project). Lea (lead role) leads Field and is not in Atlas; Cy
 * (standard) created Atlas and belongs to it; Mia (standard) is a member of Atlas. Organization B: Eve (admin).
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let lea: TestClient;
let cy: TestClient;
let mia: TestClient;
let eve: TestClient;
let orgA = "";
let leaId = "";
let miaId = "";
let field = "";
let atlas = "";
let box: FakeDevice;
let boxId = "";
let appFolder = "";
let extraFolder = "";
let before = "";
let deps: WorkSessionStartDeps;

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

const audits = async (action: string, resourceId: string) =>
  (
    await su.query(
      "select user_id, metadata from app.audit_events where action = $1 and resource_id = $2 order by occurred_at",
      [action, resourceId],
    )
  ).rows as Array<{ user_id: string; metadata: Record<string, unknown> }>;

const projectEvents = async () =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'work_project.updated' order by seq",
      [`org:${orgA}`],
    )
  ).rows.map((r) => r.payload as { unitId: string });

/** Rows an archive must never touch (T-07.22-14-03). */
const snapshot = async () =>
  JSON.stringify(
    (
      await su.query(
        `select (select count(*) from app.org_units where organization_id = $1) as units,
                (select json_agg(r order by r.project_id) from app.work_project_repos r where organization_id = $1) as repos,
                (select json_agg(t order by t.team_unit_id) from app.work_project_teams t where organization_id = $1) as teams,
                (select json_agg(m order by m.user_id) from app.unit_memberships m where unit_id = $2) as members,
                (select count(*) from app.projects where organization_id = $1 and removed_at is null) as folders`,
        [orgA, atlas],
      )
    ).rows[0],
  );

const indexIds = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/work-projects"))).teamProjects as Array<{ id: string }>).map(
    (p) => p.id,
  );
const folderNames = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/projects"))).projects as Array<{ name: string }>).map((p) => p.name);
const detail = async (as: TestClient) =>
  (await ok(as.request("GET", `/api/v1/work-projects/${atlas}`))) as {
    archived?: { at: string; byUserId: string; byName: string } | null;
    viewerCan: { archive?: boolean };
    repos: Array<{ projectId: string }>;
  };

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
  const victorId = (await ok(victor.request("GET", "/api/v1/me"))).user.id as string;
  ({ client: lea, userId: leaId } = await invite(stack, victor, "lea@example.test", "Lea Lead", "lead"));
  const { client: cyClient, userId: cyId } = await invite(stack, victor, "cy@example.test", "Cy", "standard");
  cy = cyClient;
  ({ client: mia, userId: miaId } = await invite(stack, victor, "mia@example.test", "Mia", "standard"));
  const { client: eveClient, userId: eveId } = await invite(
    stack,
    victor,
    "eve@example.test",
    "Eve",
    "developer",
  );
  eve = eveClient;
  await moveToOrgB(eveId);

  const ops = (
    await ok(victor.request("POST", "/api/v1/units", { kind: "department", name: "Ops", parentId: null }))
  ).id as string;
  field = (await ok(victor.request("POST", "/api/v1/units", { kind: "team", name: "Field", parentId: ops })))
    .id as string;
  await ok(victor.request("POST", `/api/v1/units/${field}/members`, { userId: leaId, role: "lead" }));
  await ok(victor.request("POST", `/api/v1/units/${field}/members`, { userId: cyId }));
  // Atlas: created by Cy (the row names her, as the creation flow records it), the admin outside it.
  atlas = (await ok(victor.request("POST", "/api/v1/work-projects", { name: "Atlas", parentId: field })))
    .id as string;
  await su.query("update app.org_units set created_by = $2 where id = $1", [atlas, cyId]);
  await ok(victor.request("POST", `/api/v1/units/${atlas}/members`, { userId: cyId }));
  await ok(victor.request("POST", `/api/v1/units/${atlas}/members`, { userId: miaId }));
  await ok(victor.request("DELETE", `/api/v1/units/${atlas}/members/${victorId}`));

  // The admin's shared box: `app` goes to Atlas, `extra` stays personal.
  const paired = await pairDevice(stack, victor, "Team box");
  boxId = paired.deviceId;
  box = await FakeDevice.connect(stack.baseUrl, paired.token);
  box.send({
    type: "projects.sync",
    projects: ["app", "extra"].map((r) => ({ localId: r, name: r, gitRemote: null, defaultBranch: "main" })),
  });
  await box.next((f) => f.type === "projects.ack");
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id = $1", [boxId])).rows[0]?.status === "online",
  );
  const folders = (await su.query("select id, name from app.projects where device_id = $1", [boxId])).rows;
  appFolder = folders.find((f) => f.name === "app").id as string;
  extraFolder = folders.find((f) => f.name === "extra").id as string;
  await ok(victor.request("PATCH", `/api/v1/devices/${boxId}`, { shared: true }));
  await ok(victor.request("POST", `/api/v1/work-projects/${atlas}/repos`, { projectId: appFolder }));

  for (const projectId of [appFolder, extraFolder]) {
    await grantWorkHost(stack, victor, {
      deviceId: boxId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
  }
  const { core, deviceHub } = stack.built;
  deps = {
    core,
    perms: createPermissionService(core),
    svc: deviceHub.sessionHandler as WorkSessionService,
    hub: deviceHub,
  };
}, 180_000);

afterAll(async () => {
  await box?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("archiving a team project (D-17)", () => {
  let earlier = "";

  it("before: Atlas is listed, its folder is offered and Mia starts a session there", async () => {
    expect(await indexIds(mia)).toEqual([atlas]);
    expect(await folderNames(mia)).toEqual(["app", "extra"]);
    earlier = await startSession(mia, box, appFolder, { title: "Map the routes" });
    const page = await detail(mia);
    expect(page.archived).toBeNull();
    expect(page.viewerCan.archive).toBe(false);
    expect((await detail(lea)).viewerCan.archive).toBe(true);
    before = await snapshot();
  });

  it("only people who manage the project archive it: not its creator, a member or another organization", async () => {
    // A7: the creator manages its people (D-15) but archiving is the leads' and admins' (`work_project.manage`).
    expect((await fails(cy.request("POST", `/api/v1/work-projects/${atlas}/archive`), 403)).code).toBe(
      "forbidden",
    );
    expect((await fails(mia.request("POST", `/api/v1/work-projects/${atlas}/archive`), 403)).code).toBe(
      "forbidden",
    );
    const unknown = await fails(eve.request("GET", `/api/v1/work-projects/${randomUUID()}`), 404);
    for (const action of ["archive", "restore"]) {
      expect(await fails(eve.request("POST", `/api/v1/work-projects/${atlas}/${action}`), 404)).toEqual(
        unknown,
      );
      await fails(mia.request("POST", `/api/v1/work-projects/${randomUUID()}/${action}`), 404);
    }
    expect(await fails(eve.request("GET", `/api/v1/work-projects/${atlas}`), 404)).toEqual(unknown);
    await fails(eve.request("POST", `/api/v1/work-projects/${atlas}/teams`, { unitId: field }), 404);
    expect(await audits("work_project.archived", atlas)).toEqual([]);
    expect(await snapshot()).toBe(before);
  });

  it("the parent's lead archives it: audited, announced, shown on its page with who did it", async () => {
    const events = (await projectEvents()).length;
    const archived = await ok(lea.request("POST", `/api/v1/work-projects/${atlas}/archive`));
    expect(WorkProjectDetail.safeParse(archived).success).toBe(true);
    expect(archived.archived).toMatchObject({ byUserId: leaId, byName: "Lea Lead" });
    expect(Number.isNaN(Date.parse(archived.archived.at))).toBe(false);
    expect(archived.viewerCan.archive).toBe(true);
    expect(await audits("work_project.archived", atlas)).toEqual([
      { user_id: leaId, metadata: { unitId: atlas } },
    ]);
    expect((await projectEvents()).slice(events)).toEqual([{ unitId: atlas }]);

    // Its page still opens for its members, who see the archive but may not undo it.
    const page = await detail(mia);
    expect(page.archived).toMatchObject({ byUserId: leaId, byName: "Lea Lead" });
    expect(page.viewerCan.archive).toBe(false);
    // Archiving again changes nothing and records nothing.
    await ok(lea.request("POST", `/api/v1/work-projects/${atlas}/archive`));
    expect(await audits("work_project.archived", atlas)).toHaveLength(1);
  });

  it("it leaves the Projects index and the New session folder list, for everyone", async () => {
    for (const as of [mia, cy, lea, victor]) expect(await indexIds(as)).not.toContain(atlas);
    expect(await folderNames(mia)).toEqual(["extra"]);
    expect(await folderNames(victor)).toEqual(["extra"]);
  });

  it("no new session on its folder, for a person or a bot's sponsor, before anything reaches the device", async () => {
    const commands = Number(
      (await su.query("select count(*) from app.device_commands where device_id = $1", [boxId])).rows[0]
        .count,
    );
    const refused = await fails(
      mia.request("POST", "/api/v1/work-sessions", { projectId: appFolder, prompt: "One more thing" }),
      409,
    );
    expect(refused.code).toBe("project_archived");
    // The one start function, as a bot's start runs it for its sponsor (07.16 PD-03), refuses the same way.
    const asBot = await stack.built.core.db.withTenant({ organizationId: orgA, userId: miaId }, (tx) =>
      createWorkSession(
        tx,
        deps,
        { userId: miaId, organizationId: orgA, clientKind: null },
        { projectId: appFolder, deviceId: boxId, runtime: "claude-code", prompt: "Bot work" },
        {
          agent: {
            layer: {
              agentId: randomUUID(),
              maxMode: "default",
              allowFullAccess: false,
              tainted: false,
              isolated: false,
              models: [],
              efforts: [],
              contextWindows: [],
              fastMode: "off",
            },
          },
        },
      ),
    );
    expect(asBot).toMatchObject({ ok: false, code: "project_archived" });
    expect(
      Number(
        (await su.query("select count(*) from app.device_commands where device_id = $1", [boxId])).rows[0]
          .count,
      ),
    ).toBe(commands);
    // A personal folder on the same device is unaffected.
    expect(
      (await mia.request("POST", "/api/v1/work-sessions", { projectId: extraFolder, prompt: "Elsewhere" }))
        .status,
    ).toBe(200);
  });

  it("no new folder is linked to it", async () => {
    expect(
      (
        await fails(
          victor.request("POST", `/api/v1/work-projects/${atlas}/repos`, { projectId: extraFolder }),
          409,
        )
      ).code,
    ).toBe("project_archived");
    expect((await detail(victor)).repos.map((r) => r.projectId)).toEqual([appFolder]);
  });

  it("its sessions stay readable and nothing was deleted or unlinked (T-07.22-14-03)", async () => {
    const read = await ok(mia.request("GET", `/api/v1/work-sessions/${earlier}`));
    expect(read.session.id).toBe(earlier);
    expect((read.events as unknown[]).length).toBeGreaterThan(0);
    expect(await snapshot()).toBe(before);
  });

  it("only its managers restore it; it is listed and takes sessions again", async () => {
    expect((await fails(mia.request("POST", `/api/v1/work-projects/${atlas}/restore`), 403)).code).toBe(
      "forbidden",
    );
    expect((await fails(cy.request("POST", `/api/v1/work-projects/${atlas}/restore`), 403)).code).toBe(
      "forbidden",
    );
    const restored = await ok(lea.request("POST", `/api/v1/work-projects/${atlas}/restore`));
    expect(restored.archived).toBeNull();
    expect(await audits("work_project.restored", atlas)).toEqual([
      { user_id: leaId, metadata: { unitId: atlas } },
    ]);
    await ok(lea.request("POST", `/api/v1/work-projects/${atlas}/restore`));
    expect(await audits("work_project.restored", atlas)).toHaveLength(1);
    expect(await indexIds(mia)).toEqual([atlas]);
    expect(await folderNames(mia)).toEqual(["app", "extra"]);
    await startSession(mia, box, appFolder, { title: "Back to it" });
    // An admin archives and restores too.
    await ok(victor.request("POST", `/api/v1/work-projects/${atlas}/archive`));
    await ok(victor.request("POST", `/api/v1/work-projects/${atlas}/restore`));
    expect(await snapshot()).toBe(before);
  });
});
