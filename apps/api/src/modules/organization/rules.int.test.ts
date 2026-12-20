import { randomUUID } from "node:crypto";
import { privateAction } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "../../core";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { createPermissionService, memoryResource } from "./index";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let dev: TestClient;
let std: TestClient;
let other: TestClient;
let orgId: string;
let adminId: string;
let devId: string;
let stdId: string;
let otherId: string;
let itId: string;
let backendId: string;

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

const myPermissions = async (c: TestClient) =>
  (await ok(c.request("GET", "/api/v1/me/permissions"))).permissions;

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
  ({ client: dev, id: devId } = await invite("dev@example.test", "developer", "Dana Dev"));
  ({ client: std, id: stdId } = await invite("sam@example.test", "standard", "Sam Standard"));
  ({ client: other, id: otherId } = await invite("olga@example.test", "standard", "Olga Other"));

  itId = (
    await ok(admin.request("POST", "/api/v1/units", { kind: "department", name: "IT", parentId: null }))
  ).id;
  backendId = (
    await ok(admin.request("POST", "/api/v1/units", { kind: "team", name: "Backend", parentId: itId }))
  ).id;
  await ok(admin.request("POST", `/api/v1/units/${backendId}/members`, { userId: devId }));
  await ok(admin.request("POST", `/api/v1/units/${backendId}/members`, { userId: stdId }));
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("permission rules: explicit deny and allow at the unit grain", () => {
  let denyId: string;
  let keepChannel: string;

  it("only admins read the rules", async () => {
    expect((await ok(admin.request("GET", "/api/v1/permission-rules"))).rules).toEqual([]);
    expect((await fails(dev.request("GET", "/api/v1/permission-rules"), 403)).details).toMatchObject({
      permission: "rule.read",
    });
    await fails(
      dev.request("POST", "/api/v1/permission-rules", {
        subjectKind: "everyone",
        permission: "channel.create",
        effect: "deny",
      }),
      403,
    );
  });

  it("a deny on a department reaches a team member's org-level channel; admins outside the unit keep it", async () => {
    keepChannel = (await ok(dev.request("POST", "/api/v1/channels", { name: "dev-notes" }))).id;
    const adminTarget = (await ok(dev.request("POST", "/api/v1/channels", { name: "dev-scratch" }))).id;

    const rule = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: itId,
        subjectKind: "everyone",
        permission: "channel.archive",
        effect: "deny",
      }),
    );
    denyId = rule.id;
    expect(rule).toMatchObject({
      scopeUnitId: itId,
      subjectKind: "everyone",
      subjectId: null,
      permission: "channel.archive",
      tool: null,
      effect: "deny",
      createdBy: adminId,
    });

    const denied = await fails(dev.request("POST", `/api/v1/channels/${keepChannel}/archive`), 403);
    expect(denied.details).toMatchObject({
      permission: "channel.archive",
      layer: "unit",
      unitId: itId,
      ruleId: denyId,
    });
    const archived = await ok(admin.request("POST", `/api/v1/channels/${adminTarget}/archive`));
    expect(archived.archivedAt).not.toBeNull();
  });

  it("an allow extends a role inside its unit only", async () => {
    expect(await myPermissions(std)).not.toContain("device.pair");
    const allow = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: backendId,
        subjectKind: "role",
        subjectId: "standard",
        permission: "device.pair",
        effect: "allow",
      }),
    );
    expect(allow).toMatchObject({ subjectKind: "role", subjectId: "standard", effect: "allow" });
    expect(await myPermissions(std)).toContain("device.pair");
    expect(await myPermissions(other)).not.toContain("device.pair");
  });

  it("rejects admin-only allows, unknown scopes and unknown subjects", async () => {
    for (const permission of ["member.manage", "rule.*", "rule.manage"]) {
      const err = await fails(
        admin.request("POST", "/api/v1/permission-rules", {
          subjectKind: "everyone",
          permission,
          effect: "allow",
        }),
        400,
      );
      expect(err.code, permission).toBe("validation_error");
    }
    expect(
      (
        await fails(
          admin.request("POST", "/api/v1/permission-rules", {
            scopeUnitId: randomUUID(),
            subjectKind: "everyone",
            permission: "channel.create",
            effect: "deny",
          }),
          404,
        )
      ).code,
    ).toBe("unit_not_found");
    for (const subjectKind of ["user", "agent"]) {
      const err = await fails(
        admin.request("POST", "/api/v1/permission-rules", {
          subjectKind,
          subjectId: randomUUID(),
          permission: "channel.create",
          effect: "deny",
        }),
        400,
      );
      expect(err.code, subjectKind).toBe("unknown_subject");
    }
    const userRule = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: otherId,
        permission: "channel.create",
        effect: "deny",
      }),
    );
    expect(await myPermissions(other)).not.toContain("channel.create");
    expect(await myPermissions(std)).toContain("channel.create");
    await ok(admin.request("DELETE", `/api/v1/permission-rules/${userRule.id}`));
    expect(await myPermissions(other)).toContain("channel.create");
  });

  it("deleting the deny restores the permission; every change is audited and emitted", async () => {
    await ok(admin.request("DELETE", `/api/v1/permission-rules/${denyId}`));
    expect((await fails(admin.request("DELETE", `/api/v1/permission-rules/${denyId}`), 404)).code).toBe(
      "rule_not_found",
    );
    await fails(dev.request("DELETE", `/api/v1/permission-rules/${denyId}`), 403);
    await ok(dev.request("POST", `/api/v1/channels/${keepChannel}/archive`));

    const created = await audit("permission_rule.created");
    expect(created).toHaveLength(3);
    expect(created[0]).toMatchObject({ resource_id: denyId, user_id: adminId, result: "success" });
    expect(created[0].metadata.rule).toMatchObject({ id: denyId, effect: "deny", scopeUnitId: itId });
    const deleted = await audit("permission_rule.deleted");
    expect(deleted.map((r) => r.metadata.rule.id)).toContain(denyId);

    const events = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = $2 order by seq",
        [`org:${orgId}`, "permission_rules.updated"],
      )
    ).rows.map((r) => r.payload as { ruleId: string; action: string });
    expect(events.filter((e) => e.action === "created")).toHaveLength(3);
    expect(events.filter((e) => e.action === "deleted")).toHaveLength(2);
    expect(events.at(-1)).toEqual({ ruleId: denyId, action: "deleted" });
  });
});

describe("folder rules on memory (Phase 07.2, D-04): stored, listed, audited, enforced", () => {
  let folderRuleId: string;
  const backendScope = () => ({
    kind: "unit" as const,
    ownerUserId: null,
    agent: null,
    unitPath: [itId, backendId],
  });
  /** A real decision through the stack's resolver: rules and facts read from PostgreSQL. */
  const canRead = (userId: string, path: string) =>
    stack.built.core.db.withTenant({ organizationId: orgId, userId }, async (tx) => {
      const perms = createPermissionService(stack.built.core);
      const resource = memoryResource(backendScope(), path, { kind: "user", id: userId });
      return (await perms.decide(tx, { kind: "user", userId }, "memory.read", resource)).allowed;
    });

  it("an admin creates a folder deny; it is listed and audited with its folder and announced once", async () => {
    expect(await canRead(stdId, "hr/a.md")).toBe(true);
    const eventsBefore = (
      await su.query("select count(*)::int as n from app.stream_events where stream_id = $1 and type = $2", [
        `org:${orgId}`,
        "permission_rules.updated",
      ])
    ).rows[0].n as number;
    const rule = await ok(
      admin.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: backendId,
        subjectKind: "everyone",
        permission: "memory.read",
        pathPrefix: "hr/",
        effect: "deny",
      }),
    );
    folderRuleId = rule.id;
    expect(rule).toMatchObject({ permission: "memory.read", pathPrefix: "hr/", scopeUnitId: backendId });
    const listed = (await ok(admin.request("GET", "/api/v1/permission-rules"))).rules as Array<
      Record<string, unknown>
    >;
    expect(listed.find((r) => r.id === folderRuleId)).toMatchObject({ pathPrefix: "hr/" });
    // Every other rule lists an explicit null.
    expect(listed.filter((r) => r.id !== folderRuleId).every((r) => r.pathPrefix === null)).toBe(true);
    const stored = await su.query("select path_prefix from app.permission_rules where id = $1", [
      folderRuleId,
    ]);
    expect(stored.rows[0].path_prefix).toBe("hr/");
    const created = (await audit("permission_rule.created")).find((r) => r.resource_id === folderRuleId);
    expect(created).toMatchObject({ user_id: adminId, result: "success" });
    expect(created.metadata.rule).toMatchObject({
      id: folderRuleId,
      permission: "memory.read",
      pathPrefix: "hr/",
    });
    const events = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = $2 order by seq offset $3",
        [`org:${orgId}`, "permission_rules.updated", eventsBefore],
      )
    ).rows.map((r) => r.payload);
    expect(events).toEqual([{ ruleId: folderRuleId, action: "created" }]);
  });

  it("the folder is enforced for the next decision: hr/ is hidden (any casing), the rest of Backend's memory is not", async () => {
    for (const userId of [stdId, devId, adminId]) {
      expect(await canRead(userId, "hr/a.md"), userId).toBe(false);
      expect(await canRead(userId, "HR/b.md"), userId).toBe(false);
      expect(await canRead(userId, "hr-public/a.md"), userId).toBe(true);
      expect(await canRead(userId, "MEMORY.md"), userId).toBe(true);
    }
  });

  it("refuses a folder on a non-memory permission, a malformed folder and a lead without rule.manage", async () => {
    const bad = [
      { permission: "bot.read", pathPrefix: "hr/" },
      { permission: "memory.read", pathPrefix: "../" },
      { permission: "memory.read", pathPrefix: "hr" },
      { permission: "memory.read", pathPrefix: "/hr/" },
      { permission: "memory.read", pathPrefix: "a/%2e%2e/" },
    ];
    for (const body of bad) {
      const err = await fails(
        admin.request("POST", "/api/v1/permission-rules", {
          subjectKind: "everyone",
          effect: "deny",
          ...body,
        }),
        400,
      );
      expect(err.code, JSON.stringify(body)).toBe("validation_error");
    }
    const { client: lena, id: lenaId } = await invite("lena@example.test", "lead", "Lena Lead");
    await ok(admin.request("POST", `/api/v1/units/${backendId}/members`, { userId: lenaId, role: "lead" }));
    const denied = await fails(
      lena.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: backendId,
        subjectKind: "everyone",
        permission: "memory.write",
        pathPrefix: "notes/",
        effect: "allow",
      }),
      403,
    );
    expect(denied.details).toMatchObject({ permission: "rule.manage" });
    const count = await su.query(
      "select count(*)::int as n from app.permission_rules where path_prefix is not null",
    );
    expect(count.rows[0].n).toBe(1);
  });

  it("deleting the folder rule restores the reads and is audited with its folder", async () => {
    await ok(admin.request("DELETE", `/api/v1/permission-rules/${folderRuleId}`));
    expect(await canRead(stdId, "hr/a.md")).toBe(true);
    const deleted = (await audit("permission_rule.deleted")).find((r) => r.resource_id === folderRuleId);
    expect(deleted.metadata.rule).toMatchObject({ pathPrefix: "hr/" });
  });
});

describe("realtime: org and user topics are resolver decisions", () => {
  const authOf = (userId: string, organizationId = orgId) => ({ userId, organizationId }) as AuthContext;

  it("members subscribe to their own org and their own user topic only", async () => {
    const rt = stack.built.core.realtime;
    expect(await rt.authorizeTopic(authOf(stdId), `org:${orgId}`)).toBe(true);
    expect(await rt.authorizeTopic(authOf(stdId), `org:${randomUUID()}`)).toBe(false);
    expect(await rt.authorizeTopic(authOf(stdId), `user:${stdId}`)).toBe(true);
    expect(await rt.authorizeTopic(authOf(stdId), `user:${adminId}`)).toBe(false);
    // A session of another organization cannot read this one by naming it.
    expect(await rt.authorizeTopic(authOf(stdId, randomUUID()), `org:${orgId}`)).toBe(false);
  });

  it("a deactivated member is denied both", async () => {
    await su.query("update app.org_members set deactivated_at = now() where user_id = $1", [otherId]);
    const rt = stack.built.core.realtime;
    expect(await rt.authorizeTopic(authOf(otherId), `org:${orgId}`)).toBe(false);
    expect(await rt.authorizeTopic(authOf(otherId), `user:${otherId}`)).toBe(false);
  });
});

describe("a delegation grant requires a separate, live, exact human decision", () => {
  const route = "/api/v1/permission-rules";
  const botId = randomUUID();

  it("denies a missing proof, an unrelated principal and a changed allow, and revokes just one ID", async () => {
    await su.query(
      `insert into app.agents (organization_id,id,name,username,instructions,model_provider,model_id,scope,owner_user_id,status)
       values ($1,$2,'Cedar','cedar','Test only','mock','mock-1','personal',$3,'ready')`,
      [orgId, botId, stdId],
    );
    const req = (subjectKind: "user" | "agent", subjectId: string) => ({
      scopeUnitId: backendId,
      subjectKind,
      subjectId,
      permission: "bot.delegate_propose",
      effect: "allow" as const,
      pathPrefix: null,
      tool: null,
    });
    const human = req("user", stdId);
    const actor = req("agent", botId);
    const confirm = async (body: typeof actor) => {
      const { revision } = await ok(admin.request("GET", `${route}/delegation-revision`));
      const action = await privateAction("delegation.rule", orgId, revision, {
        operation: "create",
        rule: body,
      });
      const { proof } = await ok(
        admin.request("POST", "/api/v1/me/private-actions", {
          currentPassword: "correct-horse-battery",
          action,
        }),
      );
      return { headers: { "x-ocw-confirmation": proof } };
    };
    await fails(admin.request("POST", route, human), 403);
    await fails(dev.request("POST", route, human), 403);
    await fails(admin.request("POST", route, req("user", randomUUID())), 400);
    await fails(admin.request("POST", route, req("user", otherId)), 400);
    await fails(admin.request("POST", route, req("agent", randomUUID())), 400);
    await fails(admin.request("POST", route, { ...actor, subjectKind: "everyone", subjectId: null }), 400);
    await fails(admin.request("POST", route, { ...actor, permission: "bot.manage" }), 400);
    const proof = await confirm(human);
    const obsolete = await confirm(actor);
    await fails(admin.request("POST", route, actor, proof), 403);
    const personRule = await ok(admin.request("POST", route, human, proof));
    await fails(admin.request("POST", route, actor, obsolete), 403);
    const agentRule = await ok(admin.request("POST", route, actor, await confirm(actor)));
    await fails(dev.request("DELETE", `${route}/${agentRule.id}`), 403);
    await ok(admin.request("DELETE", `${route}/${agentRule.id}`));
    const remaining = (await ok(admin.request("GET", route))).rules.map((r: { id: string }) => r.id);
    expect(remaining).toContain(personRule.id);
    expect(remaining).not.toContain(agentRule.id);
    await ok(admin.request("DELETE", `${route}/${personRule.id}`));
    const denied = await audit("delegation.rule");
    expect(denied.some((r) => r.result === "denied")).toBe(true);
  });
});
