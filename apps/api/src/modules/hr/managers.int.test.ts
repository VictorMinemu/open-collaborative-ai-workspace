import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { addMember, type HrStack, startHrStack } from "../../testing-hr";

/**
 * 07.19-07 Task 3 (D-25, D-37; ADR-0054): admins name the HR managers through ordinary user allow rules for `hr.manage`
 * (written with the organization module's rule writers, one `permission_rules.updated` per request); an HR manager who
 * does not hold `rule.manage` cannot grant it to anyone, themselves included. Real PostgreSQL; fictional names.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: HrStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let otherOrgId: string;
let manager: TestClient;
let managerId: string;
let nora: TestClient;
let noraId: string;
let other: TestClient;

const get = (as: TestClient, path: string) => as.request("GET", `/api/v1${path}`);
const put = (as: TestClient, userId: string) => as.request("PUT", `/api/v1/hr/managers/${userId}`, {});
const del = (as: TestClient, userId: string) => as.request("DELETE", `/api/v1/hr/managers/${userId}`);

const hrRules = async (userId: string) =>
  (
    await su.query(
      `select * from app.permission_rules where organization_id = $1 and permission = 'hr.manage'
       and subject_kind = 'user' and subject_id = $2`,
      [orgId, userId],
    )
  ).rows as Json[];

const auditRows = async (action: string, organizationId = orgId) =>
  (
    await su.query(
      "select metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at, id",
      [organizationId, action],
    )
  ).rows as Json[];

const ruleEvents = async () =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'permission_rules.updated' order by seq",
      [`org:${orgId}`],
    )
  ).rows as Json[];

beforeAll(async () => {
  stack = await startHrStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({
    client: admin,
    organizationId: orgId,
    userId: adminId,
  } = await setupAdmin(stack, {
    name: "Ada Fernhill",
    email: "ada.fernhill@example.test",
    orgName: "Fictional Works",
  }));
  ({ client: manager, userId: managerId } = await addMember(stack, admin, "Milo Brand"));
  ({ client: nora, userId: noraId } = await addMember(stack, admin, "Nora Quist"));
  const outsider = await addMember(stack, admin, "Bea Other");
  other = outsider.client;
  otherOrgId = await moveToNewOrganization(su, outsider.userId, "admin");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("HR managers", () => {
  it("lists the admin by role; members are not managers", async () => {
    const res = await get(admin, "/hr/managers");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      { userId: adminId, displayName: "Ada Fernhill", via: "role", removable: false },
    ]);
    const denied = await get(manager, "/hr/managers");
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: { code: "manager_only" } });
    expect((await get(manager, "/hr/people")).status).toBe(403);
  });

  it("an admin adds M with one user allow rule; repeating it adds nothing", async () => {
    const events = (await ruleEvents()).length;
    const res = await put(admin, managerId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      { userId: adminId, displayName: "Ada Fernhill", via: "role", removable: false },
      { userId: managerId, displayName: "Milo Brand", via: "rule", removable: true },
    ]);
    const rules = await hrRules(managerId);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ scope_unit_id: null, effect: "allow", tool: null, created_by: adminId });
    expect(await ruleEvents()).toHaveLength(events + 1);
    expect((await get(manager, "/hr/people")).status).toBe(200);
    expect((await get(manager, "/hr/access")).body).toMatchObject({
      manager: true,
      canManageManagers: false,
    });

    const again = await put(admin, managerId);
    expect(again.status).toBe(200);
    expect(await hrRules(managerId)).toHaveLength(1);
    expect(await ruleEvents()).toHaveLength(events + 1);
    expect(await auditRows("hr.managers_changed")).toHaveLength(1);
  });

  it("an HR manager without rule.manage cannot grant or remove anyone, themselves included", async () => {
    expect((await get(manager, "/hr/managers")).status).toBe(200);
    expect((await put(manager, noraId)).status).toBe(403);
    expect((await del(manager, managerId)).status).toBe(403);
    expect(await hrRules(noraId)).toHaveLength(0);
    expect((await get(nora, "/hr/people")).status).toBe(403);
  });

  it("refuses an unknown member and an admin's removal", async () => {
    expect((await put(admin, "00000000-0000-4000-8000-000000000001")).body).toMatchObject({
      error: { code: "member_not_found" },
    });
    const res = await del(admin, adminId);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: "not_removable" } });
    expect((await del(admin, noraId)).status).toBe(404);
  });

  it("an admin removes M; M is no longer a manager", async () => {
    const res = await del(admin, managerId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([
      { userId: adminId, displayName: "Ada Fernhill", via: "role", removable: false },
    ]);
    expect(await hrRules(managerId)).toHaveLength(0);
    expect((await get(manager, "/hr/people")).status).toBe(403);
  });

  it("another organization's admin cannot name our members", async () => {
    expect((await put(other, managerId)).body).toMatchObject({ error: { code: "member_not_found" } });
    const theirs = (await get(other, "/hr/managers")).body as unknown as Json[];
    expect(theirs.map((m) => m.userId)).not.toContain(adminId);
    expect(await hrRules(managerId)).toHaveLength(0);
  });

  it("code review WR-09: only an organization-wide allow makes an HR manager; a unit-scoped one grants nothing", async () => {
    const unit = await admin.request("POST", "/api/v1/units", {
      kind: "department",
      name: "Payroll Unit",
      parentId: null,
    });
    expect(unit.status, JSON.stringify(unit.body)).toBe(200);
    const unitId = (unit.body as Json).id as string;
    const joined = await admin.request("POST", `/api/v1/units/${unitId}/members`, { userId: noraId });
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);

    // The rules writer refuses a unit-scoped allow of the grain (it would open every person's pay to the unit).
    for (const subject of [
      { subjectKind: "user", subjectId: noraId },
      { subjectKind: "everyone", subjectId: null },
    ]) {
      const refused = await admin.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: unitId,
        ...subject,
        permission: "hr.manage",
        effect: "allow",
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    }

    // One written before (or around) the writer: the resolver ignores it, and the managers card agrees.
    const ids = (
      await su.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         values ($1, $2, 'user', $3, 'hr.manage', 'allow'), ($1, $2, 'everyone', null, 'hr.*', 'allow') returning id`,
        [orgId, unitId, noraId],
      )
    ).rows.map((r: Json) => r.id as string);
    try {
      expect((await get(nora, "/hr/access")).body).toMatchObject({ manager: false });
      expect((await get(nora, "/hr/people")).status).toBe(403);
      expect(((await get(admin, "/hr/managers")).body as unknown as Json[]).map((m) => m.userId)).toEqual([
        adminId,
      ]);
    } finally {
      await su.query("delete from app.permission_rules where id = any($1::uuid[])", [ids]);
    }
  });

  it("audits rule rows through the organization writers and the change with ids only", async () => {
    const created = await auditRows("permission_rule.created");
    const deleted = await auditRows("permission_rule.deleted");
    expect(created.filter((r) => r.metadata.via === "hr_managers")).toHaveLength(1);
    expect(deleted.filter((r) => r.metadata.via === "hr_managers")).toHaveLength(1);
    expect((await auditRows("hr.managers_changed")).map((r) => r.metadata)).toEqual([
      { userId: managerId, change: "added" },
      { userId: managerId, change: "removed" },
    ]);
    expect(await auditRows("hr.managers_changed", otherOrgId)).toEqual([]);
  });
});
