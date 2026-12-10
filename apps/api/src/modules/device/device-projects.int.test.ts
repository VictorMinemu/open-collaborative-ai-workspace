import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { errorCode, invite, pairDevice, shareDevice } from "../../testing-workzone";

/**
 * Phase 07.22-10 (D-04, UI-SPEC § 6 and R1, principles 7 and 12): Settings › Devices "Members can create projects here".
 * `GET /api/v1/devices` reports `projectCreate` from the device's stored capability columns (null for a runtime that
 * never announced it), booleans only, never a path. `PATCH /api/v1/devices/:id { projectCreateEnabled }` is for the
 * device owner (`device.update`) and Work Zone admins (`work_zone.manage`), audited `device.project_create_changed`;
 * anyone else gets 403 and another organization 404. The capability columns are seeded directly here: the hub writes
 * them from the device's hello (plan 07).
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let dana: TestClient;
let sam: TestClient;
let eve: TestClient;
let danaId: string;
let oldId: string;
let newId: string;
let eveDeviceId: string;

type DeviceDto = { id: string; name: string; projectCreate?: Record<string, unknown> | null };

async function listOf(as: TestClient): Promise<{ list: DeviceDto[]; raw: string }> {
  const res = await as.request("GET", "/api/v1/devices");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { list: res.body!.devices as DeviceDto[], raw: JSON.stringify(res.body) };
}

async function seen(as: TestClient, deviceId: string): Promise<DeviceDto> {
  const d = (await listOf(as)).list.find((x) => x.id === deviceId);
  expect(d, `device ${deviceId} is listed`).toBeDefined();
  return d!;
}

const patch = (as: TestClient, deviceId: string, body: Record<string, unknown>) =>
  as.request("PATCH", `/api/v1/devices/${deviceId}`, body);

async function enabled(deviceId: string): Promise<boolean> {
  const r = await su.query("select project_create_enabled from app.devices where id = $1", [deviceId]);
  return r.rows[0].project_create_enabled as boolean;
}

async function audits(action: string, deviceId: string) {
  const rows = await su.query(
    "select user_id, device_id, resource_id, metadata from app.audit_events where action = $1 and device_id = $2 order by occurred_at",
    [action, deviceId],
  );
  return rows.rows as Array<{
    user_id: string | null;
    device_id: string;
    resource_id: string;
    metadata: Record<string, unknown>;
  }>;
}

/** Organization B: Eve leaves A and becomes the admin of her own organization (the 07.16 host-facts pattern). */
async function moveToOrgB(userId: string): Promise<void> {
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
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  ({ client: dana, userId: danaId } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));
  let samId: string;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));

  // Dana's two devices: an older runtime that never announced project creation, and one that announces version 1
  // with its projects folder set up and no Git copies.
  oldId = (await pairDevice(stack, dana, "Old box")).deviceId;
  newId = (await pairDevice(stack, dana, "Build server")).deviceId;
  await su.query(
    "update app.devices set project_create_version = 1, project_root_configured = true, project_clone_supported = false where id = $1",
    [newId],
  );
  // Sam may use the new device (a grantee), which is not enough to change its settings.
  await shareDevice(dana, newId, samId);

  const { client: eveClient, userId: eveId } = await invite(
    stack,
    admin,
    "eve@example.test",
    "Eve",
    "developer",
  );
  eve = eveClient;
  await moveToOrgB(eveId);
  eveDeviceId = (await pairDevice(stack, eve, "Eve's server")).deviceId;
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("07.22-10: the device's project creation capability (R1)", () => {
  it("a runtime that never announced it reads null; one that did reads the stored booleans", async () => {
    for (const viewer of [dana, admin, sam]) {
      expect((await seen(viewer, oldId)).projectCreate).toBeNull();
      expect((await seen(viewer, newId)).projectCreate).toEqual({
        supported: true,
        rootConfigured: true,
        enabled: true,
        clone: false,
      });
    }
    // Without a projects folder, and with Git copies, the booleans follow the columns.
    await su.query(
      "update app.devices set project_root_configured = false, project_clone_supported = true where id = $1",
      [newId],
    );
    expect((await seen(dana, newId)).projectCreate).toEqual({
      supported: true,
      rootConfigured: false,
      enabled: true,
      clone: true,
    });
    await su.query(
      "update app.devices set project_root_configured = true, project_clone_supported = false where id = $1",
      [newId],
    );
  });

  it("the capability carries booleans only: no value is a string, so no path can leave the device", async () => {
    const { list } = await listOf(admin);
    const caps = list.flatMap((d) => (d.projectCreate ? [d.projectCreate] : []));
    expect(caps.length).toBeGreaterThan(0);
    for (const cap of caps) {
      expect(Object.keys(cap).sort()).toEqual(["clone", "enabled", "rootConfigured", "supported"]);
      for (const value of Object.values(cap)) expect(typeof value).toBe("boolean");
    }
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(caps);
    expect(strings.filter((s) => s.startsWith("/") || s.startsWith("~"))).toEqual([]);
  });

  it("another organization never sees these devices", async () => {
    const { list } = await listOf(eve);
    expect(list.map((d) => d.id)).toEqual([eveDeviceId]);
    expect(list[0]!.projectCreate).toBeNull();
  });
});

describe("07.22-10: switching project creation on a device (D-04, R1)", () => {
  it("the owner switches it off: stored, listed and audited with the device id and the new value", async () => {
    const res = await patch(dana, newId, { projectCreateEnabled: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await enabled(newId)).toBe(false);
    expect((await seen(dana, newId)).projectCreate).toMatchObject({ enabled: false });
    const rows = await audits("device.project_create_changed", newId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: danaId,
      resource_id: newId,
      metadata: { deviceId: newId, enabled: false },
    });
    // The switch has its own event, not a second `device.updated`.
    expect(await audits("device.updated", newId)).toHaveLength(0);

    // The same value again changes nothing and audits nothing.
    expect((await patch(dana, newId, { projectCreateEnabled: false })).status).toBe(200);
    expect(await audits("device.project_create_changed", newId)).toHaveLength(1);
  });

  it("an admin (work_zone.manage) switches it back on for someone else's device", async () => {
    const res = await patch(admin, newId, { projectCreateEnabled: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await enabled(newId)).toBe(true);
    const rows = await audits("device.project_create_changed", newId);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.metadata).toEqual({ deviceId: newId, enabled: true });
  });

  it("the admin's work_zone.manage never reaches the owner's other settings on someone else's device", async () => {
    const res = await patch(admin, newId, { projectCreateEnabled: false, name: "Mine now" });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(JSON.stringify(res.body)).toContain("device.update");
    expect(await enabled(newId)).toBe(true);
    const name = await su.query("select name from app.devices where id = $1", [newId]);
    expect(name.rows[0].name).toBe("Build server");
  });

  it("a grantee who may use the device gets 403 naming device.update, and nothing changes", async () => {
    const res = await patch(sam, newId, { projectCreateEnabled: false });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(JSON.stringify(res.body)).toContain("device.update");
    expect(await enabled(newId)).toBe(true);
    expect(await audits("device.project_create_changed", newId)).toHaveLength(2);
  });

  it("another organization's admin gets 404 and nothing changes", async () => {
    const res = await patch(eve, newId, { projectCreateEnabled: false });
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(errorCode(res)).toBeDefined();
    expect(await enabled(newId)).toBe(true);
    // And organization A's admin cannot reach Eve's device either.
    expect((await patch(admin, eveDeviceId, { projectCreateEnabled: false })).status).toBe(404);
    expect(await enabled(eveDeviceId)).toBe(true);
  });

  it("the owner changes the switch and the name together under the existing rules", async () => {
    const res = await patch(dana, newId, { projectCreateEnabled: false, name: "Rack 1" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const r = await su.query("select name, project_create_enabled from app.devices where id = $1", [newId]);
    expect(r.rows[0]).toEqual({ name: "Rack 1", project_create_enabled: false });
    const updated = await audits("device.updated", newId);
    expect(updated).toHaveLength(1);
    expect(updated[0]!.metadata).toEqual({ name: "Rack 1" });
    const changed = await audits("device.project_create_changed", newId);
    expect(changed).toHaveLength(3);
    expect(changed[2]!.metadata).toEqual({ deviceId: newId, enabled: false });
  });

  it("an older runtime keeps its stored switch too (the device applies it once it announces creation)", async () => {
    expect((await patch(dana, oldId, { projectCreateEnabled: false })).status).toBe(200);
    expect(await enabled(oldId)).toBe(false);
    expect((await seen(dana, oldId)).projectCreate).toBeNull();
  });
});
