import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * Phase 07.22 (D-14, UI-SPEC R11): an invitation sent from a team page carries that team. The inviter must be able to
 * staff it when inviting AND when the person accepts (re-decided for the inviter, never for the new member); otherwise
 * the person joins the organization only and the skip is audited. Settings › Members (no unitId) is unchanged.
 */

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let lea: TestClient;
let leaId: string;
let dept: string;
let team: string;
let other: string;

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
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return (r.body as Record<string, any>).error as { code: string; details?: Record<string, unknown> };
}

const audit = async (action: string) =>
  (await su.query("select * from app.audit_events where action = $1 order by occurred_at", [action])).rows;

const invitationRows = async (email: string) =>
  (await su.query("select id, status from auth.invitation where email = $1", [email])).rows;

const unitRowOf = async (invitationId: string) =>
  (await su.query("select * from app.invitation_units where invitation_id = $1", [invitationId])).rows;

const isMember = async (unitId: string, userId: string) =>
  (
    await su.query("select role from app.unit_memberships where unit_id = $1 and user_id = $2", [
      unitId,
      userId,
    ])
  ).rows[0]?.role as string | undefined;

async function accept(invitationId: string, name: string) {
  const client = new TestClient(stack.baseUrl);
  const res = await ok(
    client.request("POST", `/api/v1/invitations/${invitationId}/accept`, {
      name,
      password: "another-long-password",
    }),
  );
  return { client, id: res.user.id as string };
}

async function invite(from: TestClient, email: string, role: string, name: string) {
  const inv = await ok(from.request("POST", "/api/v1/invitations", { email, role }));
  return accept(inv.id, name);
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
  // Only the Lead and Admin roles invite (INVITABLE_ROLES); Lea leads the Editorial team.
  ({ client: lea, id: leaId } = await invite(admin, "lea@example.test", "lead", "Lea Lead"));
  dept = (
    await ok(admin.request("POST", "/api/v1/units", { kind: "department", name: "Product", parentId: null }))
  ).id;
  team = (
    await ok(admin.request("POST", "/api/v1/units", { kind: "team", name: "Editorial", parentId: dept }))
  ).id;
  other = (await ok(admin.request("POST", "/api/v1/units", { kind: "team", name: "Design", parentId: dept })))
    .id;
  await ok(admin.request("POST", `/api/v1/units/${team}/members`, { userId: leaId, role: "lead" }));
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("inviting someone to a team (D-14, R11)", () => {
  it("a lead invites to the team they lead: the invitation names it and one invitation_units row is stored", async () => {
    const inv = await ok(
      lea.request("POST", "/api/v1/invitations", {
        email: "new1@example.test",
        role: "standard",
        unitId: team,
      }),
    );
    expect(inv.unit).toEqual({ id: team, name: "Editorial" });
    const rows = await unitRowOf(inv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organization_id: orgId, unit_id: team, created_by: leaId });
    const [created] = (await audit("invitation.created")).filter((r) => r.resource_id === inv.id);
    expect(created.metadata).toMatchObject({ unitId: team });

    const list = await ok(admin.request("GET", "/api/v1/invitations"));
    const listed = list.invitations.find((i: { id: string }) => i.id === inv.id);
    expect(listed.unit).toEqual({ id: team, name: "Editorial" });
  });

  it("on acceptance the person joins the team as a member, audited with the inviter as actor", async () => {
    const inv = await ok(
      lea.request("POST", "/api/v1/invitations", {
        email: "new2@example.test",
        role: "standard",
        unitId: team,
      }),
    );
    const { id: newId } = await accept(inv.id, "Nina New");
    expect(await isMember(team, newId)).toBe("member");
    const [joined] = (await audit("unit_membership.added")).filter(
      (r) => r.resource_id === team && r.metadata.userId === newId,
    );
    expect(joined).toMatchObject({
      user_id: leaId,
      actor_id: leaId,
      result: "success",
      organization_id: orgId,
    });
    expect(joined.metadata).toMatchObject({ unitId: team, userId: newId, role: "member", via: "invitation" });
    expect(joined.metadata.invitationId).toBe(inv.id);
    const events = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'units.updated'",
        [`org:${orgId}`],
      )
    ).rows.filter((r) => r.payload.unitId === team && r.payload.action === "members");
    expect(events.length).toBeGreaterThanOrEqual(1);
    const added = (
      await su.query("select added_by from app.unit_memberships where unit_id = $1 and user_id = $2", [
        team,
        newId,
      ])
    ).rows[0];
    expect(added.added_by).toBe(leaId);
  });

  it("a lead cannot invite to a team they do not lead: 403 and no invitation exists", async () => {
    const denied = await fails(
      lea.request("POST", "/api/v1/invitations", {
        email: "new3@example.test",
        role: "standard",
        unitId: other,
      }),
      403,
    );
    expect(denied.details).toMatchObject({ permission: "unit.members.manage" });
    expect(await invitationRows("new3@example.test")).toHaveLength(0);
  });

  it("an admin invites to any unit", async () => {
    const inv = await ok(
      admin.request("POST", "/api/v1/invitations", {
        email: "new4@example.test",
        role: "developer",
        unitId: other,
      }),
    );
    expect(inv.unit).toEqual({ id: other, name: "Design" });
  });

  it("without unitId (Settings › Members) nothing changes: no unit, no row, no team on acceptance", async () => {
    const inv = await ok(
      admin.request("POST", "/api/v1/invitations", { email: "new5@example.test", role: "standard" }),
    );
    expect(inv.unit ?? null).toBeNull();
    expect(await unitRowOf(inv.id)).toHaveLength(0);
    const { id: newId } = await accept(inv.id, "Pat Plain");
    expect(
      (await su.query("select count(*)::int as n from app.unit_memberships where user_id = $1", [newId]))
        .rows[0].n,
    ).toBe(0);
  });

  it("refreshing a pending team invitation without unitId drops the team (the refresher chose the terms)", async () => {
    const inv = await ok(
      lea.request("POST", "/api/v1/invitations", {
        email: "new6@example.test",
        role: "standard",
        unitId: team,
      }),
    );
    expect(await unitRowOf(inv.id)).toHaveLength(1);
    const refreshed = await ok(
      admin.request("POST", "/api/v1/invitations", { email: "new6@example.test", role: "standard" }),
    );
    expect(refreshed.id).toBe(inv.id);
    expect(refreshed.unit ?? null).toBeNull();
    expect(await unitRowOf(inv.id)).toHaveLength(0);
  });

  it("if the inviter stopped leading the team before acceptance, the person joins the organization only (audited skip)", async () => {
    const inv = await ok(
      lea.request("POST", "/api/v1/invitations", {
        email: "new7@example.test",
        role: "standard",
        unitId: team,
      }),
    );
    await ok(admin.request("PATCH", `/api/v1/units/${team}/members/${leaId}`, { role: "member" }));
    try {
      const { id: newId } = await accept(inv.id, "Sam Skipped");
      expect(await isMember(team, newId)).toBeUndefined();
      expect(
        (
          await su.query("select 1 from app.org_members where organization_id = $1 and user_id = $2", [
            orgId,
            newId,
          ])
        ).rowCount,
      ).toBe(1);
      const [skipped] = (await audit("invitation.unit_skipped")).filter((r) => r.resource_id === inv.id);
      expect(skipped).toMatchObject({ result: "success", organization_id: orgId });
      expect(skipped.metadata).toMatchObject({
        invitationId: inv.id,
        unitId: team,
        reason: "inviter_lost_access",
      });
    } finally {
      await ok(admin.request("PATCH", `/api/v1/units/${team}/members/${leaId}`, { role: "lead" }));
    }
  });

  it("if the team was deleted, its row went with it and there is nothing to join", async () => {
    const temp = (
      await ok(admin.request("POST", "/api/v1/units", { kind: "team", name: "Temp", parentId: dept }))
    ).id;
    const inv = await ok(
      admin.request("POST", "/api/v1/invitations", {
        email: "new8@example.test",
        role: "standard",
        unitId: temp,
      }),
    );
    await ok(admin.request("DELETE", `/api/v1/units/${temp}`));
    expect(await unitRowOf(inv.id)).toHaveLength(0);
    const { id: newId } = await accept(inv.id, "Gus Gone");
    expect(
      (await su.query("select count(*)::int as n from app.unit_memberships where user_id = $1", [newId]))
        .rows[0].n,
    ).toBe(0);
    expect((await audit("invitation.unit_skipped")).filter((r) => r.resource_id === inv.id)).toHaveLength(0);
  });

  it("organization B cannot reference A's unit: 404 at create, no invitation", async () => {
    const { id: zedId, client: zed } = await invite(admin, "zed@example.test", "developer", "Zed");
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
      orgB,
      `evil-${orgB}`,
    ]);
    await su.query("delete from auth.member where user_id = $1", [zedId]);
    await su.query("delete from app.org_members where user_id = $1", [zedId]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
      orgB,
      zedId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Zed', 'admin')",
      [orgB, zedId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, zedId]);

    const err = await fails(
      zed.request("POST", "/api/v1/invitations", {
        email: "new9@example.test",
        role: "standard",
        unitId: team,
      }),
      404,
    );
    expect(err.code).toBe("unit_not_found");
    expect(await invitationRows("new9@example.test")).toHaveLength(0);
  });
});
