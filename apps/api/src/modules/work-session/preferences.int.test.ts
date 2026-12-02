import { randomUUID } from "node:crypto";
import { DEFAULT_WORK_ZONE_USER_PREFERENCES } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { errorCode, invite } from "../../testing-workzone";

/**
 * Phase 07.13.1.1.3 (D-01, D-02, D-03, D-08; ADR-0050): a member's own Work Zone start preference. `GET` / `PUT
 * /me/work-zone-preferences` are per caller, decided with `work_session.create` (the grain that lets a person start a
 * session from the New session dialog), audited as `work_zone_preferences.updated` with the changed keys and, for the
 * default mode, its from / to values only. Nobody reads or changes another member's preference, in no organization.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };
const PATH = "/api/v1/me/work-zone-preferences";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let alex: TestClient;
let alexId: string;
let stan: TestClient;
let dana: TestClient;
let danaId: string;
let orgId: string;
const orgB = randomUUID();
const userB = randomUUID();

async function audit(action: string) {
  return (
    await su.query(
      "select resource_id, user_id, metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at",
      [action, orgId],
    )
  ).rows as Array<{ resource_id: string; user_id: string; metadata: Record<string, unknown> }>;
}

async function rowOf(userId: string) {
  const r = await su.query(
    "select organization_id, default_permission_mode, remember_last_mode, last_permission_mode, updated_at::text as updated_at from app.work_zone_user_preferences where user_id = $1",
    [userId],
  );
  return r.rows[0] as
    | {
        organization_id: string;
        default_permission_mode: string;
        remember_last_mode: boolean;
        last_permission_mode: string | null;
        updated_at: string;
      }
    | undefined;
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));
  ({ client: alex, userId: alexId } = await invite(stack, admin, "alex@example.test", "Alex", "developer"));
  ({ client: stan } = await invite(stack, admin, "stan@example.test", "Stan", "standard"));
  ({ client: dana, userId: danaId } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));
  // Another organization's member with a saved preference (seeded as the superuser).
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("insert into auth.user (id, name, email) values ($1, 'B', $2)", [
    userB,
    `${userB}@other.test`,
  ]);
  await su.query(
    "insert into app.work_zone_user_preferences (organization_id, user_id, default_permission_mode, remember_last_mode, last_permission_mode) values ($1, $2, 'fullAccess', false, 'auto')",
    [orgB, userB],
  );
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("GET / PUT /me/work-zone-preferences (07.13.1.1.3 D-02)", () => {
  it("a first GET answers the defaults and writes no row", async () => {
    const res = await sam.request("GET", PATH);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
    expect(await rowOf(samId)).toBeUndefined();
  });

  it("PUT saves Full access as the default even where the organization refuses it, audited with from / to", async () => {
    const res = await sam.request("PUT", PATH, { defaultPermissionMode: "fullAccess" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      defaultPermissionMode: "fullAccess",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    expect((await sam.request("GET", PATH)).body).toEqual(res.body);
    const rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resource_id).toBe(samId);
    expect(rows[0]!.metadata).toEqual({
      changed: ["defaultPermissionMode"],
      from: "default",
      to: "fullAccess",
    });
  });

  it("PUT of the switch is audited without from / to; the same body again writes and audits nothing", async () => {
    const res = await sam.request("PUT", PATH, { rememberLastMode: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      defaultPermissionMode: "fullAccess",
      rememberLastMode: false,
      lastPermissionMode: null,
    });
    let rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.metadata).toEqual({ changed: ["rememberLastMode"] });

    const before = await rowOf(samId);
    const again = await sam.request("PUT", PATH, { rememberLastMode: false });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(res.body);
    rows = await audit("work_zone_preferences.updated");
    expect(rows).toHaveLength(2);
    expect((await rowOf(samId))!.updated_at).toBe(before!.updated_at);
  });

  it("400 for an empty body, the API-only last mode, a runtime literal and a wrong type; nothing written", async () => {
    const before = await rowOf(samId);
    for (const body of [
      {},
      { lastPermissionMode: "plan" },
      { defaultPermissionMode: "bypassPermissions" },
      { rememberLastMode: "no" },
    ]) {
      const res = await sam.request("PUT", PATH, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await rowOf(samId)).toEqual(before);
    expect(await audit("work_zone_preferences.updated")).toHaveLength(2);
  });

  it("another member reads their own defaults and their PUT never touches Sam's row", async () => {
    const samBefore = await rowOf(samId);
    const res = await alex.request("GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
    const put = await alex.request("PUT", PATH, { defaultPermissionMode: "plan" });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toEqual({
      defaultPermissionMode: "plan",
      rememberLastMode: true,
      lastPermissionMode: null,
    });
    expect(await rowOf(samId)).toEqual(samBefore);
    expect((await rowOf(alexId))!.default_permission_mode).toBe("plan");
    const rows = await audit("work_zone_preferences.updated");
    expect(rows.at(-1)).toMatchObject({ resource_id: alexId, user_id: alexId });
  });

  it("another organization's row is never what this organization reads, and none of its requests change it", async () => {
    for (const c of [sam, alex]) {
      const res = await c.request("GET", PATH);
      expect(res.body).not.toEqual({
        defaultPermissionMode: "fullAccess",
        rememberLastMode: false,
        lastPermissionMode: "auto",
      });
    }
    expect(await rowOf(userB)).toMatchObject({
      organization_id: orgB,
      default_permission_mode: "fullAccess",
      remember_last_mode: false,
      last_permission_mode: "auto",
    });
  });

  it("403 for a standard member, and under a Work Zone module deny until the module is back on", async () => {
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", { defaultPermissionMode: "auto" }],
    ] as const) {
      const res = await stan.request(method, PATH, body);
      expect(res.status, `${method} ${JSON.stringify(res.body)}`).toBe(403);
    }
    const off = await admin.request("PUT", "/api/v1/module-access", {
      module: "work_zone",
      scopeUnitId: null,
      subject: { kind: "user", userId: danaId },
      enabled: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    try {
      const get = await dana.request("GET", PATH);
      expect(get.status, JSON.stringify(get.body)).toBe(403);
      expect(errorCode(get)).toBeDefined();
      const put = await dana.request("PUT", PATH, { defaultPermissionMode: "auto" });
      expect(put.status, JSON.stringify(put.body)).toBe(403);
      expect(await rowOf(danaId)).toBeUndefined();
    } finally {
      const on = await admin.request("PUT", "/api/v1/module-access", {
        module: "work_zone",
        scopeUnitId: null,
        subject: { kind: "user", userId: danaId },
        enabled: true,
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
    const back = await dana.request("GET", PATH);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toEqual(DEFAULT_WORK_ZONE_USER_PREFERENCES);
  });
});
