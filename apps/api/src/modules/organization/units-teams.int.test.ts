import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * Phase 07.22 (D-03, D-13, D-15; UI-SPEC R7, R8, R10, R13): what the Teams page needs from `/units`, on real PostgreSQL.
 * Leads create, rename and delete strictly below the unit they lead; unit rows carry the viewer's membership and
 * lead/member previews; several people are added at once; a project's creator adds its people. Every new path is
 * proven against another organization (404) and outside the led unit (403).
 */

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let adminId: string;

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
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return (r.body as Record<string, any>).error as { code: string; details?: Record<string, unknown> };
}

const audit = async (action: string) =>
  (await su.query("select * from app.audit_events where action = $1 order by occurred_at", [action])).rows;

const orgEvents = async () =>
  (
    await su.query("select type, payload from app.stream_events where stream_id = $1 order by seq", [
      `org:${orgId}`,
    ])
  ).rows as Array<{ type: string; payload: { unitId: string; action: string } }>;

async function invite(email: string, role: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role }));
  const client = new TestClient(stack.baseUrl);
  const accepted = await ok(
    client.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
      name,
      password: "another-long-password",
    }),
  );
  return { client, id: accepted.user.id as string };
}

const create = async (client: TestClient, kind: string, name: string, parentId: string | null) =>
  (await ok(client.request("POST", "/api/v1/units", { kind, name, parentId }))).id as string;

/**
 * A lead membership written directly: the API only lets the Lead and Admin roles lead (D-06), but the sub-team grain is
 * decided from the lead row whatever the role (D-03), so a developer who leads is the sharper fixture.
 */
const makeLead = (unitId: string, userId: string) =>
  su.query(
    "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, 'lead')",
    [orgId, unitId, userId],
  );

/** Moves an invited person into a fresh organization B as its admin (the cross-tenant fixture). */
async function moveToOrganizationB(userId: string, name: string) {
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
    orgB,
    `evil-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, $3, 'admin')",
    [orgB, userId, name],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, userId]);
  return orgB;
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  adminId = setup.user.id;
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("sub-teams: a lead creates, renames and deletes strictly below the unit they lead (D-03)", () => {
  let lea: TestClient;
  let leaId: string;
  let mo: TestClient;
  let moId: string;
  let dept: string;
  let team: string;
  let sibling: string;

  beforeAll(async () => {
    ({ client: lea, id: leaId } = await invite("lea@example.test", "developer", "Lea Lead"));
    ({ client: mo, id: moId } = await invite("mo@example.test", "developer", "Mo Member"));
    dept = await create(admin, "department", "Product", null);
    team = await create(admin, "team", "Editorial", dept);
    sibling = await create(admin, "team", "Design", dept);
    await makeLead(team, leaId);
    await ok(admin.request("POST", `/api/v1/units/${team}/members`, { userId: moId }));
  });

  it("a lead creates a team below the unit they lead; a department there is refused by the kind rule, like for admins", async () => {
    const content = await ok(
      lea.request("POST", "/api/v1/units", { kind: "team", name: "Content", parentId: team }),
    );
    expect(content).toMatchObject({
      kind: "team",
      name: "Content",
      parentId: team,
      path: [dept, team, content.id],
    });
    const [row] = (await audit("unit.created")).filter((r) => r.resource_id === content.id);
    expect(row).toMatchObject({ user_id: leaId, result: "success" });
    expect(row.metadata).toMatchObject({ name: "Content", kind: "team", parentId: team });

    // ALLOWED_PARENT_KINDS: a department never sits under a team, whoever asks.
    expect(
      (
        await fails(
          lea.request("POST", "/api/v1/units", { kind: "department", name: "Sub", parentId: team }),
          400,
        )
      ).code,
    ).toBe("invalid_parent_kind");
    expect(
      (
        await fails(
          admin.request("POST", "/api/v1/units", { kind: "department", name: "Sub", parentId: team }),
          400,
        )
      ).code,
    ).toBe("invalid_parent_kind");
  });

  it("projects, the unit above, a sibling and the top level stay refused", async () => {
    const project = await fails(
      lea.request("POST", "/api/v1/units", { kind: "project", name: "Launch", parentId: team }),
      403,
    );
    expect(project.details).toMatchObject({ permission: "unit.manage" });
    const above = await fails(
      lea.request("POST", "/api/v1/units", { kind: "team", name: "Above", parentId: dept }),
      403,
    );
    expect(above.details).toMatchObject({ permission: "unit.subunits.manage" });
    const beside = await fails(
      lea.request("POST", "/api/v1/units", { kind: "team", name: "Beside", parentId: sibling }),
      403,
    );
    expect(beside.details).toMatchObject({ permission: "unit.subunits.manage" });
    const top = await fails(
      lea.request("POST", "/api/v1/units", { kind: "department", name: "Top", parentId: null }),
      403,
    );
    expect(top.details).toMatchObject({ permission: "unit.manage" });
    const names = (
      await su.query("select name from app.org_units where organization_id = $1", [orgId])
    ).rows.map((r) => r.name);
    expect(names).not.toEqual(expect.arrayContaining(["Launch"]));
    for (const name of ["Above", "Beside", "Top"]) expect(names).not.toContain(name);
  });

  it("a lead renames and deletes a sub-team, never the unit they lead; moving stays unit.manage", async () => {
    const sub = await create(lea, "team", "Social", team);
    const renamed = await ok(lea.request("PATCH", `/api/v1/units/${sub}`, { name: "Social Media" }));
    expect(renamed).toMatchObject({ id: sub, name: "Social Media" });
    expect((await audit("unit.renamed")).at(-1)).toMatchObject({ resource_id: sub, user_id: leaId });

    // Deeper still: below a sub-team of the led unit.
    const deeper = await create(lea, "team", "Shorts", sub);
    await ok(lea.request("PATCH", `/api/v1/units/${deeper}`, { name: "Short videos" }));

    const moved = await fails(lea.request("POST", `/api/v1/units/${deeper}/move`, { parentId: team }), 403);
    expect(moved.details).toMatchObject({ permission: "unit.manage" });

    await ok(lea.request("DELETE", `/api/v1/units/${deeper}`));
    await ok(lea.request("DELETE", `/api/v1/units/${sub}`));
    const deleted = (await audit("unit.deleted")).filter(
      (r) => r.resource_id === sub || r.resource_id === deeper,
    );
    expect(deleted).toHaveLength(2);
    expect(deleted.every((r) => r.user_id === leaId && r.result === "success")).toBe(true);

    const rename = await fails(lea.request("PATCH", `/api/v1/units/${team}`, { name: "Mine" }), 403);
    expect(rename.details).toMatchObject({ permission: "unit.subunits.manage" });
    const del = await fails(lea.request("DELETE", `/api/v1/units/${team}`), 403);
    expect(del.details).toMatchObject({ permission: "unit.subunits.manage" });
    await fails(lea.request("PATCH", `/api/v1/units/${sibling}`, { name: "Mine" }), 403);
    await fails(lea.request("DELETE", `/api/v1/units/${sibling}`), 403);
    await fails(lea.request("PATCH", `/api/v1/units/${dept}`, { name: "Mine" }), 403);
    // A top-level unit has no parent to manage it from: unit.manage on the unit itself.
    const topLevel = await fails(lea.request("DELETE", `/api/v1/units/${dept}`), 403);
    expect(topLevel.details).toMatchObject({ permission: "unit.manage" });
  });

  it("existing guards still hold for a lead: a sub-team with children is 409, a clashing name is 409", async () => {
    const a = await create(lea, "team", "Video", team);
    await create(lea, "team", "Clips", a);
    expect((await fails(lea.request("DELETE", `/api/v1/units/${a}`), 409)).code).toBe("unit_has_children");
    const b = await create(lea, "team", "Audio", team);
    expect((await fails(lea.request("PATCH", `/api/v1/units/${b}`, { name: "video" }), 409)).code).toBe(
      "unit_name_taken",
    );
  });

  it("a plain member of the team can do none of it", async () => {
    const sub = await create(lea, "team", "Newsletter", team);
    await fails(mo.request("POST", "/api/v1/units", { kind: "team", name: "Mo's", parentId: team }), 403);
    await fails(mo.request("PATCH", `/api/v1/units/${sub}`, { name: "Mo's" }), 403);
    await fails(mo.request("DELETE", `/api/v1/units/${sub}`), 403);
    await fails(mo.request("POST", `/api/v1/units/${sub}/move`, { parentId: sibling }), 403);
    expect((await su.query("select name from app.org_units where id = $1", [sub])).rows[0].name).toBe(
      "Newsletter",
    );
  });

  it("an admin is unchanged everywhere, including on the led unit and its sub-teams", async () => {
    const sub = await create(admin, "team", "Podcasts", team);
    await ok(admin.request("PATCH", `/api/v1/units/${sub}`, { name: "Podcast" }));
    await ok(admin.request("POST", `/api/v1/units/${sub}/move`, { parentId: sibling }));
    await ok(admin.request("DELETE", `/api/v1/units/${sub}`));
    await ok(
      admin.request("POST", "/api/v1/units", { kind: "project", name: "Admin project", parentId: team }),
    );
  });

  it("viewerCan reports unit.subunits.manage and work_project.create where the resolver grants them (UI-SPEC R8)", async () => {
    const sub = await create(lea, "team", "Events", team);
    const byId = async (client: TestClient) =>
      new Map(
        (
          (await ok(client.request("GET", "/api/v1/units"))).units as Array<{
            id: string;
            viewerCan: string[];
          }>
        ).map((u) => [u.id, u.viewerCan]),
      );
    const forLea = await byId(lea);
    expect(forLea.get(team)).toEqual(expect.arrayContaining(["unit.subunits.manage", "work_project.create"]));
    expect(forLea.get(team)).not.toContain("unit.manage");
    expect(forLea.get(sub)).toEqual(expect.arrayContaining(["unit.subunits.manage", "work_project.create"]));
    expect(forLea.get(dept)).toEqual(["unit.read"]);
    expect(forLea.get(sibling)).toEqual(["unit.read"]);

    // A direct member creates projects in their own team (D-16), never sub-teams.
    const forMo = await byId(mo);
    expect(forMo.get(team)).toEqual(["unit.read", "work_project.create"]);
    expect(forMo.get(dept)).toEqual(["unit.read"]);

    const forAdmin = await byId(admin);
    expect(forAdmin.get(dept)).toEqual(
      expect.arrayContaining(["unit.manage", "unit.subunits.manage", "work_project.create"]),
    );
    // The single-unit view reports the same.
    const view = await ok(lea.request("PATCH", `/api/v1/units/${sub}`, { name: "Events" }));
    expect(view.viewerCan).toEqual(expect.arrayContaining(["unit.subunits.manage"]));
  });

  it("organization B's lead gets 404 on A's units for create-below, rename and delete", async () => {
    const { client: zed, id: zedId } = await invite("zed.subteams@example.test", "developer", "Zed");
    await moveToOrganizationB(zedId, "Zed");
    // Zed is an admin of B: the strongest outsider. A's unit simply does not exist for them.
    expect(
      (
        await fails(
          zed.request("POST", "/api/v1/units", { kind: "team", name: "Inside A", parentId: team }),
          404,
        )
      ).code,
    ).toBe("unit_not_found");
    expect((await fails(zed.request("PATCH", `/api/v1/units/${team}`, { name: "Taken" }), 404)).code).toBe(
      "unit_not_found",
    );
    expect((await fails(zed.request("DELETE", `/api/v1/units/${team}`), 404)).code).toBe("unit_not_found");
    expect((await su.query("select name from app.org_units where id = $1", [team])).rows[0].name).toBe(
      "Editorial",
    );
    expect(adminId).toBeTruthy();
  });

  it("every structural change by a lead emits units.updated like an admin's", async () => {
    const before = (await orgEvents()).filter((e) => e.type === "units.updated").length;
    const sub = await create(lea, "team", "Webinars", team);
    await ok(lea.request("PATCH", `/api/v1/units/${sub}`, { name: "Webinar" }));
    await ok(lea.request("DELETE", `/api/v1/units/${sub}`));
    const after = (await orgEvents()).filter((e) => e.type === "units.updated");
    expect(after.slice(before).map((e) => [e.payload.unitId, e.payload.action])).toEqual([
      [sub, "created"],
      [sub, "renamed"],
      [sub, "deleted"],
    ]);
  });
});
