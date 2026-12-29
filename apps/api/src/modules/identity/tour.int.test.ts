import { randomUUID } from "node:crypto";
import { MeResponse } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * 35-01 (D-11, POS-07): the guided tour's per-person state, two nullable columns on the person's own
 * `app.person_preferences` row (one per person × organization). Set with `PUT /api/v1/me/tour`, returned on
 * `GET /api/v1/me` as `tour: { state, at }`, null until the person finishes or skips the tour. Owner-only (the
 * RESTRICTIVE owner backstop) and per organization (the tenant policy); never audited (35-RESEARCH A4).
 */

const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let ana: TestClient;
let anaId: string;

// biome-ignore lint/suspicious/noExplicitAny: test helper returns loosely typed JSON bodies
const body = (r: { body: unknown }) => r.body as any;

const invite = async (email: string, name: string) => {
  const inv = await admin.request("POST", "/api/v1/invitations", { email, role: "standard" });
  expect(inv.status).toBe(200);
  const client = new TestClient(stack.baseUrl);
  const accepted = await client.request("POST", `/api/v1/invitations/${body(inv).id}/accept`, {
    name,
    password: "another-long-password",
  });
  expect(accepted.status).toBe(200);
  return { client, id: body(accepted).user.id as string };
};

const tourRows = async (userId: string) =>
  (
    await su.query(
      "select organization_id, tour_state, tour_at from app.person_preferences where user_id = $1 order by organization_id",
      [userId],
    )
  ).rows as Array<{ organization_id: string; tour_state: string | null; tour_at: Date | null }>;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN });
  expect(setup.status).toBe(200);
  orgId = body(setup).organization.id;
  ({ client: sam, id: samId } = await invite("sam@example.test", "Sam Lee"));
  ({ client: ana, id: anaId } = await invite("ana@example.test", "Ana Gil"));
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the person's guided tour state (35-01, D-11)", () => {
  it("tracer: null on /me until set; PUT stores it on the owner's row and /me returns it; the last write wins", async () => {
    const before = await sam.request("GET", "/api/v1/me");
    expect(before.status).toBe(200);
    expect(body(before).tour).toBeNull();

    const done = await sam.request("PUT", "/api/v1/me/tour", { state: "done" });
    expect(done.status).toBe(200);
    expect(MeResponse.safeParse(body(done)).success).toBe(true);
    expect(body(done)).toMatchObject({ user: { id: samId }, organization: { id: orgId } });
    expect(body(done).tour.state).toBe("done");
    expect(new Date(body(done).tour.at).toISOString()).toBe(body(done).tour.at);
    expect(body(done).personalAgents).toBeDefined();

    const again = await sam.request("GET", "/api/v1/me");
    expect(body(again).tour).toEqual(body(done).tour);

    const skipped = await sam.request("PUT", "/api/v1/me/tour", { state: "skipped" });
    expect(skipped.status).toBe(200);
    expect(body(skipped).tour.state).toBe("skipped");
    expect(Date.parse(body(skipped).tour.at)).toBeGreaterThanOrEqual(Date.parse(body(done).tour.at));
    expect(body(await sam.request("GET", "/api/v1/me")).tour).toEqual(body(skipped).tour);

    const rows = await tourRows(samId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organization_id: orgId, tour_state: "skipped" });
  });

  it("refuses any other body with 400 invalid_tour_state and stores nothing", async () => {
    for (const payload of [{ state: "later" }, {}, { state: "done", extra: 1 }]) {
      const res = await ana.request("PUT", "/api/v1/me/tour", payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(body(res).error.code, JSON.stringify(payload)).toBe("invalid_tour_state");
    }
    expect(await tourRows(anaId)).toEqual([]);
    expect(body(await ana.request("GET", "/api/v1/me")).tour).toBeNull();
  });

  it("another member never reads it: Ana's /me shows her own null tour and the admin's /me is unchanged", async () => {
    const adminBefore = body(await admin.request("GET", "/api/v1/me")).tour;
    expect(body(await sam.request("PUT", "/api/v1/me/tour", { state: "done" })).tour.state).toBe("done");
    const anaMe = await ana.request("GET", "/api/v1/me");
    expect(anaMe.status).toBe(200);
    expect(body(anaMe).user.id).toBe(anaId);
    expect(body(anaMe).tour).toBeNull();
    expect(adminBefore).toBeNull();
    expect(body(await admin.request("GET", "/api/v1/me")).tour).toBeNull();
  });

  it("through the app role, Ana can neither read nor change Sam's row, and another organization never sees it", async () => {
    const { db } = stack.built.core;
    const asAna = await db.withTenant({ organizationId: orgId, userId: anaId }, async (tx) => {
      const read = await tx.execute(
        sql`select tour_state from app.person_preferences where user_id = ${samId}::uuid`,
      );
      const updated = await tx.execute(
        sql`update app.person_preferences set tour_state = 'skipped', tour_at = now() where user_id = ${samId}::uuid returning user_id`,
      );
      return { read: read.rows.length, updated: updated.rows.length };
    });
    expect(asAna).toEqual({ read: 0, updated: 0 });
    expect((await tourRows(samId))[0]?.tour_state).toBe("done");
    // The control: the same read as Sam himself finds his row, so the 0 above is the policy, not the query.
    const asSam = await db.withTenant({ organizationId: orgId, userId: samId }, async (tx) =>
      (
        await tx.execute(sql`select tour_state from app.person_preferences where user_id = ${samId}::uuid`)
      ).rows.map((r) => r.tour_state),
    );
    expect(asSam).toEqual(["done"]);

    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
      orgB,
      `other-${orgB}`,
    ]);
    const inB = await db.withTenant({ organizationId: orgB, userId: null }, async (tx) => {
      const read = await tx.execute(
        sql`select tour_state from app.person_preferences where user_id = ${samId}::uuid`,
      );
      return read.rows.length;
    });
    expect(inB).toBe(0);
  });

  it("is per organization: the same person in another organization reads null, and that organization holds no row until they write", async () => {
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Second Org', $2)", [
      orgB,
      `second-${orgB}`,
    ]);
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'member')", [
      orgB,
      samId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Sam', 'standard')",
      [orgB, samId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, samId]);
    const countInB = async () =>
      (
        await su.query("select count(*)::int as n from app.person_preferences where organization_id = $1", [
          orgB,
        ])
      ).rows[0].n as number;
    try {
      const me = await sam.request("GET", "/api/v1/me");
      expect(me.status).toBe(200);
      expect(body(me).organization.id).toBe(orgB);
      expect(body(me).tour).toBeNull();
      expect(await countInB()).toBe(0);

      const set = await sam.request("PUT", "/api/v1/me/tour", { state: "skipped" });
      expect(set.status).toBe(200);
      expect(body(set).tour.state).toBe("skipped");
      expect(await countInB()).toBe(1);
    } finally {
      await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [
        orgId,
        samId,
      ]);
    }
    // The first organization's row is untouched by the write in the second.
    expect(body(await sam.request("GET", "/api/v1/me")).tour.state).toBe("done");
  });

  it("an unauthenticated PUT answers 401 and stores nothing", async () => {
    const before = (await su.query("select count(*)::int as n from app.person_preferences")).rows[0].n;
    const anon = new TestClient(stack.baseUrl);
    const res = await anon.request("PUT", "/api/v1/me/tour", { state: "done" });
    expect(res.status).toBe(401);
    expect((await su.query("select count(*)::int as n from app.person_preferences")).rows[0].n).toBe(before);
  });

  it("is independent of the other preferences: the tour leaves the zone and digest alone, and the zone leaves the tour alone", async () => {
    expect((await ana.request("PUT", "/api/v1/me/time-zone", { timeZone: "Europe/Madrid" })).status).toBe(
      200,
    );
    await su.query(
      "update app.person_preferences set digest_enabled = true, digest_time = '07:30' where user_id = $1 and organization_id = $2",
      [anaId, orgId],
    );
    const prefs = async () =>
      (
        await su.query(
          "select time_zone, digest_enabled, digest_time, tour_state, tour_at from app.person_preferences where user_id = $1 and organization_id = $2",
          [anaId, orgId],
        )
      ).rows[0];

    expect((await ana.request("PUT", "/api/v1/me/tour", { state: "done" })).status).toBe(200);
    const afterTour = await prefs();
    expect(afterTour).toMatchObject({
      time_zone: "Europe/Madrid",
      digest_enabled: true,
      digest_time: "07:30",
      tour_state: "done",
    });
    expect(afterTour.tour_at).toBeInstanceOf(Date);

    const zone = await ana.request("PUT", "/api/v1/me/time-zone", { timeZone: "America/New_York" });
    expect(zone.status).toBe(200);
    expect(body(zone).tour.state).toBe("done");
    const afterZone = await prefs();
    expect(afterZone).toMatchObject({ time_zone: "America/New_York", tour_state: "done" });
    expect(afterZone.tour_at).toEqual(afterTour.tour_at);
  });

  it("is never audited: a tour write adds no audit_events row (35-RESEARCH A4)", async () => {
    const count = async () =>
      (
        await su.query(
          "select count(*)::int as n from app.audit_events where organization_id = $1 and (actor_id = $2 or resource_id = $2::text)",
          [orgId, samId],
        )
      ).rows[0].n as number;
    const before = await count();
    expect((await sam.request("PUT", "/api/v1/me/tour", { state: "skipped" })).status).toBe(200);
    expect(await count()).toBe(before);
    const tourAudits = await su.query(
      "select count(*)::int as n from app.audit_events where action ilike '%tour%'",
    );
    expect(tourAudits.rows[0].n).toBe(0);
  });
});
