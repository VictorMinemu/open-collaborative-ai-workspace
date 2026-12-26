import { randomUUID } from "node:crypto";
import { WorkProjectDetail } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { invite, pairDevice } from "../../testing-workzone";

/**
 * Phase 07.9-04 (D-01, D-02, D-03, D-10, D-13; ADR-0024): team projects as Control Plane entities. Organization A:
 * Víctor (admin), Lena (lead role, leads team Web), Dana (developer, member of Web), Oscar (developer, in no unit),
 * Otto (lead role, leads team Mobile); Engineering (department) › Web, Mobile (teams). Organization B: Eve (admin).
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let lena: TestClient;
let dana: TestClient;
let oscar: TestClient;
let otto: TestClient;
let eve: TestClient;
let orgA = "";
let lenaId = "";
let ottoId = "";
let danaId = "";
let engineering = "";
let web = "";
let mobile = "";
let portal = "";
let platform = "";
let eveUnit = "";

interface PairedDevice {
  deviceId: string;
  device: FakeDevice;
  /** Repository ids by name. */
  repo: Record<string, string>;
}
let lenaMac: PairedDevice;
let danaPc: PairedDevice;
let eveBox: PairedDevice;
const devicesToClose: FakeDevice[] = [];

/** Pair a device for `owner`, connect it and announce `repos` (names double as local ids). */
async function deviceWith(owner: TestClient, name: string, repos: string[]): Promise<PairedDevice> {
  const { deviceId, token } = await pairDevice(stack, owner, name);
  const device = await FakeDevice.connect(stack.baseUrl, token);
  devicesToClose.push(device);
  device.send({
    type: "projects.sync",
    projects: repos.map((r) => ({ localId: r, name: r, gitRemote: null, defaultBranch: "main" })),
  });
  await device.next((f) => f.type === "projects.ack");
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id = $1", [deviceId])).rows[0]?.status ===
      "online",
  );
  const rows = (await su.query("select id, name from app.projects where device_id = $1", [deviceId])).rows;
  return { deviceId, device, repo: Object.fromEntries(rows.map((r) => [r.name as string, r.id as string])) };
}

type Res = { status: number; body: Record<string, unknown> | null };

async function ok(res: Promise<Res>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return r.body as Record<string, any>;
}

/** The error of a failed request, asserting its status. */
async function fails(res: Promise<Res>, status: number) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return (r.body as { error: { code: string; message: string; details?: unknown } }).error;
}

const audits = async (action: string, resourceId?: string) =>
  (
    await su.query(
      "select resource_id, metadata from app.audit_events where action = $1 and ($2::uuid is null or resource_id = $2::text) order by occurred_at",
      [action, resourceId ?? null],
    )
  ).rows as Array<{ resource_id: string; metadata: Record<string, unknown> }>;

const orgEvents = async (type: string) =>
  (
    await su.query("select payload from app.stream_events where stream_id = $1 and type = $2 order by seq", [
      `org:${orgA}`,
      type,
    ])
  ).rows.map((r) => r.payload as Record<string, unknown>);

const unit = async (kind: string, name: string, parentId: string | null) =>
  (await ok(victor.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;

/** Organization B: Eve leaves A and becomes the admin of her own organization (as the 07.5 matrix does). */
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
  return orgB;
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
  ({ client: lena, userId: lenaId } = await invite(stack, victor, "lena@example.test", "Lena Lead", "lead"));
  const { client: danaClient, userId: danaUserId } = await invite(
    stack,
    victor,
    "dana@example.test",
    "Dana Dev",
    "developer",
  );
  dana = danaClient;
  danaId = danaUserId;
  ({ client: oscar } = await invite(stack, victor, "oscar@example.test", "Oscar Out", "developer"));
  const { client: ottoClient, userId: ottoUserId } = await invite(
    stack,
    victor,
    "otto@example.test",
    "Otto Other",
    "lead",
  );
  otto = ottoClient;
  ottoId = ottoUserId;
  const { client: eveClient, userId: eveId } = await invite(
    stack,
    victor,
    "eve@example.test",
    "Eve",
    "developer",
  );
  eve = eveClient;
  await moveToOrgB(eveId);

  engineering = await unit("department", "Engineering", null);
  web = await unit("team", "Web", engineering);
  mobile = await unit("team", "Mobile", engineering);
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: lenaId, role: "lead" }));
  await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: danaId }));
  await ok(victor.request("POST", `/api/v1/units/${mobile}/members`, { userId: ottoId, role: "lead" }));
});

afterAll(async () => {
  for (const d of devicesToClose) await d.close();
  await su?.end();
  await stack?.stop();
});

describe("a parent lead creates a team project (D-01, D-10, D-13)", () => {
  it("creates it under the team, becomes its lead, and both are audited with the unit event", async () => {
    const created = await ok(
      lena.request("POST", "/api/v1/work-projects", { name: "  Customer portal ", parentId: web }),
    );
    expect(WorkProjectDetail.safeParse(created).success).toBe(true);
    portal = created.id;
    expect(created).toMatchObject({
      name: "Customer portal",
      parentId: web,
      trail: ["Engineering", "Web"],
      defaultVisibility: "project",
      access: { count: 1, people: [{ userId: lenaId, name: "Lena Lead" }] },
      teams: [],
      repos: [],
      viewerCan: { manage: true, assignTeams: true, members: true },
    });

    const row = (await su.query("select kind, parent_id, path from app.org_units where id = $1", [portal]))
      .rows[0];
    expect(row).toEqual({ kind: "project", parent_id: web, path: [engineering, web, portal] });
    const membership = (
      await su.query("select user_id, role from app.unit_memberships where unit_id = $1", [portal])
    ).rows;
    expect(membership).toEqual([{ user_id: lenaId, role: "lead" }]);

    // The existing unit.created action (the one creation path) and the auto-lead, ids only for the membership.
    expect((await audits("unit.created", portal)).map((a) => a.metadata)).toEqual([
      { name: "Customer portal", kind: "project", parentId: web },
    ]);
    expect((await audits("unit_membership.added", portal)).map((a) => a.metadata)).toEqual([
      { unitId: portal, userId: lenaId, role: "lead" },
    ]);
    expect(await orgEvents("units.updated")).toContainEqual({ unitId: portal, action: "created" });
  });

  it("only people with project access open it; everyone else gets the unknown-id 404", async () => {
    const mine = await ok(lena.request("GET", `/api/v1/work-projects/${portal}`));
    expect(mine.access.count).toBeGreaterThanOrEqual(1);
    expect(mine.viewerCan.open).toBe(true);
    const admin = await ok(victor.request("GET", `/api/v1/work-projects/${portal}`));
    expect(admin).toMatchObject({
      id: portal,
      viewerCan: { manage: true, assignTeams: true, members: true, open: true },
    });

    const unknown = await fails(oscar.request("GET", `/api/v1/work-projects/${randomUUID()}`), 404);
    for (const outsider of [oscar, dana, otto]) {
      expect(await fails(outsider.request("GET", `/api/v1/work-projects/${portal}`), 404)).toEqual(unknown);
    }
    // A unit that is not a project answers the same.
    expect(await fails(victor.request("GET", `/api/v1/work-projects/${web}`), 404)).toEqual(unknown);
    expect(await fails(eve.request("GET", `/api/v1/work-projects/${portal}`), 404)).toEqual(unknown);
  });

  it("refuses another team's lead, a plain member, a project parent and the top level", async () => {
    expect(
      (await fails(lena.request("POST", "/api/v1/work-projects", { name: "X", parentId: mobile }), 403)).code,
    ).toBe("forbidden");
    expect(
      (await fails(otto.request("POST", "/api/v1/work-projects", { name: "X", parentId: web }), 403)).code,
    ).toBe("forbidden");
    expect(
      (await fails(dana.request("POST", "/api/v1/work-projects", { name: "X", parentId: web }), 403)).code,
    ).toBe("forbidden");
    expect(
      (await fails(lena.request("POST", "/api/v1/work-projects", { name: "Nested", parentId: portal }), 400))
        .code,
    ).toBe("invalid_parent_kind");
    await fails(lena.request("POST", "/api/v1/work-projects", { name: "Top" }), 400);
    await fails(lena.request("POST", "/api/v1/work-projects", { name: "Top", parentId: null }), 400);
    await fails(lena.request("POST", "/api/v1/work-projects", { name: "", parentId: web }), 400);
    await fails(lena.request("POST", "/api/v1/work-projects", { name: "X", parentId: web, extra: 1 }), 400);
    // A sibling name is taken like any unit's.
    expect(
      (
        await fails(
          lena.request("POST", "/api/v1/work-projects", { name: "customer portal", parentId: web }),
          409,
        )
      ).code,
    ).toBe("unit_name_taken");
    // Org B's admin never reaches A's units.
    expect(
      (await fails(eve.request("POST", "/api/v1/work-projects", { name: "X", parentId: web }), 404)).code,
    ).toBe("unit_not_found");
  });

  it("an admin creates under a department and becomes its lead too", async () => {
    const created = await ok(
      victor.request("POST", "/api/v1/work-projects", { name: "Platform", parentId: engineering }),
    );
    expect(created).toMatchObject({ parentId: engineering, trail: ["Engineering"], access: { count: 1 } });
    platform = created.id;
    const roles = (await su.query("select role from app.unit_memberships where unit_id = $1", [created.id]))
      .rows;
    expect(roles).toEqual([{ role: "lead" }]);
  });

  it("a creator whose role cannot lead (a delegated allow rule) joins as a member, never as a lead", async () => {
    const rule = await ok(
      victor.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: web,
        subjectKind: "user",
        subjectId: danaId,
        permission: "work_project.manage",
        effect: "allow",
      }),
    );
    try {
      const created = await ok(
        dana.request("POST", "/api/v1/work-projects", { name: "Sketch", parentId: web }),
      );
      const roles = (
        await su.query("select user_id, role from app.unit_memberships where unit_id = $1", [created.id])
      ).rows;
      expect(roles).toEqual([{ user_id: danaId, role: "member" }]);
      expect((await audits("unit_membership.added", created.id)).map((a) => a.metadata)).toEqual([
        { unitId: created.id, userId: danaId, role: "member" },
      ]);
      await ok(victor.request("DELETE", `/api/v1/units/${created.id}`));
    } finally {
      await ok(victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
    }
  });
});

describe("teams, repositories and the default (D-01, D-03, D-10, UI-SPEC U-7)", () => {
  let billing = "";

  beforeAll(async () => {
    lenaMac = await deviceWith(lena, "Lena's Mac", ["web-app", "docs"]);
    danaPc = await deviceWith(dana, "Dana's PC", ["api"]);
    eveBox = await deviceWith(eve, "Eve's box", ["evil"]);
    eveUnit = (
      await ok(eve.request("POST", "/api/v1/units", { kind: "department", name: "Ops", parentId: null }))
    ).id;
    // Otto leads the project itself (not its parent): an admin appoints him.
    await ok(victor.request("POST", `/api/v1/units/${portal}/members`, { userId: ottoId, role: "lead" }));
  });

  it("an admin assigns a team and a department; their members get access and the counts follow", async () => {
    const before = (await audits("work_project.team_assigned")).length;
    // D-14: Lena leads the portal's parent (Web), but neither Mobile nor Engineering: she may assign neither.
    for (const unitId of [mobile, engineering]) {
      expect(
        (await fails(lena.request("POST", `/api/v1/work-projects/${portal}/teams`, { unitId }), 403)).code,
      ).toBe("forbidden");
    }
    await ok(victor.request("POST", `/api/v1/work-projects/${portal}/teams`, { unitId: mobile }));
    const detail = await ok(
      victor.request("POST", `/api/v1/work-projects/${portal}/teams`, { unitId: engineering }),
    );
    expect(detail.teams).toEqual([
      // Engineering's teams: Lena and Dana (Web), Otto (Mobile). D-14 (07.9-12): never the members of a project nested
      // under it, so neither Víctor (who leads the Platform project) nor anyone through the portal itself.
      { id: engineering, name: "Engineering", kind: "department", memberCount: 3 },
      { id: mobile, name: "Mobile", kind: "team", memberCount: 1 },
    ]);
    // Lena and Otto (leads) and Dana (through Engineering's Web team). D-14 (07.9-12): Víctor's only membership under
    // Engineering is the Platform project, and an assigned team never reaches a project nested under it (nor his role).
    expect(detail.access.count).toBe(3);
    expect(await audits("work_project.team_assigned", portal)).toHaveLength(before + 2);
    expect((await audits("work_project.team_assigned", portal)).map((a) => a.metadata)).toEqual([
      { teamId: mobile },
      { teamId: engineering },
    ]);
    // Dana now opens the project through the department.
    await ok(dana.request("GET", `/api/v1/work-projects/${portal}`));
  });

  it("refuses the project itself, another project, an assigned team, org B's unit and a project lead alone", async () => {
    const assign = (as: TestClient, unitId: string) =>
      as.request("POST", `/api/v1/work-projects/${portal}/teams`, { unitId });
    expect((await fails(assign(lena, portal), 400)).code).toBe("invalid_team_kind");
    expect((await fails(assign(victor, platform), 400)).code).toBe("invalid_team_kind");
    expect((await fails(assign(victor, mobile), 409)).code).toBe("team_already_assigned");
    expect((await fails(assign(lena, eveUnit), 404)).code).toBe("unit_not_found");
    expect((await fails(assign(lena, randomUUID()), 404)).code).toBe("unit_not_found");
    // Otto leads the project, not its parent: he opens it (403, not 404) but assigns nothing.
    expect((await fails(assign(otto, web), 403)).code).toBe("forbidden");
    expect(
      (await fails(otto.request("DELETE", `/api/v1/work-projects/${portal}/teams/${mobile}`), 403)).code,
    ).toBe("forbidden");
    // Oscar cannot open it: the refusal is the unknown-id 404.
    expect((await fails(assign(oscar, web), 404)).code).toBe("not_found");
  });

  it("lists assignable teams and departments, never projects or assigned units, filtered by name", async () => {
    const all = await ok(lena.request("GET", `/api/v1/work-projects/${portal}/assignable-teams`));
    expect(all.teams.map((t: { name: string }) => t.name)).toEqual(["Web"]);
    const none = await ok(lena.request("GET", `/api/v1/work-projects/${portal}/assignable-teams?q=mob`));
    expect(none.teams).toEqual([]);
    const byName = await ok(lena.request("GET", `/api/v1/work-projects/${portal}/assignable-teams?q=WE`));
    // Web's people: Lena and Dana. D-14 (07.9-12): not Otto, whose membership under Web is the portal project.
    expect(byName.teams).toEqual([{ id: web, name: "Web", kind: "team", memberCount: 2 }]);
    // Wildcards are plain text.
    expect(
      (await ok(lena.request("GET", `/api/v1/work-projects/${portal}/assignable-teams?q=%25`))).teams,
    ).toEqual([]);
    await fails(otto.request("GET", `/api/v1/work-projects/${portal}/assignable-teams`), 403);
  });

  it("removes an assigned team (audited) and refuses one that is not assigned", async () => {
    const detail = await ok(lena.request("DELETE", `/api/v1/work-projects/${portal}/teams/${mobile}`));
    expect(detail.teams.map((t: { id: string }) => t.id)).toEqual([engineering]);
    expect((await audits("work_project.team_removed", portal)).map((a) => a.metadata)).toEqual([
      { teamId: mobile },
    ]);
    expect(
      (await fails(lena.request("DELETE", `/api/v1/work-projects/${portal}/teams/${mobile}`), 404)).code,
    ).toBe("team_not_assigned");
  });

  it("a project lead who can use the device links its repository; without device.use the link is refused", async () => {
    const linked = await ok(
      lena.request("POST", `/api/v1/work-projects/${portal}/repos`, { projectId: lenaMac.repo["web-app"] }),
    );
    expect(linked.repos).toEqual([
      {
        projectId: lenaMac.repo["web-app"],
        name: "web-app",
        deviceId: lenaMac.deviceId,
        deviceName: "Lena's Mac",
        deviceOnline: true,
        branch: "main",
        available: true,
      },
    ]);
    expect((await audits("work_project.repo_linked", portal)).map((a) => a.metadata)).toEqual([
      { projectId: lenaMac.repo["web-app"], deviceId: lenaMac.deviceId },
    ]);
    const link = (repo: string, as: TestClient = lena, unitId = portal) =>
      as.request("POST", `/api/v1/work-projects/${unitId}/repos`, { projectId: repo });
    // Lena manages the project but cannot use Dana's PC; an admin cannot either (device.use is relation-only).
    expect((await fails(link(danaPc.repo.api!), 403)).details).toMatchObject({ permission: "device.use" });
    expect((await fails(link(danaPc.repo.api!, victor), 403)).details).toMatchObject({
      permission: "device.use",
    });
    // One team project per repository.
    billing = (await ok(lena.request("POST", "/api/v1/work-projects", { name: "Billing", parentId: web })))
      .id;
    expect((await fails(link(lenaMac.repo["web-app"]!, lena, billing), 409)).code).toBe(
      "repo_already_linked",
    );
    expect((await fails(link(lenaMac.repo["web-app"]!), 409)).code).toBe("repo_already_linked");
    // Org B's repository is not found; a plain member manages nothing.
    expect((await fails(link(eveBox.repo.evil!), 404)).code).toBe("project_not_found");
    expect((await fails(link(lenaMac.repo.docs!, dana), 403)).code).toBe("forbidden");
  });

  it("lists linkable repositories on the devices the caller can use, naming the project of a linked one", async () => {
    const mine = await ok(lena.request("GET", `/api/v1/work-projects/${billing}/linkable-repos`));
    expect(mine.devices).toEqual([
      {
        deviceId: lenaMac.deviceId,
        deviceName: "Lena's Mac",
        deviceOnline: true,
        repos: [
          { projectId: lenaMac.repo.docs, name: "docs", linkedTo: null },
          {
            projectId: lenaMac.repo["web-app"],
            name: "web-app",
            linkedTo: { id: portal, name: "Customer portal" },
          },
        ],
      },
    ]);
    // Otto manages the portal but uses no device: nothing to link.
    expect((await ok(otto.request("GET", `/api/v1/work-projects/${portal}/linkable-repos`))).devices).toEqual(
      [],
    );
    await fails(dana.request("GET", `/api/v1/work-projects/${portal}/linkable-repos`), 403);
  });

  it("the unlink impact is the server's count of the repository's sessions; unlinking is audited with it", async () => {
    const ws = await ok(
      lena.request("POST", "/api/v1/work-sessions", { projectId: lenaMac.repo["web-app"] }),
    );
    expect(ws.id).toBeTruthy();
    const path = `/api/v1/work-projects/${portal}/repos/${lenaMac.repo["web-app"]}`;
    expect(await ok(lena.request("GET", `${path}/impact`))).toEqual({ sessions: 1 });
    // A manager who uses no device gets the same count.
    expect(await ok(otto.request("GET", `${path}/impact`))).toEqual({ sessions: 1 });
    await fails(dana.request("GET", `${path}/impact`), 403);
    await fails(dana.request("DELETE", path), 403);
    expect(
      (
        await fails(
          lena.request("GET", `/api/v1/work-projects/${billing}/repos/${lenaMac.repo["web-app"]}/impact`),
          404,
        )
      ).code,
    ).toBe("repo_not_linked");

    // Otto unlinks without using the device: unlinking only narrows (the must-have names linking only).
    const detail = await ok(otto.request("DELETE", path));
    expect(detail.repos).toEqual([]);
    expect((await audits("work_project.repo_unlinked", portal)).map((a) => a.metadata)).toEqual([
      { projectId: lenaMac.repo["web-app"], deviceId: lenaMac.deviceId, sessions: 1 },
    ]);
    await fails(otto.request("DELETE", path), 404);
    // Linked again for the rest of the suite.
    await ok(
      lena.request("POST", `/api/v1/work-projects/${portal}/repos`, { projectId: lenaMac.repo["web-app"] }),
    );
  });

  it("project leads switch the default (audited once per change); a plain member cannot; absent row = project", async () => {
    expect((await ok(dana.request("GET", `/api/v1/work-projects/${portal}`))).defaultVisibility).toBe(
      "project",
    );
    const patch = (as: TestClient, v: string) =>
      as.request("PATCH", `/api/v1/work-projects/${portal}`, { defaultVisibility: v });
    expect((await ok(patch(otto, "owner"))).defaultVisibility).toBe("owner");
    await ok(patch(otto, "owner"));
    expect((await audits("work_project.default_changed", portal)).map((a) => a.metadata)).toEqual([
      { from: "project", to: "owner" },
    ]);
    expect((await fails(patch(dana, "project"), 403)).code).toBe("forbidden");
    expect((await fails(patch(oscar, "project"), 404)).code).toBe("not_found");
    await fails(patch(otto, "teams"), 400);
    expect((await ok(lena.request("GET", `/api/v1/work-projects/${portal}`))).defaultVisibility).toBe(
      "owner",
    );
    // A lead above the project (Lena leads Web) changes it too.
    expect((await ok(patch(lena, "project"))).defaultVisibility).toBe("project");
  });

  it("07.13.1.1: project leads write the naming rule (audited by length only); everyone who opens the project reads it", async () => {
    const RULE = "Prefix with the module";
    const rows = async () =>
      (
        await su.query(
          "select metadata, row_to_json(a)::text as row from app.audit_events a where action = 'work_project.naming_rule_changed' and resource_id = $1 order by occurred_at",
          [portal],
        )
      ).rows as Array<{ metadata: Record<string, unknown>; row: string }>;
    const stored = async () =>
      (await su.query("select naming_rule from app.work_project_settings where unit_id = $1", [portal]))
        .rows[0]?.naming_rule as string | null | undefined;
    const announced = (await orgEvents("work_project.updated")).length;
    const defaults = (await audits("work_project.default_changed", portal)).length;
    expect((await ok(dana.request("GET", `/api/v1/work-projects/${portal}`))).namingRule).toBeNull();

    const saved = await ok(
      otto.request("PATCH", `/api/v1/work-projects/${portal}`, { namingRule: `  ${RULE} ` }),
    );
    expect(saved.namingRule).toBe(RULE);
    expect(await stored()).toBe(RULE);
    // The lead and a member of an assigned team read it.
    expect((await ok(lena.request("GET", `/api/v1/work-projects/${portal}`))).namingRule).toBe(RULE);
    expect((await ok(dana.request("GET", `/api/v1/work-projects/${portal}`))).namingRule).toBe(RULE);
    const audited = await rows();
    expect(audited.map((a) => a.metadata)).toEqual([{ length: 22 }]);
    expect(audited[0]!.row).not.toContain("Prefix with");
    // The rule-only body never touched the default, and the write was announced once.
    expect((await audits("work_project.default_changed", portal)).length).toBe(defaults);
    expect((await orgEvents("work_project.updated")).length).toBe(announced + 1);

    // The same rule again writes and announces nothing.
    await ok(otto.request("PATCH", `/api/v1/work-projects/${portal}`, { namingRule: RULE }));
    expect(await rows()).toHaveLength(1);
    expect((await orgEvents("work_project.updated")).length).toBe(announced + 1);

    // A plain member cannot change it; an outsider gets the unknown-id 404 without the rule; {} is refused.
    expect(
      (await fails(dana.request("PATCH", `/api/v1/work-projects/${portal}`, { namingRule: "Mine" }), 403))
        .code,
    ).toBe("forbidden");
    for (const res of [
      oscar.request("PATCH", `/api/v1/work-projects/${portal}`, { namingRule: "Mine" }),
      oscar.request("GET", `/api/v1/work-projects/${portal}`),
    ]) {
      const r = await res;
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain("namingRule");
      expect(JSON.stringify(r.body)).not.toContain(RULE);
    }
    const index = JSON.stringify((await ok(oscar.request("GET", "/api/v1/work-projects"))).teamProjects);
    expect(index).not.toContain(RULE);
    await fails(otto.request("PATCH", `/api/v1/work-projects/${portal}`, {}), 400);
    await fails(
      otto.request("PATCH", `/api/v1/work-projects/${portal}`, { namingRule: "x".repeat(601) }),
      400,
    );
    expect(await stored()).toBe(RULE);

    // Both keys in one body: each is decided on its own, announced once.
    const both = await ok(
      otto.request("PATCH", `/api/v1/work-projects/${portal}`, {
        defaultVisibility: "owner",
        namingRule: "   ",
      }),
    );
    expect(both).toMatchObject({ defaultVisibility: "owner", namingRule: null });
    expect(await stored()).toBeNull();
    expect((await rows()).map((a) => a.metadata)).toEqual([{ length: 22 }, { length: 0 }]);
    expect((await audits("work_project.default_changed", portal)).length).toBe(defaults + 1);
    expect((await orgEvents("work_project.updated")).length).toBe(announced + 2);
    await ok(
      otto.request("PATCH", `/api/v1/work-projects/${portal}`, {
        defaultVisibility: "project",
        namingRule: RULE,
      }),
    );
  });

  it("every write announces work_project.updated with the unit id only", async () => {
    const events = await orgEvents("work_project.updated");
    expect(events.length).toBeGreaterThanOrEqual(8);
    for (const e of events) expect(Object.keys(e)).toEqual(["unitId"]);
    expect(new Set(events.map((e) => e.unitId))).toEqual(new Set([portal]));
  });

  it("organization B reaches none of A's projects, teams or repositories, on every route (registry-derived)", async () => {
    const eveProject = (
      await ok(
        eve.request("POST", "/api/v1/work-projects", {
          name: "Evil plan",
          parentId: eveUnit,
        }),
      )
    ).id as string;
    const repo = lenaMac.repo["web-app"]!;
    // 07.22-07: a project creation of organization A (Lena's, on her Mac), invisible to B.
    const aCreation = (
      await su.query(
        `insert into app.work_project_creations (organization_id, requested_by, parent_unit_id, device_id, name, slug, source, expires_at)
           values ($1, $2, $3, $4, 'Secret plan', 'secret-plan', 'empty', now() + interval '1 hour') returning id`,
        [orgA, lenaId, web, lenaMac.deviceId],
      )
    ).rows[0].id as string;
    const snapshot = async () =>
      JSON.stringify(
        (
          await su.query(
            `select (select json_agg(t order by t.project_unit_id, t.team_unit_id) from app.work_project_teams t where organization_id = $1) as teams,
                    (select json_agg(r order by r.project_id) from app.work_project_repos r where organization_id = $1) as repos,
                    (select json_agg(s order by s.unit_id) from app.work_project_settings s where organization_id = $1) as settings,
                    (select count(*) from app.org_units where organization_id = $1) as units,
                    (select json_agg(c order by c.id) from app.work_project_creations c where organization_id = $1) as creations,
                    (select count(*) from app.device_commands where organization_id = $1) as commands`,
            [orgA],
          )
        ).rows[0],
      );
    const before = await snapshot();
    const notFound = async (res: Promise<Res>) => (await fails(res, 404)).code;
    const P = `/api/v1/work-projects/${portal}`;
    const cases: Record<string, () => Promise<unknown>> = {
      "GET /api/v1/work-projects": async () =>
        expect(
          (await ok(eve.request("GET", "/api/v1/work-projects"))).teamProjects.map(
            (p: { id: string }) => p.id,
          ),
        ).toEqual([eveProject]),
      "GET /api/v1/work-projects/parents": async () =>
        expect(
          (await ok(eve.request("GET", "/api/v1/work-projects/parents"))).parents.map(
            (p: { id: string }) => p.id,
          ),
        ).toEqual([eveUnit]),
      "POST /api/v1/work-projects": async () =>
        expect(
          await notFound(eve.request("POST", "/api/v1/work-projects", { name: "X", parentId: web })),
        ).toBe("unit_not_found"),
      "GET /api/v1/work-projects/:unitId": async () => notFound(eve.request("GET", P)),
      "PATCH /api/v1/work-projects/:unitId": async () => {
        await notFound(eve.request("PATCH", P, { defaultVisibility: "owner" }));
        // 07.13.1.1 (D-08): nor A's naming rule, written or read.
        await notFound(eve.request("PATCH", P, { namingRule: "Evil rule" }));
        expect(JSON.stringify((await eve.request("GET", P)).body)).not.toContain("Prefix with the module");
      },
      "GET /api/v1/work-projects/:unitId/assignable-teams": async () =>
        notFound(eve.request("GET", `${P}/assignable-teams`)),
      "POST /api/v1/work-projects/:unitId/teams": async () => {
        await notFound(eve.request("POST", `${P}/teams`, { unitId: eveUnit }));
        // Her own project never takes A's team.
        expect(
          await notFound(eve.request("POST", `/api/v1/work-projects/${eveProject}/teams`, { unitId: web })),
        ).toBe("unit_not_found");
      },
      "DELETE /api/v1/work-projects/:unitId/teams/:teamId": async () =>
        notFound(eve.request("DELETE", `${P}/teams/${engineering}`)),
      "GET /api/v1/work-projects/:unitId/linkable-repos": async () =>
        notFound(eve.request("GET", `${P}/linkable-repos`)),
      "POST /api/v1/work-projects/:unitId/repos": async () => {
        await notFound(eve.request("POST", `${P}/repos`, { projectId: eveBox.repo.evil }));
        expect(
          await notFound(
            eve.request("POST", `/api/v1/work-projects/${eveProject}/repos`, { projectId: repo }),
          ),
        ).toBe("project_not_found");
      },
      // ADR-0132: deleting A's project (the snapshot below proves its unit and folders stayed).
      "DELETE /api/v1/work-projects/:unitId": async () => notFound(eve.request("DELETE", P)),
      "GET /api/v1/work-projects/:unitId/repos/:projectId/impact": async () =>
        notFound(eve.request("GET", `${P}/repos/${repo}/impact`)),
      "DELETE /api/v1/work-projects/:unitId/repos/:projectId": async () =>
        notFound(eve.request("DELETE", `${P}/repos/${repo}`)),
      // 07.22 (D-17): archiving or restoring A's project (the settings snapshot below proves nothing changed).
      "POST /api/v1/work-projects/:unitId/archive": async () => notFound(eve.request("POST", `${P}/archive`)),
      "POST /api/v1/work-projects/:unitId/restore": async () => notFound(eve.request("POST", `${P}/restore`)),
      // 07.22-07 (D-07): creating in A's team or on A's device, reading A's creation or listing A's devices.
      "POST /api/v1/work-projects/creations": async () => {
        const create = (parentId: string, deviceId: string) =>
          eve.request("POST", "/api/v1/work-projects/creations", {
            name: "Evil project",
            parentId,
            deviceId,
            source: { kind: "empty" },
          });
        // 07.22-12: unknown and foreign ids answer the same 404 as POST /work-projects.
        expect(await notFound(create(web, eveBox.deviceId))).toBe("unit_not_found");
        expect(await notFound(create(eveUnit, lenaMac.deviceId))).toBe("device_not_found");
      },
      "GET /api/v1/work-projects/creations/:id": async () =>
        expect(await notFound(eve.request("GET", `/api/v1/work-projects/creations/${aCreation}`))).toBe(
          "not_found",
        ),
      "GET /api/v1/work-projects/creation-targets": async () => {
        // Even a capable, shared server of A is never B's target.
        const was = (
          await su.query(
            "select host_kind, shared, project_create_version, project_root_configured from app.devices where id = $1",
            [lenaMac.deviceId],
          )
        ).rows[0];
        await su.query(
          "update app.devices set host_kind = 'service', shared = true, project_create_version = 1, project_root_configured = true where id = $1",
          [lenaMac.deviceId],
        );
        try {
          const targets = await ok(eve.request("GET", "/api/v1/work-projects/creation-targets"));
          expect(targets.devices).toEqual([]);
        } finally {
          await su.query(
            "update app.devices set host_kind = $2, shared = $3, project_create_version = $4, project_root_configured = $5 where id = $1",
            [
              lenaMac.deviceId,
              was.host_kind,
              was.shared,
              was.project_create_version,
              was.project_root_configured,
            ],
          );
        }
      },
    };
    const routes = stack.built.authz.routes;
    const registered = [...routes.keys()].filter((k) => / \/api\/v1\/work-projects/u.test(k)).sort();
    expect(registered).toEqual(Object.keys(cases).sort());
    for (const [key, run] of Object.entries(cases)) {
      expect(routes.get(key), key).toBe("user");
      await run();
    }
    expect(await snapshot()).toBe(before);

    // 07.13.1.1 (D-08): organization A's session naming rule never reaches B's policy, and B's save never touches A's.
    await ok(
      victor.request("PUT", "/api/v1/work-zone-policy", { sessionNamingRule: "Area first, then the change" }),
    );
    const policyB = await ok(eve.request("GET", "/api/v1/work-zone-policy"));
    expect(policyB.sessionNamingRule).toBeNull();
    expect(JSON.stringify(policyB)).not.toContain("Area first");
    await ok(eve.request("PUT", "/api/v1/work-zone-policy", { sessionNamingRule: "Evil rule" }));
    expect((await ok(victor.request("GET", "/api/v1/work-zone-policy"))).sessionNamingRule).toBe(
      "Area first, then the change",
    );
  });

  it("a project with a linked repository cannot be deleted; unlinked, it goes with its settings and teams", async () => {
    expect((await fails(victor.request("DELETE", `/api/v1/units/${portal}`), 409)).code).toBe(
      "unit_has_repositories",
    );
    await ok(lena.request("DELETE", `/api/v1/work-projects/${portal}/repos/${lenaMac.repo["web-app"]}`));
    await ok(lena.request("PATCH", `/api/v1/work-projects/${portal}`, { defaultVisibility: "owner" }));
    await ok(victor.request("DELETE", `/api/v1/units/${portal}`));
    for (const table of ["work_project_settings", "work_project_teams"]) {
      const col = table === "work_project_settings" ? "unit_id" : "project_unit_id";
      expect((await su.query(`select 1 from app.${table} where ${col} = $1`, [portal])).rowCount, table).toBe(
        0,
      );
    }
  });

  it("deleting a team assigned to a project records the unassignment and announces the project", async () => {
    // A team inside Web: Lena, who leads Web (Billing's parent), may assign it (D-14).
    const temp = await unit("team", "Temp", web);
    await ok(lena.request("POST", `/api/v1/work-projects/${billing}/teams`, { unitId: temp }));
    await ok(victor.request("DELETE", `/api/v1/units/${temp}`));
    const [deleted] = await audits("unit.deleted", temp);
    expect(deleted?.metadata).toMatchObject({ unassignedFromProjectIds: [billing] });
    expect(await orgEvents("work_project.updated")).toContainEqual({ unitId: billing });
  });
});

describe("the projects index, the creatable parents and Project.teamProject (D-01, D-13 start rule, R5, R6)", () => {
  let sam: TestClient;
  let billing = "";

  beforeAll(async () => {
    ({ client: sam } = await invite(stack, victor, "sam@example.test", "Sam Standard", "standard"));
    billing = (await su.query("select id from app.org_units where name = 'Billing'")).rows[0].id as string;
    await ok(
      lena.request("POST", `/api/v1/work-projects/${billing}/repos`, { projectId: lenaMac.repo.docs }),
    );
    // Dana's repository in Billing (a fixture: Lena cannot use Dana's PC, so no route would link it for her).
    await su.query(
      "insert into app.work_project_repos (organization_id, project_id, device_id, unit_id, linked_by) values ($1, $2, $3, $4, $5)",
      [orgA, danaPc.repo.api, danaPc.deviceId, billing, lenaId],
    );
    // Everyone may use Lena's Mac.
    await ok(lena.request("PATCH", `/api/v1/devices/${lenaMac.deviceId}`, { shared: true }));
  });

  const names = (list: Array<{ name: string }>) => list.map((x) => x.name);

  it("lists the projects the caller can open with counts, their usable unlinked repos and whether they may create", async () => {
    const mine = await ok(lena.request("GET", "/api/v1/work-projects"));
    expect(mine).toEqual({
      archivedProjects: [],
      teamProjects: [
        {
          id: billing,
          name: "Billing",
          trail: ["Engineering", "Web"],
          peopleCount: 1,
          repoCount: 2,
          // 07.10: where it sits and how Lena belongs (she created it, so she leads it).
          parent: { id: web, name: "Web", kind: "team" },
          top: { id: engineering, name: "Engineering", kind: "department", viewerIsMember: true },
          membership: "lead",
        },
      ],
      personalRepos: [
        {
          projectId: lenaMac.repo["web-app"],
          name: "web-app",
          deviceId: lenaMac.deviceId,
          deviceName: "Lena's Mac",
          deviceOnline: true,
          personal: false,
          sharedWith: 0,
        },
      ],
      viewerCan: { create: true },
    });
    // Platform exists, but Lena has no access: absent, never named.
    expect(JSON.stringify(mine)).not.toContain(platform);

    const admin = await ok(victor.request("GET", "/api/v1/work-projects"));
    expect(names(admin.teamProjects)).toEqual(["Billing", "Platform"]);
    expect(names(admin.personalRepos)).toEqual(["web-app"]);
    expect(admin.viewerCan).toEqual({ create: true });

    const plain = await ok(dana.request("GET", "/api/v1/work-projects"));
    expect(plain.teamProjects).toEqual([]);
    expect(names(plain.personalRepos)).toEqual(["web-app"]);
    // Phase 07.22 (D-01, D-16): Dana is a direct member of Web, so she may create a project there (it was
    // `work_project.manage` holders only before this phase).
    expect(plain.viewerCan).toEqual({ create: true });

    // Phase 07.22 (D-02): "no Work Zone" is a module deny (ADR-0024), never the standard role.
    const off = await victor.request("PUT", "/api/v1/module-access", {
      module: "work_zone",
      scopeUnitId: null,
      subject: { kind: "user", userId: danaId },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      expect((await fails(dana.request("GET", "/api/v1/work-projects"), 403)).details).toMatchObject({
        permission: "work_session.read",
        layer: "user",
        reason: "denied_by_rule",
      });
    } finally {
      const on = await victor.request("PUT", "/api/v1/module-access", {
        module: "work_zone",
        scopeUnitId: null,
        subject: { kind: "user", userId: danaId },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
    await ok(dana.request("GET", "/api/v1/work-projects"));
    // Phase 07.22 (D-02): a standard member has Work Zone: Sam (in no unit) sees what Dana sees outside a team.
    const standard = await ok(sam.request("GET", "/api/v1/work-projects"));
    expect(standard.teamProjects).toEqual([]);
    expect(names(standard.personalRepos)).toEqual(["web-app"]);
    expect(standard.viewerCan).toEqual({ create: false });
    expect(
      (await ok(eve.request("GET", "/api/v1/work-projects"))).teamProjects.map((p: { id: string }) => p.id),
    ).not.toContain(billing);
  });

  it("D-14: linkable repositories name a linked project only to someone who can open it", async () => {
    // Otto creates a project under Mobile (he leads it) and may use Lena's shared Mac; docs is in Billing, which he
    // cannot open.
    const apps = (await ok(otto.request("POST", "/api/v1/work-projects", { name: "Apps", parentId: mobile })))
      .id as string;
    const otto_ = await ok(otto.request("GET", `/api/v1/work-projects/${apps}/linkable-repos`));
    const mac = (otto_.devices as Array<{ deviceId: string; repos: unknown[] }>).find(
      (d) => d.deviceId === lenaMac.deviceId,
    );
    expect(mac?.repos).toEqual([
      { projectId: lenaMac.repo.docs, name: "docs", linkedTo: null, linkedToHidden: true },
      { projectId: lenaMac.repo["web-app"], name: "web-app", linkedTo: null },
    ]);
    expect(JSON.stringify(otto_)).not.toContain("Billing");
    await ok(victor.request("DELETE", `/api/v1/units/${apps}`));
    // Lena leads Billing: she sees its name.
    const lena_ = await ok(lena.request("GET", `/api/v1/work-projects/${billing}/linkable-repos`));
    expect(
      (lena_.devices as Array<{ repos: Array<{ name: string; linkedTo: unknown }> }>)
        .flatMap((d) => d.repos)
        .find((r) => r.name === "docs")?.linkedTo,
    ).toEqual({ id: billing, name: "Billing" });
  });

  it("lists the teams and departments where the caller may create a project, never a project", async () => {
    // 07.10 (R3): `topId` is the parent's top-level unit, a department's own id. Phase 07.22 (D-01, D-16, R7, U-4):
    // the list is `work_project.create` (direct memberships, the subtree a lead leads, every unit for admins), not
    // `work_project.manage` as before; `viewerIsMember` names the viewer's own units and `viewerCanManage` where they
    // may also create a project without a folder.
    expect((await ok(lena.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      {
        id: web,
        name: "Web",
        kind: "team",
        trail: ["Engineering"],
        topId: engineering,
        viewerIsMember: true,
        viewerCanManage: true,
      },
    ]);
    const all = { viewerIsMember: false, viewerCanManage: true };
    expect((await ok(victor.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      { id: engineering, name: "Engineering", kind: "department", trail: [], topId: engineering, ...all },
      { id: mobile, name: "Mobile", kind: "team", trail: ["Engineering"], topId: engineering, ...all },
      { id: web, name: "Web", kind: "team", trail: ["Engineering"], topId: engineering, ...all },
    ]);
    // D-01: Dana, a plain member of Web, now creates there (she still may not create without a folder).
    expect((await ok(dana.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      {
        id: web,
        name: "Web",
        kind: "team",
        trail: ["Engineering"],
        topId: engineering,
        viewerIsMember: true,
        viewerCanManage: false,
      },
    ]);
    expect((await ok(otto.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      {
        id: mobile,
        name: "Mobile",
        kind: "team",
        trail: ["Engineering"],
        topId: engineering,
        viewerIsMember: true,
        viewerCanManage: true,
      },
    ]);
    const eveParents = (await ok(eve.request("GET", "/api/v1/work-projects/parents"))).parents;
    expect(eveParents.map((p: { id: string }) => p.id)).toEqual([eveUnit]);
  });

  it("GET /projects names each repo's team project, hides the ones the caller cannot open, keeps device.use", async () => {
    type P = { id: string; name: string; teamProject?: unknown };
    const list = async (as: TestClient) => (await ok(as.request("GET", "/api/v1/projects"))).projects as P[];
    const billingRef = { id: billing, name: "Billing", defaultVisibility: "project" };

    // Lena: docs in Billing, web-app personal; Dana's api is in her project but on a device she cannot use.
    expect((await list(lena)).map((p) => [p.name, p.teamProject])).toEqual([
      ["docs", billingRef],
      ["web-app", null],
    ]);
    // Oscar can use the shared Mac but cannot open Billing: docs is absent.
    expect((await list(oscar)).map((p) => [p.name, p.teamProject])).toEqual([["web-app", null]]);
    // Dana's PC: its repo is in a project she cannot open. As its device owner she still lists it (D-14), without the
    // project's name; starting there needs project access (D-13), so the repo is marked, never offered as personal.
    expect(
      (await list(dana)).map((p) => [
        p.name,
        p.teamProject,
        (p as { teamProjectHidden?: boolean }).teamProjectHidden,
      ]),
    ).toEqual([
      ["api", null, true],
      ["web-app", null, undefined],
    ]);
    expect(JSON.stringify(await list(dana))).not.toContain("Billing");
    // An admin opens every project but still only lists repos on devices they can use.
    expect((await list(victor)).map((p) => [p.name, p.teamProject])).toEqual([
      ["docs", billingRef],
      ["web-app", null],
    ]);

    // Oscar is not the device owner of the shared Mac: a repo in a project he cannot open stays absent (no flag).
    expect(JSON.stringify(await list(oscar))).not.toContain("teamProjectHidden");

    await ok(lena.request("PATCH", `/api/v1/work-projects/${billing}`, { defaultVisibility: "owner" }));
    expect((await list(lena)).find((p) => p.name === "docs")?.teamProject).toEqual({
      ...billingRef,
      defaultVisibility: "owner",
    });
  });
});

describe("D-14: managing a project opens its page", () => {
  it("a lead of the parent who is not in the project opens it and finds it in the index; others still get the 404", async () => {
    const ledger = (
      await ok(lena.request("POST", "/api/v1/work-projects", { name: "Ledger", parentId: web }))
    ).id as string;
    try {
      // Lena leaves the project but still leads Web, its parent: she manages it (D-10) without project access.
      await ok(victor.request("DELETE", `/api/v1/units/${ledger}/members/${lenaId}`));
      const page = await ok(lena.request("GET", `/api/v1/work-projects/${ledger}`));
      expect(WorkProjectDetail.safeParse(page).success).toBe(true);
      expect(page).toMatchObject({
        id: ledger,
        access: { count: 0, people: [] },
        // `open` false: she manages it from outside, so the page can say why no session shows (07.9-13).
        viewerCan: { manage: true, assignTeams: true, members: true, open: false },
      });
      const index = await ok(lena.request("GET", "/api/v1/work-projects"));
      expect(index.teamProjects.map((p: { id: string }) => p.id)).toContain(ledger);

      // A plain member of Web, another team's lead and org B still get the unknown-id 404 and no index row.
      const unknown = await fails(oscar.request("GET", `/api/v1/work-projects/${randomUUID()}`), 404);
      for (const outsider of [dana, otto, eve]) {
        expect(await fails(outsider.request("GET", `/api/v1/work-projects/${ledger}`), 404)).toEqual(unknown);
        const theirs = await outsider.request("GET", "/api/v1/work-projects");
        expect(JSON.stringify(theirs.body)).not.toContain(ledger);
      }
    } finally {
      await ok(victor.request("DELETE", `/api/v1/units/${ledger}`));
    }
  });
});

describe("D-14: assignable teams follow the resolver", () => {
  it("an admin may assign every team and department; a lead only the subtree they lead, in the list and the write", async () => {
    const design = await unit("team", "Design", engineering);
    const webQa = await unit("team", "Web QA", web);
    const docs = (
      await ok(lena.request("POST", "/api/v1/work-projects", { name: "Docs site", parentId: web }))
    ).id as string;
    try {
      const ids = async (as: TestClient) =>
        (
          (await ok(as.request("GET", `/api/v1/work-projects/${docs}/assignable-teams`))).teams as Array<{
            id: string;
          }>
        ).map((t) => t.id);
      const admins = await ids(victor);
      for (const id of [engineering, web, mobile, design, webQa]) expect(admins).toContain(id);
      // Lena leads Web: Web and the team inside it, never its department or a sibling team.
      expect((await ids(lena)).sort()).toEqual([web, webQa].sort());

      const assign = (as: TestClient, unitId: string) =>
        as.request("POST", `/api/v1/work-projects/${docs}/teams`, { unitId });
      const denied = await fails(assign(lena, design), 403);
      expect(denied.code).toBe("forbidden");
      expect(denied.details).toMatchObject({ permission: "work_project.manage" });
      await ok(assign(lena, webQa));
      await ok(assign(victor, design));
      const detail = await ok(lena.request("GET", `/api/v1/work-projects/${docs}`));
      expect(detail.teams.map((t: { id: string }) => t.id).sort()).toEqual([design, webQa].sort());
      // Removing is decided on the parent only: Lena may take back what an admin assigned.
      await ok(lena.request("DELETE", `/api/v1/work-projects/${docs}/teams/${design}`));
    } finally {
      await ok(victor.request("DELETE", `/api/v1/units/${docs}`));
      await ok(victor.request("DELETE", `/api/v1/units/${webQa}`));
      await ok(victor.request("DELETE", `/api/v1/units/${design}`));
    }
  });
});

describe("07.10: the index says where each project sits and how the viewer belongs (D-01, D-02, D-07, D-10, R1, R3)", () => {
  // Engineering › Web › Customer portal (Pia a direct member, Leo its lead); Operations › Billing ops (directly under
  // the department, Web assigned to it). Ivy leads Operations and is in no project; Víctor (admin) is in neither.
  let pia: TestClient;
  let leo: TestClient;
  let ivy: TestClient;
  let operations = "";
  let customerPortal = "";
  let billingOps = "";

  type Row = {
    id: string;
    name: string;
    parent: { id: string; name: string; kind: string };
    top: { id: string; name: string; kind: string; viewerIsMember: boolean };
    membership: string;
  };
  const index = async (as: TestClient) =>
    (await ok(as.request("GET", "/api/v1/work-projects"))).teamProjects as Row[];
  const row = (rows: Row[], id: string) => {
    const found = rows.find((r) => r.id === id);
    if (!found) throw new Error(`no index row ${id}`);
    return found;
  };

  beforeAll(async () => {
    const victorId = (
      await su.query("select user_id from app.org_members where display_name = 'Víctor Ruiz'")
    ).rows[0].user_id as string;
    const { client: piaClient, userId: piaId } = await invite(
      stack,
      victor,
      "pia@example.test",
      "Pia",
      "developer",
    );
    const { client: leoClient, userId: leoId } = await invite(
      stack,
      victor,
      "leo@example.test",
      "Leo",
      "lead",
    );
    const { client: ivyClient, userId: ivyId } = await invite(
      stack,
      victor,
      "ivy@example.test",
      "Ivy",
      "lead",
    );
    [pia, leo, ivy] = [piaClient, leoClient, ivyClient];

    operations = await unit("department", "Operations", null);
    await ok(victor.request("POST", `/api/v1/units/${operations}/members`, { userId: ivyId, role: "lead" }));
    await ok(victor.request("POST", `/api/v1/units/${web}/members`, { userId: piaId }));

    // The admin creates both projects (becoming their lead) and then leaves them: an admin outside the project.
    const create = async (name: string, parentId: string) => {
      const id = (await ok(victor.request("POST", "/api/v1/work-projects", { name, parentId }))).id as string;
      await ok(victor.request("DELETE", `/api/v1/units/${id}/members/${victorId}`));
      return id;
    };
    customerPortal = await create("Customer portal", web);
    billingOps = await create("Billing ops", operations);
    await ok(victor.request("POST", `/api/v1/units/${customerPortal}/members`, { userId: piaId }));
    await ok(
      victor.request("POST", `/api/v1/units/${customerPortal}/members`, { userId: leoId, role: "lead" }),
    );
    await ok(victor.request("POST", `/api/v1/work-projects/${billingOps}/teams`, { unitId: web }));
  });

  it("a direct member and a member through an assigned team read their membership, parent and top unit", async () => {
    const rows = await index(pia);
    // Exactly the projects Pia can open, as before this phase: membership labels rows, never adds or removes one.
    expect(rows.map((r) => r.id)).toEqual([billingOps, customerPortal]);
    expect(row(rows, customerPortal)).toMatchObject({
      name: "Customer portal",
      membership: "member",
      parent: { id: web, name: "Web", kind: "team" },
      top: { id: engineering, name: "Engineering", kind: "department", viewerIsMember: true },
    });
    expect(row(rows, billingOps)).toMatchObject({
      name: "Billing ops",
      membership: "team",
      parent: { id: operations, name: "Operations", kind: "department" },
      top: { id: operations, name: "Operations", kind: "department", viewerIsMember: false },
    });
  });

  it("the project lead reads lead; the admin outside both and the parent's lead read manager", async () => {
    const leos = await index(leo);
    expect(leos.map((r) => r.id)).toEqual([customerPortal]);
    // Leo's only membership is the project itself, on Engineering's path (the chat sidebar's member-unit rule).
    expect(row(leos, customerPortal)).toMatchObject({
      membership: "lead",
      top: { id: engineering, viewerIsMember: true },
    });

    const admins = await index(victor);
    expect(row(admins, customerPortal).membership).toBe("manager");
    expect(row(admins, billingOps).membership).toBe("manager");
    // The admin belongs to no unit under Operations; Platform (which the admin leads) still reads lead.
    expect(row(admins, billingOps).top.viewerIsMember).toBe(false);
    expect(row(admins, platform).membership).toBe("lead");

    // Ivy leads Operations (D-14: she manages Billing ops without belonging to it) and never sees Customer portal.
    const ivys = await index(ivy);
    expect(ivys.map((r) => r.id)).toEqual([billingOps]);
    expect(row(ivys, billingOps)).toMatchObject({
      membership: "manager",
      top: { id: operations, viewerIsMember: true },
    });
    expect(JSON.stringify(ivys)).not.toContain(customerPortal);
  });

  it("every row's parent and top are units on the project's own path, never another project", async () => {
    const units = new Map(
      (await su.query("select id, kind, path from app.org_units")).rows.map((u) => [
        u.id as string,
        u as { kind: string; path: string[] },
      ]),
    );
    for (const as of [victor, lena, dana, pia, leo, ivy]) {
      for (const r of await index(as)) {
        const path = units.get(r.id)?.path ?? [];
        expect(r.parent.id).toBe(path.at(-2));
        expect(r.top.id).toBe(path[0]);
        expect(units.get(r.parent.id)?.kind).not.toBe("project");
        expect(units.get(r.top.id)?.kind).not.toBe("project");
      }
    }
  });

  it("each creatable parent says its top-level unit (R3)", async () => {
    expect((await ok(ivy.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      {
        id: operations,
        name: "Operations",
        kind: "department",
        trail: [],
        topId: operations,
        viewerIsMember: true,
        viewerCanManage: true,
      },
    ]);
    const admin = (await ok(victor.request("GET", "/api/v1/work-projects/parents"))).parents as Array<{
      id: string;
      topId: string;
    }>;
    const topOf = (id: string) => admin.find((p) => p.id === id)?.topId;
    expect(topOf(operations)).toBe(operations);
    expect(topOf(engineering)).toBe(engineering);
    expect(topOf(web)).toBe(engineering);
    // Lena leads Web: its section is Engineering.
    expect((await ok(lena.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([
      {
        id: web,
        name: "Web",
        kind: "team",
        trail: ["Engineering"],
        topId: engineering,
        viewerIsMember: true,
        viewerCanManage: true,
      },
    ]);
    // A project lead alone creates nowhere.
    expect((await ok(leo.request("GET", "/api/v1/work-projects/parents"))).parents).toEqual([]);
  });
});

describe("Phase 07.22: a member creates projects in exactly the units they belong to (D-01, D-16, R7, U-4)", () => {
  // Engineering › Web, Mobile; Operations. Sia (standard) is a direct member of Mobile; Nia (standard) of no unit; Lex
  // (lead role) leads Engineering and belongs to no team below it.
  let sia: TestClient;
  let siaId = "";
  let nia: TestClient;
  let lex: TestClient;

  type Parent = { id: string; viewerIsMember: boolean; viewerCanManage: boolean };
  const parentsOf = async (as: TestClient) =>
    (await ok(as.request("GET", "/api/v1/work-projects/parents"))).parents as Parent[];
  const createOf = async (as: TestClient) =>
    (await ok(as.request("GET", "/api/v1/work-projects"))).viewerCan.create as boolean;

  beforeAll(async () => {
    ({ client: sia, userId: siaId } = await invite(stack, victor, "sia@example.test", "Sia", "standard"));
    ({ client: nia } = await invite(stack, victor, "nia@example.test", "Nia", "standard"));
    const { client: lexClient, userId: lexId } = await invite(
      stack,
      victor,
      "lex@example.test",
      "Lex",
      "lead",
    );
    lex = lexClient;
    await ok(victor.request("POST", `/api/v1/units/${mobile}/members`, { userId: siaId }));
    await ok(victor.request("POST", `/api/v1/units/${engineering}/members`, { userId: lexId, role: "lead" }));
  });

  it("a standard member of a team sees exactly that team, and may create", async () => {
    expect(await parentsOf(sia)).toEqual([
      expect.objectContaining({ id: mobile, viewerIsMember: true, viewerCanManage: false }),
    ]);
    expect(await createOf(sia)).toBe(true);
    // U-4: creating a project without a folder keeps its rule (`work_project.manage` on the parent).
    expect(
      (await fails(sia.request("POST", "/api/v1/work-projects", { name: "Side", parentId: mobile }), 403))
        .code,
    ).toBe("forbidden");
  });

  it("a member of no unit sees no parent and may not create", async () => {
    expect(await parentsOf(nia)).toEqual([]);
    expect(await createOf(nia)).toBe(false);
  });

  it("a lead sees the unit they lead and every team below it, a member only where they belong", async () => {
    expect(await parentsOf(lex)).toEqual([
      expect.objectContaining({ id: engineering, viewerIsMember: true, viewerCanManage: true }),
      expect.objectContaining({ id: mobile, viewerIsMember: false, viewerCanManage: true }),
      expect.objectContaining({ id: web, viewerIsMember: false, viewerCanManage: true }),
    ]);
    expect(await createOf(lex)).toBe(true);
  });

  it("Work Zone off for a member's team (module deny) takes that team out of the list (ADR-0024)", async () => {
    const set = (enabled: boolean) =>
      ok(
        victor.request("PUT", "/api/v1/module-access", {
          module: "work_zone",
          scopeUnitId: mobile,
          subject: { kind: "user", userId: siaId },
          enabled,
        }),
      );
    await set(false);
    try {
      expect(await parentsOf(sia)).toEqual([]);
    } finally {
      await set(true);
    }
    expect((await parentsOf(sia)).map((p) => p.id)).toEqual([mobile]);
  });
});

describe("Phase 07.22: the project's creator adds people and their own teams; the page names its leads (D-15, R12)", () => {
  // Cy (standard) belongs to Mobile and to Guild (a team under Engineering) and created "Cy app" under Mobile (seeded:
  // an admin creates it and the row names Cy as its creator, as the creation flow records it). Mo (standard) is a plain
  // member of the project. Web is a team Cy does not belong to.
  let cy: TestClient;
  let cyId = "";
  let mo: TestClient;
  let guild = "";
  let cyApp = "";

  type Detail = {
    viewerCan: { manage: boolean; assignTeams: boolean; members: boolean; open?: boolean };
    leads?: Array<{ userId: string; displayName: string }>;
    teams: Array<{ id: string }>;
  };
  const detail = async (as: TestClient) =>
    (await ok(as.request("GET", `/api/v1/work-projects/${cyApp}`))) as Detail;
  const assignable = async (as: TestClient) =>
    (
      (await ok(as.request("GET", `/api/v1/work-projects/${cyApp}/assignable-teams`))).teams as Array<{
        id: string;
      }>
    ).map((t) => t.id);

  beforeAll(async () => {
    ({ client: cy, userId: cyId } = await invite(stack, victor, "cy@example.test", "Cy", "standard"));
    const { client: moClient, userId: moId } = await invite(
      stack,
      victor,
      "mo@example.test",
      "Mo",
      "standard",
    );
    mo = moClient;
    guild = await unit("team", "Guild", engineering);
    await ok(victor.request("POST", `/api/v1/units/${mobile}/members`, { userId: cyId }));
    await ok(victor.request("POST", `/api/v1/units/${guild}/members`, { userId: cyId }));
    const victorId = (
      await su.query("select user_id from app.org_members where display_name = 'Víctor Ruiz'")
    ).rows[0].user_id as string;
    cyApp = (await ok(victor.request("POST", "/api/v1/work-projects", { name: "Cy app", parentId: mobile })))
      .id as string;
    await su.query("update app.org_units set created_by = $2 where id = $1", [cyApp, cyId]);
    await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: cyId }));
    await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: moId }));
    await ok(victor.request("DELETE", `/api/v1/units/${cyApp}/members/${victorId}`));
  });

  it("the creator manages the project's people and may add teams; a plain member may do neither", async () => {
    // D-17 (A7): the creator does not archive; that stays the managers' (`work_project.manage`).
    expect((await detail(cy)).viewerCan).toEqual({
      manage: false,
      assignTeams: true,
      members: true,
      open: true,
      archive: false,
      delete: false,
    });
    expect((await detail(mo)).viewerCan).toEqual({
      manage: false,
      assignTeams: false,
      members: false,
      open: true,
      archive: false,
      delete: false,
    });
    // Mo opens the project (403, not 404) but assigns nothing and lists nothing to assign.
    expect(
      (await fails(mo.request("GET", `/api/v1/work-projects/${cyApp}/assignable-teams`), 403)).code,
    ).toBe("forbidden");
    expect(
      (await fails(mo.request("POST", `/api/v1/work-projects/${cyApp}/teams`, { unitId: mobile }), 403)).code,
    ).toBe("forbidden");
  });

  it("the creator lists and adds only teams they belong to, never an unrelated one (T-07.22-14-01)", async () => {
    expect(await assignable(cy)).toEqual([guild, mobile]);
    const before = (await audits("work_project.team_assigned", cyApp)).length;
    const after = (await ok(
      cy.request("POST", `/api/v1/work-projects/${cyApp}/teams`, { unitId: mobile }),
    )) as Detail;
    expect(after.teams.map((t) => t.id)).toEqual([mobile]);
    expect((await audits("work_project.team_assigned", cyApp)).slice(before).map((a) => a.metadata)).toEqual([
      { teamId: mobile },
    ]);
    expect(await assignable(cy)).toEqual([guild]);
    // Web: Cy is not in it, so she may not open the project to its people (the resolver's precondition answers).
    expect(
      await fails(cy.request("POST", `/api/v1/work-projects/${cyApp}/teams`, { unitId: web }), 403),
    ).toMatchObject({
      code: "not_in_unit",
      details: { permission: "work_project.create", layer: "resource", reason: "not_in_unit" },
    });
    expect(
      (await su.query("select team_unit_id from app.work_project_teams where project_unit_id = $1", [cyApp]))
        .rows,
    ).toEqual([{ team_unit_id: mobile }]);
    // Removing a team keeps its rule (`work_project.manage` on the parent): not the creator's.
    await fails(cy.request("DELETE", `/api/v1/work-projects/${cyApp}/teams/${mobile}`), 403);
  });

  it("a creator who left the project keeps none of it, even while Mobile still opens it to them", async () => {
    await ok(victor.request("DELETE", `/api/v1/units/${cyApp}/members/${cyId}`));
    try {
      expect((await detail(cy)).viewerCan).toMatchObject({ assignTeams: false, members: false, open: true });
      expect(
        (await fails(cy.request("POST", `/api/v1/work-projects/${cyApp}/teams`, { unitId: guild }), 403))
          .code,
      ).toBe("forbidden");
      await fails(cy.request("GET", `/api/v1/work-projects/${cyApp}/assignable-teams`), 403);
    } finally {
      await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: cyId }));
    }
    expect((await detail(cy)).viewerCan.assignTeams).toBe(true);
  });

  it("leads and admins keep their rights on the creator's project", async () => {
    // Otto leads Mobile (the parent): he assigns as before; the admin too.
    expect((await detail(otto)).viewerCan).toMatchObject({ manage: true, assignTeams: true, members: true });
    expect((await detail(victor)).viewerCan).toMatchObject({
      manage: true,
      assignTeams: true,
      members: true,
    });
  });

  it("the page names up to three of the project's leads by name; none = []", async () => {
    expect((await detail(cy)).leads).toEqual([]);
    await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: ottoId, role: "lead" }));
    await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: lenaId, role: "lead" }));
    expect((await detail(mo)).leads).toEqual([
      { userId: lenaId, displayName: "Lena Lead" },
      { userId: ottoId, displayName: "Otto Other" },
    ]);
    // A third and a fourth lead (Dana's row written directly: her developer role cannot lead through the API).
    const victorId = (
      await su.query("select user_id from app.org_members where display_name = 'Víctor Ruiz'")
    ).rows[0].user_id as string;
    await ok(victor.request("POST", `/api/v1/units/${cyApp}/members`, { userId: victorId, role: "lead" }));
    await su.query(
      "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, 'lead')",
      [orgA, cyApp, danaId],
    );
    const leads = (await detail(cy)).leads;
    expect(leads).toEqual([
      { userId: danaId, displayName: "Dana Dev" },
      { userId: lenaId, displayName: "Lena Lead" },
      { userId: ottoId, displayName: "Otto Other" },
    ]);
  });
});
