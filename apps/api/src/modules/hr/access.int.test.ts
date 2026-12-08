import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addRoute, addTerms, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.19-06 (D-02, D-03, D-24, D-25, D-40, PD-08; ADR-0054): who reads and writes HR people, pay routes and terms, on
 * real PostgreSQL. Managers (`hr.manage`, admins by default or delegated by a user allow rule) see everyone through the
 * HR lens; a member linked to a person reads that person and their terms and nobody else; another organization sees
 * nothing. Audit rows carry ids only. Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SECRET_AMOUNT = 123_457;
const SECRET_NAME = "Quillon Vasquez";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let member: TestClient;
let memberId: string;
let delegate: TestClient;
let delegateId: string;
let payer: TestClient;
let payerId: string;
let other: TestClient;
let routeId: string;
let p1: Json;
let p2: Json;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const post = (as: TestClient, path: string, body: Json) => as.request("POST", `/api/v1${path}`, body);

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: orgId } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ client: member, userId: memberId } = await addMember(stack, admin, "Milo Brand"));
  ({ client: delegate, userId: delegateId } = await addMember(stack, admin, "Nora Quist"));
  ({ client: payer, userId: payerId } = await addMember(stack, admin, "Otto Lane"));
  const outsider = await addMember(stack, admin, "Bea Other");
  other = outsider.client;
  await moveToNewOrganization(su, outsider.userId, "admin");
  // D-25: hr.manage is delegable; an admin's "HR managers" card writes exactly this user allow rule (plan 07).
  await su.query(
    `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
     values ($1, 'user', $2, 'hr.manage', 'allow')`,
    [orgId, delegateId],
  );
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("HR access before anything exists", () => {
  it("GET /hr/access tells each caller what they may see", async () => {
    const a = await get(admin, "/hr/access");
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toEqual({
      setUp: false,
      manager: true,
      operator: false,
      hasRecord: false,
      agentId: null,
      canManageManagers: true,
    });
    const m = await get(member, "/hr/access");
    expect(m.body).toMatchObject({
      manager: false,
      operator: false,
      hasRecord: false,
      canManageManagers: false,
    });
    expect((await get(delegate, "/hr/access")).body).toMatchObject({
      manager: true,
      canManageManagers: false,
    });
  });
});

describe("a manager creates a route, people and terms", () => {
  it("creates route R, P1 without an account and P2 linked to M, and appends terms to both", async () => {
    const route = await addRoute(admin, { name: "Direct EUR", payerUserId: payerId });
    routeId = route.id as string;
    expect(route).toMatchObject({
      kind: "direct",
      payCurrency: "EUR",
      payerUserId: payerId,
      intermediaryUserId: null,
      commissionPercent: "0",
      commissionFixedMinor: 0,
      archivedAt: null,
    });
    p1 = await addPerson(admin, { displayName: SECRET_NAME, notes: "Paid in cash" });
    expect(p1).toMatchObject({ userId: null, displayName: SECRET_NAME, status: "active", groupIds: [] });
    p2 = await addPerson(admin, { displayName: "Milo Brand", userId: memberId });
    expect(p2.userId).toBe(memberId);

    const t1 = await addTerms(admin, p1.id, { amountMinor: SECRET_AMOUNT, routeId, reason: "Initial offer" });
    expect(t1).toMatchObject({
      personId: p1.id,
      basis: "monthly",
      amountMinor: SECRET_AMOUNT,
      routeId,
      corrects: null,
    });
    const t2 = await addTerms(admin, p2.id, { amountMinor: 200_000 });
    // A correction is a new row that names the one it corrects (D-03); nothing is updated.
    const t2b = await addTerms(admin, p2.id, { amountMinor: 210_000, corrects: t2.id });
    expect(t2b.corrects).toBe(t2.id);
    const terms = await get(admin, `/hr/people/${p2.id}/terms`);
    expect((terms.body as Json).map((t: Json) => t.amountMinor)).toEqual([200_000, 210_000]);

    const list = await get(admin, "/hr/people");
    expect(list.status).toBe(200);
    expect((list.body as Json).map((p: Json) => p.id).sort()).toEqual([p1.id, p2.id].sort());
  });

  it("refuses incoherent writes", async () => {
    // A linked member must be an active member of this organization, and has at most one person.
    expect((await post(admin, "/hr/people", { displayName: "Dup", userId: memberId })).status).toBe(409);
    const ghost = "00000000-0000-4000-8000-000000000001";
    expect((await post(admin, "/hr/people", { displayName: "Ghost", userId: ghost })).body).toMatchObject({
      error: { code: "member_not_found" },
    });
    expect(
      (
        await post(admin, "/hr/pay-routes", {
          name: "X",
          kind: "direct",
          payCurrency: "EUR",
          payByDay: 28,
          payerUserId: ghost,
        })
      ).body,
    ).toMatchObject({
      error: { code: "member_not_found" },
    });
    // Terms name an existing route and a correction names a row of the same person.
    expect(
      (
        await post(admin, `/hr/people/${p1.id}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          amountMinor: 1,
          currency: "EUR",
          routeId: ghost,
        })
      ).body,
    ).toMatchObject({ error: { code: "route_not_found" } });
    const [otherTerms] = (await get(admin, `/hr/people/${p2.id}/terms`)).body as unknown as Json[];
    expect(
      (
        await post(admin, `/hr/people/${p1.id}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          amountMinor: 1,
          currency: "EUR",
          corrects: otherTerms!.id,
        })
      ).body,
    ).toMatchObject({ error: { code: "terms_not_found" } });
    expect(
      (
        await post(admin, `/hr/people/${ghost}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          amountMinor: 1,
          currency: "EUR",
        })
      ).status,
    ).toBe(404);
    // Contract refinements: invoice terms carry no amount; a monthly one needs one.
    expect(
      (
        await post(admin, `/hr/people/${p1.id}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          currency: "EUR",
        })
      ).status,
    ).toBe(400);
  });

  it("a terms row is never updated, even by the database role the API uses", async () => {
    await expect(
      su.query("set role ocw_app; update app.hr_terms set amount_minor = 1; reset role"),
    ).rejects.toThrow(/permission denied/);
    await su.query("reset role");
  });
});

describe("a member reads only their own person", () => {
  it("M: list 403, own person and terms 200, anyone else 404, writes 403", async () => {
    const list = await get(member, "/hr/people");
    expect(list.status).toBe(403);
    expect(list.body).toMatchObject({ error: { code: "manager_only" } });
    const mine = await get(member, `/hr/people/${p2.id}`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body).toMatchObject({ id: p2.id, userId: memberId });
    const terms = await get(member, `/hr/people/${p2.id}/terms`);
    expect(terms.status).toBe(200);
    expect((terms.body as unknown as Json[]).length).toBe(2);
    expect((await get(member, `/hr/people/${p1.id}`)).status).toBe(404);
    expect((await get(member, `/hr/people/${p1.id}/terms`)).status).toBe(404);
    const write = await post(member, "/hr/people", { displayName: "Nope" });
    expect(write.status).toBe(403);
    expect(write.body).toMatchObject({ error: { code: "manager_only" } });
    expect(
      (
        await post(member, `/hr/people/${p2.id}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          amountMinor: 1,
          currency: "EUR",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post(member, "/hr/pay-routes", {
          name: "Mine",
          kind: "direct",
          payCurrency: "EUR",
          payByDay: 28,
        })
      ).status,
    ).toBe(403);
    // Routes are configuration every member reads (D-24).
    const routes = await get(member, "/hr/pay-routes");
    expect(routes.status).toBe(200);
    expect((routes.body as unknown as Json[]).map((r) => r.id)).toEqual([routeId]);
  });

  it("GET /hr/access: M has a record, the payer operates a route", async () => {
    expect((await get(member, "/hr/access")).body).toMatchObject({
      manager: false,
      hasRecord: true,
      operator: false,
    });
    expect((await get(payer, "/hr/access")).body).toMatchObject({
      manager: false,
      hasRecord: false,
      operator: true,
    });
  });

  it("a member delegated hr.manage by a user allow rule sees everyone (D-25)", async () => {
    const list = await get(delegate, "/hr/people");
    expect(list.status).toBe(200);
    expect((list.body as unknown as Json[]).map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort());
    expect((await get(delegate, `/hr/people/${p1.id}/terms`)).status).toBe(200);
  });
});

describe("tenant isolation", () => {
  it("another organization's admin gets 404 for P1 and an empty list", async () => {
    const list = await get(other, "/hr/people");
    expect(list.status).toBe(200);
    expect(list.body).toEqual([]);
    expect((await get(other, `/hr/people/${p1.id}`)).status).toBe(404);
    expect((await get(other, `/hr/people/${p1.id}/terms`)).status).toBe(404);
    expect((await get(other, "/hr/pay-routes")).body).toEqual([]);
    expect(
      (
        await post(other, `/hr/people/${p1.id}/terms`, {
          effectiveFrom: "2031-02-01",
          basis: "monthly",
          amountMinor: 1,
          currency: "EUR",
        })
      ).status,
    ).toBe(404);
  });
});

describe("audit", () => {
  it("hr.* rows carry ids only, never a name, an amount or a note", async () => {
    const rows = (
      await su.query(
        "select action, resource_id, metadata from app.audit_events where action like 'hr.%' order by occurred_at, id",
      )
    ).rows as Json[];
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining(["hr.route_created", "hr.person_created", "hr.terms_added"]),
    );
    const text = JSON.stringify(rows);
    expect(text).not.toContain("Quillon");
    expect(text).not.toContain(String(SECRET_AMOUNT));
    expect(text).not.toContain("cash");
    expect(text).not.toContain("Initial offer");
    for (const r of rows) {
      for (const key of Object.keys(r.metadata ?? {})) {
        expect(["personId", "routeId", "termsId", "basis", "kind", "linked", "corrects"]).toContain(key);
      }
    }
  });
});
