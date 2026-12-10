import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
// The public interface, as reminders, scheduled tasks, the digest and agent turns import it.
import { personTimeZone } from "../identity";

/**
 * 07.24-11 (D-18, D-32, AGS2-05): the person's IANA time zone, one `app.person_preferences` row per person ×
 * organization. Set with `PUT /api/v1/me/time-zone`, returned on `GET /api/v1/me`, validated by `isKnownTimeZone`
 * (400 `invalid_time_zone`), audited with ids only and isolated per person and per organization.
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

const rowsOf = async (userId: string) =>
  (
    await su.query(
      "select organization_id, time_zone from app.person_preferences where user_id = $1 order by organization_id",
      [userId],
    )
  ).rows as Array<{ organization_id: string; time_zone: string | null }>;

const auditRows = async (userId: string) =>
  (
    await su.query(
      "select organization_id, user_id, actor_id, resource_type, resource_id, session_id, metadata from app.audit_events where action = 'person.time_zone_updated' and resource_id = $1 order by occurred_at",
      [userId],
    )
  ).rows as Array<Record<string, unknown> & { metadata: Record<string, unknown> }>;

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

describe("the person's time zone (07.24-11, D-18, D-32)", () => {
  it("is null on /me until set; PUT upserts one row and /me returns it; a second PUT replaces it", async () => {
    const before = await sam.request("GET", "/api/v1/me");
    expect(before.status).toBe(200);
    expect(body(before).timeZone).toBeNull();

    const set = await sam.request("PUT", "/api/v1/me/time-zone", { timeZone: "Europe/Madrid" });
    expect(set.status).toBe(200);
    expect(body(set)).toMatchObject({
      user: { id: samId },
      organization: { id: orgId },
      timeZone: "Europe/Madrid",
    });
    expect(body(set).personalAgents).toBeDefined();
    expect(body(await sam.request("GET", "/api/v1/me")).timeZone).toBe("Europe/Madrid");

    const replaced = await sam.request("PUT", "/api/v1/me/time-zone", { timeZone: "America/New_York" });
    expect(replaced.status).toBe(200);
    expect(body(replaced).timeZone).toBe("America/New_York");
    expect(body(await sam.request("GET", "/api/v1/me")).timeZone).toBe("America/New_York");
    expect(await rowsOf(samId)).toEqual([{ organization_id: orgId, time_zone: "America/New_York" }]);
  });

  it("refuses an unknown, oversized or malformed zone with 400 and stores nothing", async () => {
    const auditBefore = (await auditRows(anaId)).length;
    const unknown = await ana.request("PUT", "/api/v1/me/time-zone", { timeZone: "Mars/Base" });
    expect(unknown.status).toBe(400);
    expect(body(unknown).error.code).toBe("invalid_time_zone");

    const long = await ana.request("PUT", "/api/v1/me/time-zone", { timeZone: `Europe/${"x".repeat(58)}` });
    expect(long.status).toBe(400);
    expect(body(long).error.code).toBe("invalid_time_zone");

    const offset = await ana.request("PUT", "/api/v1/me/time-zone", { timeZone: "+02:00" });
    expect(offset.status).toBe(400);
    expect(body(offset).error.code).toBe("invalid_time_zone");

    const extra = await ana.request("PUT", "/api/v1/me/time-zone", {
      timeZone: "Europe/Madrid",
      userId: samId,
    });
    expect(extra.status).toBe(400);

    const missing = await ana.request("PUT", "/api/v1/me/time-zone", {});
    expect(missing.status).toBe(400);

    expect(await rowsOf(anaId)).toEqual([]);
    expect(await auditRows(anaId)).toHaveLength(auditBefore);
    expect(body(await ana.request("GET", "/api/v1/me")).timeZone).toBeNull();
  });

  it("another member never reads it: Ana's /me shows her own null zone after Sam set his", async () => {
    expect(body(await sam.request("GET", "/api/v1/me")).timeZone).toBe("America/New_York");
    const anaMe = await ana.request("GET", "/api/v1/me");
    expect(anaMe.status).toBe(200);
    expect(body(anaMe).user.id).toBe(anaId);
    expect(body(anaMe).timeZone).toBeNull();
    expect(body(await admin.request("GET", "/api/v1/me")).timeZone).toBeNull();
  });

  it("audits person.time_zone_updated once per change, with ids only and never the zone", async () => {
    // Setting the zone already in place is not a change: no write, no audit row.
    const same = await sam.request("PUT", "/api/v1/me/time-zone", { timeZone: "America/New_York" });
    expect(same.status).toBe(200);
    expect(body(same).timeZone).toBe("America/New_York");

    const rows = await auditRows(samId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: orgId,
        user_id: samId,
        actor_id: samId,
        resource_type: "user",
        resource_id: samId,
      });
      expect(row.session_id).toBeTruthy();
      const serialized = JSON.stringify(row.metadata);
      for (const zone of ["Europe/Madrid", "America/New_York", "Madrid", "New_York"]) {
        expect(serialized).not.toContain(zone);
      }
    }
  });

  it("an unauthenticated PUT answers 401 and stores nothing", async () => {
    const anon = new TestClient(stack.baseUrl);
    const res = await anon.request("PUT", "/api/v1/me/time-zone", { timeZone: "Asia/Tokyo" });
    expect(res.status).toBe(401);
    const zones = (await su.query("select time_zone from app.person_preferences")).rows.map(
      (r) => r.time_zone,
    );
    expect(zones).not.toContain("Asia/Tokyo");
  });

  it("is per organization: the same person in another organization reads null, and that organization holds no row", async () => {
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
      orgB,
      `other-${orgB}`,
    ]);
    // Sam joins B too (his membership in A stays) and his session acts in B.
    await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'member')", [
      orgB,
      samId,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Sam', 'standard')",
      [orgB, samId],
    );
    await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, samId]);
    try {
      const inB = await sam.request("GET", "/api/v1/me");
      expect(inB.status).toBe(200);
      expect(body(inB).organization.id).toBe(orgB);
      expect(body(inB).timeZone).toBeNull();
      const bRows = await su.query(
        "select count(*)::int as n from app.person_preferences where organization_id = $1",
        [orgB],
      );
      expect(bRows.rows[0].n).toBe(0);
      expect(await rowsOf(samId)).toEqual([{ organization_id: orgId, time_zone: "America/New_York" }]);
    } finally {
      await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [
        orgId,
        samId,
      ]);
    }
    expect(body(await sam.request("GET", "/api/v1/me")).timeZone).toBe("America/New_York");
  });

  it("other modules read it through identity's public personTimeZone, in a user-less transaction and as the person", async () => {
    const { db } = stack.built.core;
    // The jobs' and the Agent Channel's context: the organization, no user.
    expect(
      await db.withTenant({ organizationId: orgId, userId: null }, (tx) => personTimeZone(tx, samId)),
    ).toBe("America/New_York");
    expect(
      await db.withTenant({ organizationId: orgId, userId: samId }, (tx) => personTimeZone(tx, samId)),
    ).toBe("America/New_York");
    // Unset reads null; another organization never sees this one's row.
    expect(
      await db.withTenant({ organizationId: orgId, userId: null }, (tx) => personTimeZone(tx, anaId)),
    ).toBeNull();
    const orgB = (
      await su.query("select organization_id from auth.member where user_id = $1 and organization_id <> $2", [
        samId,
        orgId,
      ])
    ).rows[0]?.organization_id as string;
    expect(orgB).toBeTruthy();
    expect(
      await db.withTenant({ organizationId: orgB, userId: null }, (tx) => personTimeZone(tx, samId)),
    ).toBeNull();
  });
});
