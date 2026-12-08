import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, addPerson, addRoute, addTerms, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.19-07 Task 1 (D-01, D-02, D-04, D-05; ADR-0054): a manager shapes groups, people and pay routes; every member reads
 * exactly their own HR record through `GET /hr/me`, on real PostgreSQL. Writes are managers' only, another organization
 * sees nothing, and the audit rows carry ids and field names only. Every name and amount is fictional.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const SECRET_NOTE = "Prefers transfers on Fridays";

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let orgId: string;
let member: TestClient;
let memberId: string;
let nobody: TestClient;
let payer2Id: string;
let other: TestClient;
let routeId: string;
let groupId: string;
let p1: Json;
let p2: Json;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const send = (as: TestClient, method: "POST" | "PUT" | "PATCH", path: string, body: Json) =>
  as.request(method, `/api/v1${path}`, body);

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
  ({ client: nobody } = await addMember(stack, admin, "Nell Moss"));
  ({ userId: payer2Id } = await addMember(stack, admin, "Otto Lane"));
  const outsider = await addMember(stack, admin, "Bea Other");
  other = outsider.client;
  await moveToNewOrganization(su, outsider.userId, "admin");

  routeId = (await addRoute(admin, { name: "Direct EUR" })).id as string;
  p1 = await addPerson(admin, { displayName: "Quillon Vasquez" });
  p2 = await addPerson(admin, { displayName: "Milo Brand", userId: memberId, startDate: "2025-01-01" });
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("a manager shapes groups, people and routes", () => {
  it("creates group G, puts P2 in it, edits P2 and the route; each change reads back", async () => {
    const created = await send(admin, "POST", "/hr/groups", {
      name: "Remote",
      defaultRouteId: routeId,
      timePolicy: "deduct",
      currency: "EUR",
      ladder: [
        { name: "Junior", requiresApproval: false },
        { name: "Senior", requiresApproval: true },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    groupId = (created.body as Json).id;
    expect(created.body).toMatchObject({
      name: "Remote",
      defaultRouteId: routeId,
      timePolicy: "deduct",
      currency: "EUR",
      ladder: [
        { name: "Junior", requiresApproval: false },
        { name: "Senior", requiresApproval: true },
      ],
      archivedAt: null,
    });
    const renamed = await send(admin, "PATCH", `/hr/groups/${groupId}`, { name: "Remote team" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ id: groupId, name: "Remote team", timePolicy: "deduct" });
    const groups = await get(member, "/hr/groups");
    expect(groups.status).toBe(200);
    expect((groups.body as unknown as Json[]).map((g) => g.name)).toEqual(["Remote team"]);

    const put = await send(admin, "PUT", `/hr/people/${p2.id}/groups`, { groupIds: [groupId] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toMatchObject({ id: p2.id, groupIds: [groupId] });

    const patched = await send(admin, "PATCH", `/hr/people/${p2.id}`, {
      notes: SECRET_NOTE,
      endDate: "2031-12-31",
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const back = (await get(admin, `/hr/people/${p2.id}`)).body as Json;
    expect(back).toMatchObject({ notes: SECRET_NOTE, endDate: "2031-12-31", groupIds: [groupId] });

    const route = await send(admin, "PATCH", `/hr/pay-routes/${routeId}`, { payerUserId: payer2Id });
    expect(route.status, JSON.stringify(route.body)).toBe(200);
    const routes = (await get(admin, "/hr/pay-routes")).body as unknown as Json[];
    expect(routes.find((r) => r.id === routeId)).toMatchObject({ payerUserId: payer2Id, kind: "direct" });
  });

  it("archives a group instead of deleting it; an archived group cannot be assigned", async () => {
    const spare = (
      await send(admin, "POST", "/hr/groups", { name: "Spare", timePolicy: "monitor", currency: "USD" })
    ).body as Json;
    const archived = await send(admin, "PATCH", `/hr/groups/${spare.id}`, { archived: true });
    expect(archived.status).toBe(200);
    expect((archived.body as Json).archivedAt).not.toBeNull();
    expect(
      (await send(admin, "PUT", `/hr/people/${p1.id}/groups`, { groupIds: [spare.id] })).body,
    ).toMatchObject({ error: { code: "group_not_found" } });
    const restored = await send(admin, "PATCH", `/hr/groups/${spare.id}`, { archived: false });
    expect((restored.body as Json).archivedAt).toBeNull();
    // An empty set clears the groups.
    expect((await send(admin, "PUT", `/hr/people/${p1.id}/groups`, { groupIds: [spare.id] })).status).toBe(
      200,
    );
    const cleared = await send(admin, "PUT", `/hr/people/${p1.id}/groups`, { groupIds: [] });
    expect((cleared.body as Json).groupIds).toEqual([]);
  });

  it("refuses incoherent edits", async () => {
    // A funding currency other than the pay currency needs an FX source (the merged route is re-checked).
    const fx = await send(admin, "PATCH", `/hr/pay-routes/${routeId}`, { fundingCurrency: "USD" });
    expect(fx.status, JSON.stringify(fx.body)).toBe(400);
    const ghost = "00000000-0000-4000-8000-000000000001";
    expect(
      (await send(admin, "PATCH", `/hr/pay-routes/${routeId}`, { payerUserId: ghost })).body,
    ).toMatchObject({
      error: { code: "member_not_found" },
    });
    // One account links at most one person.
    const dup = await send(admin, "PATCH", `/hr/people/${p1.id}`, { userId: memberId });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: { code: "user_already_linked" } });
    // Dates stay in order against the stored row; a start date is required.
    expect((await send(admin, "PATCH", `/hr/people/${p2.id}`, { startDate: "2032-06-01" })).status).toBe(400);
    expect((await send(admin, "PATCH", `/hr/people/${p2.id}`, { startDate: null })).status).toBe(400);
    // A group's default route must be a live route of the tenant.
    expect(
      (await send(admin, "PATCH", `/hr/groups/${groupId}`, { defaultRouteId: ghost })).body,
    ).toMatchObject({
      error: { code: "route_not_found" },
    });
    expect((await send(admin, "PATCH", `/hr/groups/${ghost}`, { name: "X" })).status).toBe(404);
    expect((await send(admin, "PATCH", `/hr/pay-routes/${ghost}`, { name: "X" })).status).toBe(404);
    expect((await send(admin, "PATCH", `/hr/people/${ghost}`, { notes: "x" })).status).toBe(404);
  });
});

describe("GET /hr/me", () => {
  it("M reads P2, the terms in force today and their payments; N has no record", async () => {
    const empty = await get(member, "/hr/me");
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(empty.body).toMatchObject({ person: { id: p2.id }, currentTerms: null, payments: [] });

    await addTerms(admin, p2.id, { effectiveFrom: "2025-01-01", amountMinor: 200_000 });
    const mid = await addTerms(admin, p2.id, { effectiveFrom: "2026-01-01", amountMinor: 250_000 });
    // A correction of the row in force replaces it; a future row is not in force yet.
    const fixed = await addTerms(admin, p2.id, {
      effectiveFrom: "2026-01-01",
      amountMinor: 260_000,
      corrects: mid.id,
    });
    await addTerms(admin, p2.id, { effectiveFrom: "2099-01-01", amountMinor: 999_999 });

    const me = await get(member, "/hr/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      person: { id: p2.id, userId: memberId, groupIds: [groupId] },
      currentTerms: { id: fixed.id, amountMinor: 260_000 },
      payments: [],
    });

    const none = await get(nobody, "/hr/me");
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ person: null, currentTerms: null, payments: [] });
  });

  it("lists the person's live payouts with period, route and status, newest first", async () => {
    const insertMonth = async (period: string) =>
      (
        await su.query(
          `insert into app.hr_months (organization_id, period, status, confirmation_seq)
           values ($1, $2, 'confirmed', 2) returning id`,
          [orgId, period],
        )
      ).rows[0].id as string;
    const m1 = await insertMonth("2031-01");
    const m2 = await insertMonth("2031-02");
    for (const [monthId, period] of [
      [m1, "2031-01"],
      [m2, "2031-02"],
    ] as const) {
      await su.query(
        `insert into app.hr_ledger (organization_id, month_id, period, person_id, route_id, kind, stage, amount_minor,
           currency, breakdown, source, confirmation_seq)
         values ($1, $2, $3, $4, $5, 'base', 'confirmed', 260000, 'EUR', 'Monthly', 'terms', 2)`,
        [orgId, monthId, period, p2.id, routeId],
      );
    }
    const payout = async (monthId: string, seq: number, status: string) =>
      su.query(
        `insert into app.hr_payouts (organization_id, month_id, route_id, person_id, confirmation_seq, payee_label,
           operator_user_id, amount_minor, currency, status, paid_at)
         values ($1, $2, $3, $4, $5, 'Milo Brand', $6, 260000, 'EUR', $7, $8)`,
        [
          orgId,
          monthId,
          routeId,
          p2.id,
          seq,
          payer2Id,
          status,
          status === "paid" ? "2031-01-28T10:00:00Z" : null,
        ],
      );
    // The first confirmation of January was reopened (void); the second one was paid.
    await payout(m1, 1, "void");
    await payout(m1, 2, "paid");
    await payout(m2, 2, "pending");

    const me = (await get(member, "/hr/me")).body as Json;
    expect(me.payments).toMatchObject([
      { monthId: m2, period: "2031-02", routeName: "Direct EUR", status: "pending", paidAt: null },
      { monthId: m1, period: "2031-01", routeName: "Direct EUR", status: "paid", amountMinor: 260_000 },
    ]);
    expect(me.payments[1].paidAt).toBe("2031-01-28T10:00:00.000Z");
    // Nobody else's payouts: N and the manager (reading as themselves) have no record.
    expect(((await get(admin, "/hr/me")).body as Json).payments).toEqual([]);
  });
});

describe("only managers write; M never sees P1", () => {
  it("non-managers get 403 on every write", async () => {
    const writes: [method: "POST" | "PUT" | "PATCH", path: string, body: Json][] = [
      ["POST", "/hr/groups", { name: "Mine", timePolicy: "monitor", currency: "EUR" }],
      ["PATCH", `/hr/groups/${groupId}`, { name: "Mine" }],
      ["PUT", `/hr/people/${p2.id}/groups`, { groupIds: [] }],
      ["PATCH", `/hr/people/${p2.id}`, { notes: "mine" }],
      ["PATCH", `/hr/pay-routes/${routeId}`, { payerUserId: memberId }],
    ];
    for (const [method, path, body] of writes) {
      for (const as of [member, nobody]) {
        const res = await send(as, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(res.body).toMatchObject({ error: { code: "manager_only" } });
      }
    }
  });

  it("M reads only P2 through every route", async () => {
    expect((await get(member, `/hr/people/${p1.id}`)).status).toBe(404);
    expect((await get(member, `/hr/people/${p1.id}/terms`)).status).toBe(404);
    const me = JSON.stringify((await get(member, "/hr/me")).body);
    expect(me).not.toContain(p1.id);
    expect(me).not.toContain("Quillon");
  });
});

describe("tenant isolation", () => {
  it("another organization sees no group, person or route and cannot edit them", async () => {
    expect((await get(other, "/hr/groups")).body).toEqual([]);
    expect((await get(other, "/hr/me")).body).toEqual({ person: null, currentTerms: null, payments: [] });
    expect((await send(other, "PATCH", `/hr/groups/${groupId}`, { name: "Taken" })).status).toBe(404);
    expect((await send(other, "PATCH", `/hr/people/${p1.id}`, { notes: "Taken" })).status).toBe(404);
    expect((await send(other, "PUT", `/hr/people/${p1.id}/groups`, { groupIds: [] })).status).toBe(404);
    expect((await send(other, "PATCH", `/hr/pay-routes/${routeId}`, { name: "Taken" })).status).toBe(404);
  });
});

describe("audit", () => {
  it("group, person and route edits are audited with ids and field names only", async () => {
    const rows = (
      await su.query(
        "select action, metadata from app.audit_events where action like 'hr.%' order by occurred_at, id",
      )
    ).rows as Json[];
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "hr.group_created",
        "hr.group_updated",
        "hr.person_updated",
        "hr.route_updated",
      ]),
    );
    const personUpdates = rows.filter((r) => r.action === "hr.person_updated").map((r) => r.metadata);
    expect(personUpdates).toContainEqual({ personId: p2.id, changed: ["groupIds"] });
    expect(personUpdates).toContainEqual({ personId: p2.id, changed: ["endDate", "notes"] });
    expect(rows.find((r) => r.action === "hr.route_updated")?.metadata).toEqual({
      routeId,
      changed: ["payerUserId"],
    });
    const text = JSON.stringify(rows);
    expect(text).not.toContain("Fridays");
    expect(text).not.toContain("Remote");
    expect(text).not.toContain("Quillon");
  });
});
