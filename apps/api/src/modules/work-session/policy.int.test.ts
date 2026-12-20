import { randomUUID } from "node:crypto";
import { BOT_FILE_LIMITS, DEFAULT_CLONE_HOSTS, DEFAULT_WORK_ZONE_POLICY } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { startSecondInstance } from "../../testing-ai";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  errorCode,
  invite,
  pairDevice,
  startSession,
} from "../../testing-workzone";
import {
  type ArtifactStorageCheck,
  artifactPolicyChannel,
  cloneHostRefused,
  decideArtifactStorage,
  knownModels,
  loadWorkZonePolicy,
  saveWorkZonePolicy,
  serverFileMaxBytes,
} from "./policy";

/**
 * Organization Work Zone policy (Phase 03.2 Plan 04 Task 1, D-02, D-11, P-08): admin-only, audited with the
 * changed keys, and it bites at once on the controls and on every settings request.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let dana: TestClient;
let device: FakeDevice;
let deviceId: string;
let projectId: string;
let orgId: string;
let sessionId: string;

const MIB = 1024 * 1024;
/** 07.17.1.1 (D-07): this stack's `OCW_ATTACHMENT_MAX_BYTES`, the ceiling of the organization's bot file limit. */
const SERVER_MAX = 50 * MIB;

type Option = { available: boolean; reason: string | null; detail: string | null };
type Controls = {
  models: Array<
    Option & {
      id: string;
      efforts: Array<Option & { value: string }>;
      fastMode: Option & { supported: boolean };
    }
  >;
  permissionModes: Array<Option & { value: string }>;
};

async function controls(id = sessionId): Promise<Controls> {
  const res = await admin.request("GET", `/api/v1/work-sessions/${id}/controls`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as Controls;
}
const modeOf = (c: Controls, mode: string) => c.permissionModes.find((m) => m.value === mode)!;
const modelOf = (c: Controls, id: string) => c.models.find((m) => m.id === id)!;

async function put(body: Record<string, unknown>, as: TestClient = admin) {
  return as.request("PUT", "/api/v1/work-zone-policy", body);
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_ATTACHMENT_MAX_BYTES: String(SERVER_MAX) } });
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
  ({ client: dana } = await invite(stack, admin, "dana@example.test", "Dana", "developer"));
  const paired = await pairDevice(stack, admin, "Víctor's MacBook");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(stack, admin, paired.token, {
    localId: "lp_demo",
    name: "ocw",
  }));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 2;
  });
  sessionId = await startSession(admin, device, projectId, { title: "Policy" });
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("Work Zone policy (D-02, D-11)", () => {
  it("an admin reads the defaults and the models the org's devices reported", async () => {
    const res = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ ...DEFAULT_WORK_ZONE_POLICY, updatedAt: null });
    expect(res.body!.knownModels).toEqual({
      "claude-code": [
        { id: "opus", displayName: "Claude Opus 5.5" },
        { id: "sonnet", displayName: "Claude Sonnet 5.5" },
        { id: "haiku", displayName: "Claude Haiku 4.5" },
      ],
      codex: [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol" }],
    });
  });

  it("a developer can neither read nor change it", async () => {
    expect((await dana.request("GET", "/api/v1/work-zone-policy")).status).toBe(403);
    expect((await put({ allowFastMode: true }, dana)).status).toBe(403);
    const rows = await su.query("select count(*)::int as n from app.work_zone_policies");
    expect(rows.rows[0].n).toBe(0);
  });

  it("narrowing the modes is audited with the changed keys and bites on controls and PATCH", async () => {
    const res = await put({ allowedPermissionModes: ["plan", "default"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ allowedPermissionModes: ["plan", "default"] });
    expect(res.body!.updatedAt).not.toBeNull();
    const audit = await su.query(
      "select metadata from app.audit_events where action = 'work_zone_policy.updated' order by occurred_at",
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].metadata).toMatchObject({ changed: ["allowedPermissionModes"] });

    // The same body again changes nothing and audits nothing.
    expect((await put({ allowedPermissionModes: ["plan", "default"] })).status).toBe(200);
    const again = await su.query(
      "select count(*)::int as n from app.audit_events where action = 'work_zone_policy.updated'",
    );
    expect(again.rows[0].n).toBe(1);

    const c = await controls();
    expect(modeOf(c, "acceptEdits")).toMatchObject({ available: false, reason: "org_policy" });
    expect(modeOf(c, "auto")).toMatchObject({ available: false, reason: "org_policy" });
    expect(modeOf(c, "default")).toMatchObject({ available: true });

    const patch = await admin.request("PATCH", `/api/v1/work-sessions/${sessionId}/settings`, {
      permissionMode: "acceptEdits",
    });
    expect(patch.status).toBe(403);
    expect(errorCode(patch)).toBe("org_policy");
    const denials = await su.query(
      "select metadata from app.audit_events where action = 'authz.denied' and metadata->>'permission' = 'work_session.configure'",
    );
    expect(denials.rows.at(-1)?.metadata).toMatchObject({ reason: "org_policy", layer: "org" });
    expect(device.pending("session.configure")).toHaveLength(0);
  });

  it("an empty mode list is refused (400)", async () => {
    const res = await put({ allowedPermissionModes: [] });
    expect(res.status).toBe(400);
    const row = await su.query("select allowed_permission_modes from app.work_zone_policies");
    expect(row.rows[0].allowed_permission_modes).toEqual(["plan", "default"]);
  });

  it("a max effort makes higher efforts unavailable and refuses them", async () => {
    const res = await put({ maxEffort: { "claude-code": "medium", codex: null } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const audit = await su.query(
      "select metadata from app.audit_events where action = 'work_zone_policy.updated' order by occurred_at desc limit 1",
    );
    expect(audit.rows[0].metadata).toMatchObject({ changed: ["maxEffort"] });
    const opus = modelOf(await controls(), "opus");
    expect(opus.efforts.find((e) => e.value === "high")).toMatchObject({
      available: false,
      reason: "org_policy",
    });
    expect(opus.efforts.find((e) => e.value === "xhigh")).toMatchObject({ reason: "org_policy" });
    const patch = await admin.request("PATCH", `/api/v1/work-sessions/${sessionId}/settings`, {
      effort: "high",
    });
    expect(patch.status).toBe(403);
    expect(errorCode(patch)).toBe("org_policy");
  });

  it("an allowed-models list makes the other models unavailable", async () => {
    const res = await put({ allowedModels: { "claude-code": ["opus"], codex: [] } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = await controls();
    expect(modelOf(c, "opus")).toMatchObject({ available: true });
    expect(modelOf(c, "sonnet")).toMatchObject({ available: false, reason: "org_policy" });
    expect(modelOf(c, "haiku")).toMatchObject({ available: false, reason: "org_policy" });
    const patch = await admin.request("PATCH", `/api/v1/work-sessions/${sessionId}/settings`, {
      model: "sonnet",
    });
    expect([patch.status, errorCode(patch)]).toEqual([403, "org_policy"]);
  });

  it("allowing fast mode offers it only on models whose catalog supports it", async () => {
    let opus = modelOf(await controls(), "opus");
    expect(opus.fastMode).toMatchObject({ available: false, reason: "org_policy" });
    expect((await put({ allowFastMode: true, allowedModels: { "claude-code": [], codex: [] } })).status).toBe(
      200,
    );
    const c = await controls();
    opus = modelOf(c, "opus");
    expect(opus.fastMode).toMatchObject({ available: true, reason: null });
    expect(modelOf(c, "sonnet").fastMode).toMatchObject({
      available: false,
      reason: "runtime",
      detail: "model_not_allowed",
    });
    const patch = await admin.request("PATCH", `/api/v1/work-sessions/${sessionId}/settings`, {
      fastMode: true,
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    device.ack((await device.command("session.configure", sessionId)).id);
  });

  it("another organization reads its own defaults and never this org's row", async () => {
    const orgB = randomUUID();
    const userB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `other-${orgB}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Eve', $2)", [
      userB,
      `${userB}@other.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
      [orgB, userB],
    );
    const { db } = stack.built.core;
    const policyB = await db.withTenant({ organizationId: orgB, userId: userB }, (tx) =>
      loadWorkZonePolicy(tx),
    );
    // 07.16 (D-15): the org cap on bot sessions is a new optional field; absent row = 10.
    expect(policyB).toEqual({
      ...DEFAULT_WORK_ZONE_POLICY,
      botSessionsMax: 10,
      // 07.17.1.1 (D-07): the organization's bot file limit is a new optional field; absent row = 25 MiB.
      botFileMaxBytes: 25 * 1024 * 1024,
      updatedAt: null,
    });
    // Org A's device catalogs never show up in org B's known models.
    expect(await db.withTenant({ organizationId: orgB, userId: userB }, (tx) => knownModels(tx))).toEqual({
      "claude-code": [],
      codex: [],
    });
    // Not vacuous: the same call in org A sees its own row.
    const policyA = await db.withTenant({ organizationId: orgId, userId: null }, (tx) =>
      loadWorkZonePolicy(tx),
    );
    expect(policyA.allowFastMode).toBe(true);

    // Org B's own row never leaks into org A's view, and org A's PUT never touches it.
    await su.query(
      "insert into app.work_zone_policies (organization_id, allowed_permission_modes, allow_full_access) values ($1, '{plan}', true)",
      [orgB],
    );
    const mine = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(mine.body).toMatchObject({ allowFullAccess: false, allowedPermissionModes: ["plan", "default"] });
    expect((await put({ allowedPermissionModes: ["plan", "default", "acceptEdits"] })).status).toBe(200);
    const b = await su.query(
      "select allowed_permission_modes, allow_full_access from app.work_zone_policies where organization_id = $1",
      [orgB],
    );
    expect(b.rows[0]).toEqual({ allowed_permission_modes: ["plan"], allow_full_access: true });
  });
});

describe("07.11: runtime updates level (D-02)", () => {
  async function newOrg(name: string): Promise<{ org: string; user: string }> {
    const org = randomUUID();
    const user = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, $2, $3)", [
      org,
      name,
      `${name.toLowerCase()}-${org}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, $2, $3)", [
      user,
      name,
      `${user}@${name.toLowerCase()}.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, $3, 'admin')",
      [org, user, name],
    );
    return { org, user };
  }
  const levelAudits = async () =>
    (
      await su.query(
        "select metadata from app.audit_events where action = 'work_zone_policy.updated' and metadata->'changed' @> '[\"runtimeUpdates\"]'::jsonb order by occurred_at",
      )
    ).rows;

  it("an organization with no policy row reads automatic (the D-02 default)", async () => {
    expect(DEFAULT_WORK_ZONE_POLICY.runtimeUpdates).toBe("automatic");
    const { org, user } = await newOrg("Fresh");
    const policy = await stack.built.core.db.withTenant({ organizationId: org, userId: user }, (tx) =>
      loadWorkZonePolicy(tx),
    );
    expect(policy.runtimeUpdates).toBe("automatic");
    expect(policy.updatedAt).toBeNull();
  });

  it("an admin switches it to notify: answered, read back and audited once with the changed key", async () => {
    const before = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({ runtimeUpdates: "automatic" });

    const res = await put({ runtimeUpdates: "notify" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ runtimeUpdates: "notify" });
    const read = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(read.body).toMatchObject({ runtimeUpdates: "notify" });
    const row = await su.query(
      "select runtime_updates from app.work_zone_policies where organization_id = $1",
      [orgId],
    );
    expect(row.rows[0].runtime_updates).toBe("notify");

    const audits = await levelAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata.changed).toEqual(["runtimeUpdates"]);

    // The same body again changes nothing and audits nothing.
    expect((await put({ runtimeUpdates: "notify" })).status).toBe(200);
    expect(await levelAudits()).toHaveLength(1);
  });

  it("an unknown level is refused by the schema and nothing is written", async () => {
    const res = await put({ runtimeUpdates: "sometimes" });
    expect(res.status).toBe(400);
    const row = await su.query(
      "select runtime_updates from app.work_zone_policies where organization_id = $1",
      [orgId],
    );
    expect(row.rows[0].runtime_updates).toBe("notify");
  });

  it("a developer can neither read nor change it", async () => {
    expect((await dana.request("GET", "/api/v1/work-zone-policy")).status).toBe(403);
    expect((await put({ runtimeUpdates: "off" }, dana)).status).toBe(403);
    const row = await su.query(
      "select runtime_updates from app.work_zone_policies where organization_id = $1",
      [orgId],
    );
    expect(row.rows[0].runtime_updates).toBe("notify");
    expect(await levelAudits()).toHaveLength(1);
  });

  it("another organization still reads automatic, with or without its own row", async () => {
    const { org, user } = await newOrg("Beta");
    const { db } = stack.built.core;
    const read = () => db.withTenant({ organizationId: org, userId: user }, (tx) => loadWorkZonePolicy(tx));
    expect((await read()).runtimeUpdates).toBe("automatic");
    await su.query(
      "insert into app.work_zone_policies (organization_id, allow_fast_mode) values ($1, true)",
      [org],
    );
    expect(await read()).toMatchObject({ runtimeUpdates: "automatic", allowFastMode: true });
    // Not vacuous: org A reads its own notify.
    const a = await db.withTenant({ organizationId: orgId, userId: null }, (tx) => loadWorkZonePolicy(tx));
    expect(a.runtimeUpdates).toBe("notify");
  });

  it("a stored level that no longer parses reads back as automatic (tolerant read)", async () => {
    const { org, user } = await newOrg("Legacy");
    await su.query("insert into app.work_zone_policies (organization_id) values ($1)", [org]);
    // Only a superuser with the check constraint dropped can store an unknown level; restored right after.
    await su.query(
      "alter table app.work_zone_policies drop constraint work_zone_policies_runtime_updates_ck",
    );
    try {
      await su.query(
        "update app.work_zone_policies set runtime_updates = 'sometimes' where organization_id = $1",
        [org],
      );
      const policy = await stack.built.core.db.withTenant({ organizationId: org, userId: user }, (tx) =>
        loadWorkZonePolicy(tx),
      );
      expect(policy.runtimeUpdates).toBe("automatic");
    } finally {
      await su.query(
        "update app.work_zone_policies set runtime_updates = 'automatic' where organization_id = $1",
        [org],
      );
      await su.query(
        "alter table app.work_zone_policies add constraint work_zone_policies_runtime_updates_ck check (runtime_updates in ('automatic','notify','off'))",
      );
    }
  });
});

describe("07.16: the organization's cap on bot Work Zone sessions (D-15, PD-22)", () => {
  const capAudits = async () =>
    (
      await su.query(
        "select metadata from app.audit_events where action = 'work_zone_policy.updated' and metadata->'changed' @> '[\"botSessionsMax\"]'::jsonb order by occurred_at",
      )
    ).rows;

  it("an organization with no policy row reads 10", async () => {
    const org = randomUUID();
    const user = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Gamma', $2)", [
      org,
      `gamma-${org}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Gamma', $2)", [
      user,
      `${user}@gamma.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Gamma', 'admin')",
      [org, user],
    );
    const policy = await stack.built.core.db.withTenant({ organizationId: org, userId: user }, (tx) =>
      loadWorkZonePolicy(tx),
    );
    expect(policy.botSessionsMax).toBe(10);
  });

  it("an admin reads it and saves 0..1000, audited with the changed key", async () => {
    const res = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body!.botSessionsMax).toBe(10);

    const saved = await put({ botSessionsMax: 3 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body!.botSessionsMax).toBe(3);
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body!.botSessionsMax).toBe(3);
    const row = await su.query(
      "select bot_sessions_max from app.work_zone_policies where organization_id = $1",
      [orgId],
    );
    expect(row.rows[0].bot_sessions_max).toBe(3);
    expect((await capAudits()).at(-1)).toEqual({ metadata: { changed: ["botSessionsMax"] } });

    // 0 = bots never start sessions (the admin's switch).
    expect((await put({ botSessionsMax: 0 })).body!.botSessionsMax).toBe(0);
  });

  it("1001 is refused (400) and a non-admin cannot change it (403)", async () => {
    expect((await put({ botSessionsMax: 1001 })).status).toBe(400);
    expect((await put({ botSessionsMax: 5 }, dana)).status).toBe(403);
    const row = await su.query(
      "select bot_sessions_max from app.work_zone_policies where organization_id = $1",
      [orgId],
    );
    expect(row.rows[0].bot_sessions_max).toBe(0);
    expect((await put({ botSessionsMax: 10 })).body!.botSessionsMax).toBe(10);
  });
});

describe("07.17.1.1: the largest file a bot moves (D-07, PD-11)", () => {
  const fileAudits = async () =>
    (
      await su.query(
        `select metadata from app.audit_events where action = 'work_zone_policy.updated' and organization_id = $1
           and metadata->'changed' @> '["botFileMaxBytes"]'::jsonb order by occurred_at`,
        [orgId],
      )
    ).rows;
  const stored = async (org = orgId) =>
    Number(
      (
        await su.query("select bot_file_max_bytes from app.work_zone_policies where organization_id = $1", [
          org,
        ])
      ).rows[0]?.bot_file_max_bytes,
    );
  const errorOf = (res: { body: Record<string, unknown> | null }) =>
    (res.body?.error as { message?: string; details?: { field?: string } } | undefined) ?? {};

  it("an organization that never saved it reads 25 MiB, with the server's ceiling in the view", async () => {
    expect(BOT_FILE_LIMITS.defaultMaxBytes).toBe(26214400);
    expect(serverFileMaxBytes(stack.env)).toBe(SERVER_MAX);
    const res = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ botFileMaxBytes: 26214400, serverFileMaxBytes: SERVER_MAX });

    // No row at all reads the same default.
    const org = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Delta', $2)", [
      org,
      `delta-${org}`,
    ]);
    const fresh = await stack.built.core.db.withTenant({ organizationId: org, userId: null }, (tx) =>
      loadWorkZonePolicy(tx),
    );
    expect(fresh.botFileMaxBytes).toBe(26214400);
  });

  it("an admin saves 40 MiB: answered, read back, stored and audited once with the changed key", async () => {
    const res = await put({ botFileMaxBytes: 40 * MIB });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ botFileMaxBytes: 41943040, serverFileMaxBytes: SERVER_MAX });
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      botFileMaxBytes: 41943040,
    });
    expect(await stored()).toBe(41943040);
    const audits = await fileAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata.changed).toEqual(["botFileMaxBytes"]);

    // The same body again changes nothing and audits nothing.
    expect((await put({ botFileMaxBytes: 40 * MIB })).status).toBe(200);
    expect(await fileAudits()).toHaveLength(1);
  });

  it("a value above the server's ceiling is refused with the field and the ceiling; nothing is written", async () => {
    const res = await put({ botFileMaxBytes: SERVER_MAX + 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(errorCode(res)).toBe("invalid_work_zone_policy");
    expect(errorOf(res).details?.field).toBe("botFileMaxBytes");
    expect(errorOf(res).message).toContain("50 MB");
    // Not even another key of the same body.
    const mixed = await put({ botFileMaxBytes: SERVER_MAX + 1, allowFastMode: false });
    expect(mixed.status).toBe(400);
    expect(await stored()).toBe(41943040);
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      allowFastMode: true,
    });
    expect(await fileAudits()).toHaveLength(1);
  });

  it("a value below 1 MiB is refused by the contract", async () => {
    const res = await put({ botFileMaxBytes: MIB - 1 });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("validation_error");
    expect(await stored()).toBe(41943040);
  });

  it("a member without work_zone.manage cannot change it (403)", async () => {
    expect((await put({ botFileMaxBytes: 2 * MIB }, dana)).status).toBe(403);
    expect(await stored()).toBe(41943040);
    expect(await fileAudits()).toHaveLength(1);
  });

  it("organization B's admin sets its own; organization A still reads 40 MiB", async () => {
    const orgB = randomUUID();
    const userB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Epsilon', $2)", [
      orgB,
      `epsilon-${orgB}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Eps', $2)", [
      userB,
      `${userB}@eps.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eps', 'admin')",
      [orgB, userB],
    );
    const { db } = stack.built.core;
    const b = { organizationId: orgB, userId: userB };
    // B starts from the default, never A's 40 MiB.
    expect((await db.withTenant(b, (tx) => loadWorkZonePolicy(tx))).botFileMaxBytes).toBe(26214400);
    const saved = await db.withTenant(b, (tx) =>
      saveWorkZonePolicy(tx, { botFileMaxBytes: 10 * MIB }, userB, { serverFileMaxBytes: SERVER_MAX }),
    );
    expect(saved.changed).toEqual(["botFileMaxBytes"]);
    expect(await stored(orgB)).toBe(10 * MIB);
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      botFileMaxBytes: 41943040,
    });
    expect(await stored()).toBe(41943040);
  });
});

describe("07.13: the organization's browser switch (D-10)", () => {
  const browserAudits = async () =>
    (
      await su.query(
        `select metadata from app.audit_events where action = 'work_zone_policy.updated' and organization_id = $1
           and metadata->'changed' @> '["allowBrowser"]'::jsonb order by occurred_at`,
        [orgId],
      )
    ).rows;
  const stored = async () =>
    (await su.query("select allow_browser from app.work_zone_policies where organization_id = $1", [orgId]))
      .rows[0]?.allow_browser as boolean | undefined;

  it("an admin turns it on: answered, read back, stored and audited once with the changed key", async () => {
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      allowBrowser: false,
    });
    const res = await put({ allowBrowser: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ allowBrowser: true });
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      allowBrowser: true,
    });
    expect(await stored()).toBe(true);
    const audits = await browserAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata.changed).toEqual(["allowBrowser"]);

    // Absent in a later body = unchanged; the same value again audits nothing.
    expect((await put({ allowFastMode: false })).body).toMatchObject({ allowBrowser: true });
    expect((await put({ allowBrowser: true })).status).toBe(200);
    expect(await browserAudits()).toHaveLength(1);
  });

  it("a member without work_zone.manage cannot change it (403)", async () => {
    expect((await put({ allowBrowser: false }, dana)).status).toBe(403);
    expect(await stored()).toBe(true);
  });

  it("another organization reads its own default (off), never this org's switch", async () => {
    const orgB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Zeta', $2)", [
      orgB,
      `zeta-${orgB}`,
    ]);
    const { db } = stack.built.core;
    const read = (organizationId: string) =>
      db.withTenant({ organizationId, userId: null }, (tx) => loadWorkZonePolicy(tx));
    expect((await read(orgB)).allowBrowser).toBe(false);
    // With a row of its own that never set it: still off. Org A still reads on.
    await su.query("insert into app.work_zone_policies (organization_id) values ($1)", [orgB]);
    expect((await read(orgB)).allowBrowser).toBe(false);
    expect((await read(orgId)).allowBrowser).toBe(true);
  });

  it("turning it off is audited too", async () => {
    expect((await put({ allowBrowser: false })).body).toMatchObject({ allowBrowser: false });
    expect(await stored()).toBe(false);
    expect(await browserAudits()).toHaveLength(2);
  });
});

describe("07.13.1.1: the organization's session naming rule (D-08, PD-16)", () => {
  const RULE = "Start with the area, then the change";
  const ruleAudits = async () =>
    (
      await su.query(
        `select metadata from app.audit_events where action = 'work_zone_policy.updated' and organization_id = $1
           and metadata->'changed' @> '["sessionNamingRule"]'::jsonb order by occurred_at`,
        [orgId],
      )
    ).rows;
  const stored = async () =>
    (
      await su.query("select session_naming_rule from app.work_zone_policies where organization_id = $1", [
        orgId,
      ])
    ).rows[0]?.session_naming_rule as string | null | undefined;

  it("an admin saves it: read back, stored, audited with the key and never the text; blank clears it", async () => {
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      sessionNamingRule: null,
    });
    const res = await put({ sessionNamingRule: `  ${RULE}  ` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ sessionNamingRule: RULE });
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      sessionNamingRule: RULE,
    });
    expect(await stored()).toBe(RULE);
    const audits = await ruleAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata.changed).toEqual(["sessionNamingRule"]);
    const leaked = await su.query(
      "select count(*)::int as n from app.audit_events a where row_to_json(a)::text like '%Start with the area%'",
    );
    expect(leaked.rows[0].n).toBe(0);

    // Absent = unchanged; the same rule again audits nothing.
    expect((await put({ allowFastMode: true })).body).toMatchObject({ sessionNamingRule: RULE });
    expect((await put({ sessionNamingRule: RULE })).status).toBe(200);
    expect(await ruleAudits()).toHaveLength(1);

    expect((await put({ sessionNamingRule: "   " })).body).toMatchObject({ sessionNamingRule: null });
    expect(await stored()).toBeNull();
    expect(await ruleAudits()).toHaveLength(2);
    expect((await put({ sessionNamingRule: RULE })).status).toBe(200);
  });

  it("a rule over 600 characters is refused and a member without work_zone.manage cannot change it", async () => {
    expect((await put({ sessionNamingRule: "x".repeat(601) })).status).toBe(400);
    expect((await put({ sessionNamingRule: "Mine" }, dana)).status).toBe(403);
    expect(await stored()).toBe(RULE);
  });

  it("a rule-only change re-decides no live session; any other change still does (07.5)", async () => {
    expect((await put({ allowedPermissionModes: ["plan", "default", "acceptEdits"] })).status).toBe(200);
    const id = await startSession(admin, device, projectId, { title: "Rules" });
    const patch = await admin.request("PATCH", `/api/v1/work-sessions/${id}/settings`, {
      permissionMode: "acceptEdits",
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    device.ack((await device.command("session.configure", id)).id);
    // The stored policy narrows behind the API's back: only a re-decision would clamp the session now.
    await su.query(
      "update app.work_zone_policies set allowed_permission_modes = '{plan,default}' where organization_id = $1",
      [orgId],
    );
    expect((await put({ sessionNamingRule: "Area first" })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    expect(device.pending("session.configure").filter((f) => f.sessionId === id)).toHaveLength(0);

    expect((await put({ allowFastMode: false })).status).toBe(200);
    const configure = await device.command("session.configure", id);
    expect(configure.payload).toMatchObject({ reason: "policy", settings: { permissionMode: "default" } });
    device.ack(configure.id);
  });
});

describe("07.22: the Git sites members may copy a new project from (D-06)", () => {
  const hostAudits = async (org = orgId) =>
    (
      await su.query(
        `select metadata from app.audit_events where action = 'work_zone_policy.updated' and organization_id = $1
           and metadata->'changed' @> '["allowedCloneHosts"]'::jsonb order by occurred_at`,
        [org],
      )
    ).rows;
  const stored = async (org = orgId) =>
    (
      await su.query("select allowed_clone_hosts from app.work_zone_policies where organization_id = $1", [
        org,
      ])
    ).rows[0]?.allowed_clone_hosts as string[] | undefined;
  const read = (organizationId: string) =>
    stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) => loadWorkZonePolicy(tx));

  it("an organization without a policy row, or with one that never set them, reads the four defaults", async () => {
    expect([...DEFAULT_CLONE_HOSTS]).toEqual(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);
    const org = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Eta', $2)", [
      org,
      `eta-${org}`,
    ]);
    expect((await read(org)).allowedCloneHosts).toEqual([...DEFAULT_CLONE_HOSTS]);
    // Organization A has a row by now (earlier cases) and never chose its sites.
    expect(await stored()).toEqual([...DEFAULT_CLONE_HOSTS]);
    const res = await admin.request("GET", "/api/v1/work-zone-policy");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body!.allowedCloneHosts).toEqual([...DEFAULT_CLONE_HOSTS]);
  });

  it("an admin saves a list: answered, stored and audited once with the added and removed host names", async () => {
    const res = await put({ allowedCloneHosts: ["github.com", "Git.Example.com"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body!.allowedCloneHosts).toEqual(["github.com", "git.example.com"]);
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body!.allowedCloneHosts).toEqual([
      "github.com",
      "git.example.com",
    ]);
    expect(await stored()).toEqual(["github.com", "git.example.com"]);
    const audits = await hostAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toEqual({
      changed: ["allowedCloneHosts"],
      allowedCloneHosts: {
        added: ["git.example.com"],
        removed: ["gitlab.com", "bitbucket.org", "codeberg.org"],
      },
    });

    // Absent in a later body = unchanged; the same list again (in any order) audits nothing.
    expect((await put({ allowFastMode: false })).body!.allowedCloneHosts).toEqual([
      "github.com",
      "git.example.com",
    ]);
    expect((await put({ allowedCloneHosts: ["git.example.com", "github.com"] })).status).toBe(200);
    expect(await hostAudits()).toHaveLength(1);
    // A change of another key carries no host lists.
    expect((await put({ allowFastMode: true })).status).toBe(200);
    const other = await su.query(
      `select metadata from app.audit_events where action = 'work_zone_policy.updated' and organization_id = $1
         order by occurred_at desc limit 1`,
      [orgId],
    );
    expect(other.rows[0].metadata).toEqual({ changed: ["allowFastMode"] });
  });

  it("a wildcard entry is kept as written; an empty list turns copying off", async () => {
    expect((await put({ allowedCloneHosts: ["*.example.org", "github.com"] })).status).toBe(200);
    expect(await stored()).toEqual(["*.example.org", "github.com"]);
    const res = await put({ allowedCloneHosts: [] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body!.allowedCloneHosts).toEqual([]);
    expect(await stored()).toEqual([]);
    const audits = await hostAudits();
    expect(audits).toHaveLength(3);
    expect(audits[2].metadata.allowedCloneHosts).toEqual({
      added: [],
      removed: ["*.example.org", "github.com"],
    });
    expect((await put({ allowedCloneHosts: ["github.com"] })).status).toBe(200);
  });

  it("names the egress policy refuses are refused with clone_host_refused and nothing is stored", async () => {
    const before = await hostAudits();
    for (const host of [
      "metadata.google.internal",
      "instance-data.ec2.internal",
      // A wildcard that would reach a metadata name.
      "*.google.internal",
      "*.ec2.internal",
    ]) {
      const res = await put({ allowedCloneHosts: ["github.com", host] });
      expect(res.status, `${host}: ${JSON.stringify(res.body)}`).toBe(400);
      expect(errorCode(res), host).toBe("clone_host_refused");
      expect((res.body!.error as { details?: { host?: string } }).details?.host).toBe(host);
    }
    // Not even another key of the same body.
    const mixed = await put({ allowedCloneHosts: ["metadata.google.internal"], allowFastMode: false });
    expect(mixed.status).toBe(400);
    expect(await stored()).toEqual(["github.com"]);
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body).toMatchObject({
      allowFastMode: true,
    });
    expect(await hostAudits()).toHaveLength(before.length);
  });

  it("local, platform and address entries never pass: the contract's grammar first, the egress rule behind it", async () => {
    for (const host of [
      "localhost",
      "redis",
      "sandbox-egress",
      "169.254.169.254",
      "10.0.0.1",
      "*.internal",
      "a.localhost",
    ]) {
      const res = await put({ allowedCloneHosts: [host] });
      expect(res.status, host).toBe(400);
      expect(errorCode(res), host).toBe("validation_error");
    }
    expect(await stored()).toEqual(["github.com"]);
    // The API's own check refuses them too, whatever reaches it (defence in depth behind the contract).
    for (const host of [
      "localhost",
      "a.localhost",
      "*.localhost",
      "metadata",
      "metadata.google.internal",
      "*.google.internal",
      "redis",
      "postgres",
      "sandbox-egress",
      "169.254.169.254",
      "10.0.0.1",
      "8.8.8.8",
      "::1",
      "[fd00::1]",
    ]) {
      expect(cloneHostRefused(host), host).toBe(true);
    }
    for (const host of [
      "github.com",
      "git.example.com",
      "*.example.org",
      "api.github.com",
      "redis.example.com",
    ]) {
      expect(cloneHostRefused(host), host).toBe(false);
    }
  });

  it("a stored entry that no longer passes is dropped on read, never widened back to the defaults", async () => {
    await su.query(
      "update app.work_zone_policies set allowed_clone_hosts = '{github.com,metadata.google.internal,localhost}' where organization_id = $1",
      [orgId],
    );
    expect((await read(orgId)).allowedCloneHosts).toEqual(["github.com"]);
    await su.query(
      "update app.work_zone_policies set allowed_clone_hosts = '{github.com}' where organization_id = $1",
      [orgId],
    );
  });

  it("a member without work_zone.manage can neither read nor change the list (403)", async () => {
    expect((await dana.request("GET", "/api/v1/work-zone-policy")).status).toBe(403);
    expect((await put({ allowedCloneHosts: ["git.example.com"] }, dana)).status).toBe(403);
    expect(await stored()).toEqual(["github.com"]);
  });

  it("organization B keeps its own list; A's admin never reads or changes it", async () => {
    const orgB = randomUUID();
    const userB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Theta', $2)", [
      orgB,
      `theta-${orgB}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Tess', $2)", [
      userB,
      `${userB}@theta.test`,
    ]);
    await su.query(
      "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Tess', 'admin')",
      [orgB, userB],
    );
    const b = { organizationId: orgB, userId: userB };
    const saved = await stack.built.core.db.withTenant(b, (tx) =>
      saveWorkZonePolicy(tx, { allowedCloneHosts: ["git.theta.test"] }, userB, {
        serverFileMaxBytes: SERVER_MAX,
      }),
    );
    expect(saved.changed).toEqual(["allowedCloneHosts"]);
    expect(saved.cloneHosts).toEqual({
      added: ["git.theta.test"],
      removed: ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"],
    });
    expect(await stored(orgB)).toEqual(["git.theta.test"]);
    // A's view and A's PUT never touch B's row.
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body!.allowedCloneHosts).toEqual([
      "github.com",
    ]);
    expect((await put({ allowedCloneHosts: ["github.com", "gitlab.com"] })).status).toBe(200);
    expect(await stored(orgB)).toEqual(["git.theta.test"]);
    expect((await read(orgB)).allowedCloneHosts).toEqual(["git.theta.test"]);
  });
});

it("save and clear completed archive age without altering unrelated policy", async () => {
  const url = "/api/v1/work-zone-policy";
  const history = async () =>
    (
      await su.query(
        `select metadata from app.audit_events where organization_id=$1 and action='work_zone_policy.updated'
        and metadata->'changed' ? 'completedArchiveDays' order by occurred_at`,
        [orgId],
      )
    ).rows;
  const before = (await admin.request("GET", url)).body!;
  expect(before.completedArchiveDays).toBeNull();
  expect((await put({ completedArchiveDays: 3 }, dana)).status).toBe(403);
  for (const invalid of [0, -1, 3651, 1.5, "14", true]) {
    expect((await put({ completedArchiveDays: invalid })).status).toBe(400);
  }
  expect(await history()).toEqual([]);
  const saved = await put({ completedArchiveDays: 3650 });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ ...before, updatedAt: expect.any(String), completedArchiveDays: 3650 });
  expect((await put({ completedArchiveDays: 3650 })).status).toBe(200);
  // An older client only knows about the independent scratch retention policy.
  const keep = await put({ scratchRetentionDays: 8 });
  expect(keep.status).toBe(200);
  expect(keep.body).toMatchObject({ scratchRetentionDays: 8, completedArchiveDays: 3650 });
  expect((await admin.request("GET", url)).body!.completedArchiveDays).toBe(3650);
  expect((await put({ completedArchiveDays: null })).status).toBe(200);
  expect((await admin.request("GET", url)).body).toMatchObject({
    ...before,
    updatedAt: expect.any(String),
    scratchRetentionDays: 8,
    completedArchiveDays: null,
  });
  const change = { metadata: { changed: ["completedArchiveDays"] } };
  expect(await history()).toEqual([change, change]);
});

it("an overlapping older client cannot turn archiving back on after a disable", async () => {
  expect((await put({ completedArchiveDays: 14 })).status).toBe(200);
  const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
  let older: ReturnType<typeof put> | undefined;
  try {
    await holder.query("begin");
    const blockedBy = (await holder.query("select pg_backend_pid() as pid")).rows[0].pid;
    const changed = await holder.query(
      "update app.work_zone_policies set completed_archive_days=null where organization_id=$1 returning organization_id",
      [orgId],
    );
    expect(changed.rows).toEqual([{ organization_id: orgId }]);
    older = put({ scratchRetentionDays: 22 });
    await eventually(
      async () =>
        (
          await su.query(
            "select 1 from pg_stat_activity where datname=current_database() and usename='ocw_app' and $1=any(pg_blocking_pids(pid))",
            [blockedBy],
          )
        ).rows.length === 1,
    );
    await holder.query("commit");
    const res = await older;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scratchRetentionDays: 22, completedArchiveDays: null });
    expect((await admin.request("GET", "/api/v1/work-zone-policy")).body!.completedArchiveDays).toBeNull();
  } finally {
    await holder.end();
    await older;
  }
});

describe("artifact storage policy", () => {
  const url = "/api/v1/work-zone-policy";
  const current = async (client = admin) => {
    const result = await client.request("GET", url);
    expect(result.status).toBe(200);
    return result.body!;
  };
  const revision = (n: number) => ({ expectedArtifactPolicyRevision: n });
  const trail = async () =>
    (
      await su.query(
        `select actor_kind,actor_id,user_id,resource_id,metadata from app.audit_events
   where organization_id=$1 and action='work_zone_policy.updated' and metadata->'changed' ?| array['artifactStorageMode','artifactRetentionDays']
   order by occurred_at,id`,
        [orgId],
      )
    ).rows;
  const ownerId = async () =>
    String(
      (
        await su.query("select user_id from app.org_members where organization_id=$1 and role='admin'", [
          orgId,
        ])
      ).rows[0].user_id,
    );
  it("requires an explicit opt-in and revision before storing any Work Zone artifact", async () => {
    const before = await current();
    expect(before).toMatchObject({
      artifactStorageMode: "disabled",
      artifactRetentionDays: 30,
      artifactPolicyRevision: 1,
    });
    const result = await put({ ...revision(1), artifactStorageMode: "enabled", artifactRetentionDays: 7 });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ...before,
      updatedAt: expect.any(String),
      artifactStorageMode: "enabled",
      artifactRetentionDays: 7,
      artifactPolicyRevision: 2,
    });
    const saved = await current();
    expect(saved).toEqual(result.body);
    expect(
      (await put({ ...revision(2), artifactStorageMode: "enabled", artifactRetentionDays: 7 })).body,
    ).toEqual(saved);
    const actor = await ownerId();
    expect(await trail()).toEqual([
      {
        actor_kind: "user",
        actor_id: actor,
        user_id: actor,
        resource_id: orgId,
        metadata: { changed: ["artifactStorageMode", "artifactRetentionDays"] },
      },
    ]);
  });

  it("rejects unversioned, invalid, foreign and non-admin edits before changing anything", async () => {
    const before = await current();
    const audit = await trail();
    const valid = { ...revision(2), artifactStorageMode: "encrypted_only" };
    for (const patch of [
      { artifactRetentionDays: 30 },
      { artifactStorageMode: "enabled" },
      revision(2),
      { ...valid, artifactStorageMode: null },
      { ...valid, artifactStorageMode: "automatic" },
      { ...valid, artifactStorageMode: "encrypted-only" },
      { ...valid, organizationId: randomUUID() },
      { ...valid, artifactPolicyRevision: 3 },
      { ...valid, artifactDisabledRevision: 1 },
      ...[null, 0, -1, 3651, 1.5, "30", true].map((artifactRetentionDays) => ({
        ...valid,
        artifactRetentionDays,
      })),
      ...[null, 0, -1, 2_147_483_648, 1.5, "2", true].map((expectedArtifactPolicyRevision) => ({
        ...valid,
        expectedArtifactPolicyRevision,
      })),
    ])
      expect((await put(patch)).status).toBe(400);
    expect((await put(valid, dana)).status).toBe(403);
    expect(await current()).toEqual(before);
    expect(await trail()).toEqual(audit);
  });

  it("keeps old clients and custom retention changes independent and requires protection", async () => {
    const original = await current();
    const actor = { organizationId: orgId, userId: await ownerId() };
    const decision = (check: ArtifactStorageCheck) =>
      stack.built.core.db.withTenant(actor, (tx) => decideArtifactStorage(tx, check));
    const pending = { kind: "pending", sensitive: false, protectedStorage: true, policyRevision: 2 } as const;
    expect(await decision(pending)).toMatchObject({
      allowed: true,
      mode: "enabled",
      revision: 2,
      retentionDays: 7,
    });
    for (const fields of [
      { protectedStorage: false },
      { sensitive: true },
      { policyRevision: 1 },
      { policyRevision: 3 },
    ])
      expect(await decision({ ...pending, ...fields })).toStrictEqual({ allowed: false });
    const changed = await put({ ...revision(2), artifactStorageMode: "encrypted_only" });
    expect(changed.body).toMatchObject({
      ...original,
      updatedAt: expect.any(String),
      artifactStorageMode: "encrypted_only",
      artifactPolicyRevision: 3,
    });
    expect(await decision(pending)).toStrictEqual({ allowed: false });
    const day = 86400000;
    const publishedAt = new Date(Date.now() - day);
    const stored = {
      ...pending,
      kind: "stored",
      formatVerified: true,
      keyVerified: true,
      publishedAt,
      expiresAt: new Date(publishedAt.getTime() + 90 * day),
    } as const;
    for (const fields of [
      { protectedStorage: false },
      { sensitive: true },
      { formatVerified: false },
      { keyVerified: false },
    ])
      expect(await decision({ ...stored, ...fields })).toStrictEqual({ allowed: false });
    const shortened = new Date(publishedAt.getTime() + 7 * day);
    expect(await decision(stored)).toMatchObject({
      allowed: true,
      mode: "encrypted_only",
      expiresAt: shortened,
    });
    expect(await decision({ ...stored, expiresAt: new Date(0) })).toStrictEqual({ allowed: false });
    expect(await decision({ ...stored, publishedAt: new Date(Date.now() - 8 * day) })).toStrictEqual({
      allowed: false,
    });
    let rev = 3;
    for (const days of [30, 90, 13, 1, 3650]) {
      const saved = await put({ ...revision(rev), artifactRetentionDays: days });
      rev++;
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({
        artifactRetentionDays: days,
        artifactPolicyRevision: rev,
        artifactStorageMode: "encrypted_only",
      });
      expect((await put({ scratchRetentionDays: 11 })).body).toMatchObject({
        artifactRetentionDays: days,
        artifactPolicyRevision: rev,
        artifactStorageMode: "encrypted_only",
        scratchRetentionDays: 11,
      });
      if (days === 30)
        expect(await decision({ ...stored, expiresAt: shortened })).toMatchObject({
          allowed: true,
          expiresAt: shortened,
        });
      if (days === 1) expect(await decision(stored)).toStrictEqual({ allowed: false });
    }
  });

  it("notifies a second API only after commit and keeps a disabled generation retired", async () => {
    const second = await startSecondInstance(stack);
    try {
      const peer = new TestClient(second.baseUrl);
      peer.cookies = new Map(admin.cookies);
      const before = await current(peer);
      const rev = Number(before.artifactPolicyRevision);
      const events: unknown[] = [];
      const unsubscribe = await second.built.core.bus.subscribe(artifactPolicyChannel(orgId), (message) =>
        events.push(JSON.parse(message)),
      );
      try {
        const actor = { organizationId: orgId, userId: await ownerId() };
        const check = (policyRevision: number) =>
          second.built.core.db.withTenant(actor, (tx) =>
            decideArtifactStorage(tx, {
              kind: "pending",
              sensitive: false,
              protectedStorage: true,
              policyRevision,
            }),
          );
        expect(await check(rev)).toMatchObject({ allowed: true });
        const disabled = await put({ ...revision(rev), artifactStorageMode: "disabled" });
        expect(disabled.status).toBe(200);
        await eventually(async () => events.length === 1);
        expect(events).toEqual([{ revision: rev + 1, disabledRevision: rev + 1, cleanup: true }]);
        expect(await current(peer)).toMatchObject({
          artifactStorageMode: "disabled",
          artifactPolicyRevision: rev + 1,
        });
        expect(await check(rev + 1)).toEqual({ allowed: false });
        const unchanged = await put({ ...revision(rev + 1), artifactStorageMode: "disabled" });
        expect(unchanged.body).toEqual(disabled.body);
        const stale = await put(
          { ...revision(rev), artifactStorageMode: "enabled", scratchRetentionDays: 33 },
          peer,
        );
        expect([stale.status, errorCode(stale)]).toEqual([409, "artifact_policy_changed"]);
        expect(await current()).toEqual(disabled.body);
        const next = await put({ ...revision(rev + 1), artifactStorageMode: "enabled" }, peer);
        expect(next.body).toMatchObject({ artifactStorageMode: "enabled", artifactPolicyRevision: rev + 2 });
        await eventually(async () => events.length === 2);
        expect(events[1]).toMatchObject({ revision: rev + 2, disabledRevision: rev + 1 });
        expect(await check(rev + 2)).toMatchObject({ allowed: true });
        expect(await check(rev)).toEqual({ allowed: false });
        const stored = await second.built.core.db.withTenant(actor, (tx) =>
          decideArtifactStorage(tx, {
            kind: "stored",
            sensitive: false,
            protectedStorage: true,
            policyRevision: rev,
            formatVerified: true,
            keyVerified: true,
            publishedAt: new Date(Date.now() - 1000),
            expiresAt: new Date(Date.now() + 60000),
          }),
        );
        expect(stored).toEqual({ allowed: false });
      } finally {
        await unsubscribe();
      }
    } finally {
      await second.stop();
    }
  }, 90000);

  it("serializes concurrent first edits and preserves other tenants", async () => {
    const b = { organizationId: randomUUID(), userId: randomUUID() };
    await su.query("insert into auth.organization(id,name,slug) values ($1,'Fixture',$2)", [
      b.organizationId,
      b.organizationId,
    ]);
    await su.query("insert into auth.user(id,name,email) values ($1,'Admin',$2)", [
      b.userId,
      `${b.userId}@example.test`,
    ]);
    await su.query(
      "insert into app.org_members(organization_id,user_id,display_name,role) values ($1,$2,'Admin','admin')",
      [b.organizationId, b.userId],
    );
    const { db } = stack.built.core;
    const options = { serverFileMaxBytes: SERVER_MAX };
    const before = await current();
    expect(await db.withTenant(b, (tx) => loadWorkZonePolicy(tx))).toMatchObject({
      artifactStorageMode: "disabled",
      artifactRetentionDays: 30,
      artifactPolicyRevision: 1,
      updatedAt: null,
    });
    const winner = await Promise.allSettled([
      db.withTenant(b, (tx) =>
        saveWorkZonePolicy(tx, { ...revision(1), artifactStorageMode: "enabled" }, b.userId, options),
      ),
      db.withTenant(b, (tx) =>
        saveWorkZonePolicy(tx, { ...revision(1), artifactStorageMode: "encrypted_only" }, b.userId, options),
      ),
    ]);
    expect(winner.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = winner.find((r) => r.status === "rejected");
    expect(failure?.reason).toMatchObject({ code: "artifact_policy_changed", statusCode: 409 });
    const saved = await db.withTenant(b, (tx) => loadWorkZonePolicy(tx));
    expect(saved).toMatchObject({
      artifactPolicyRevision: 2,
      artifactStorageMode: expect.stringMatching(/^(enabled|encrypted_only)$/),
    });
    const outsider = await ownerId();
    await expect(
      db.withTenant({ ...b, userId: outsider }, (tx) =>
        saveWorkZonePolicy(tx, { ...revision(2), artifactStorageMode: "disabled" }, outsider, options),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      db.withTenant(b, (tx) =>
        saveWorkZonePolicy(tx, { ...revision(2), artifactStorageMode: "disabled" }, outsider, options),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await db.withTenant(b, (tx) => loadWorkZonePolicy(tx))).toEqual(saved);
    expect(await current()).toEqual(before);
  });

  it("revalidates explicit denials after a save waits for the policy row", async () => {
    const before = await current();
    const oldAudit = await trail();
    const rule = randomUUID();
    const actor = await ownerId();
    const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
    await holder.connect();
    let blocked: ReturnType<typeof put> | undefined;
    try {
      await holder.query("begin");
      const locked = await holder.query(
        "select pg_backend_pid() as pid from app.work_zone_policies where organization_id=$1 for update",
        [orgId],
      );
      blocked = put({
        ...revision(Number(before.artifactPolicyRevision)),
        artifactStorageMode: "disabled",
        scratchRetentionDays: 43,
      });
      await eventually(
        async () =>
          (
            await su.query(
              "select 1 from pg_stat_activity where datname=current_database() and usename='ocw_app' and $1=any(pg_blocking_pids(pid))",
              [locked.rows[0].pid],
            )
          ).rows.length === 1,
      );
      await holder.query(
        "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values($1,$2,'user',$3,'work_zone.manage','deny')",
        [rule, orgId, actor],
      );
      await holder.query("commit");
      expect((await blocked).status).toBe(403);
      expect((await admin.request("GET", url)).status).toBe(403);
    } finally {
      await holder.end();
      await blocked;
      await su.query("delete from app.permission_rules where id=$1 and organization_id=$2", [rule, orgId]);
    }
    expect(await current()).toEqual(before);
    expect(await trail()).toEqual(oldAudit);
  });

  it("commits concurrent unrelated controls without restoring a stale artifact policy", async () => {
    const before = await current();
    const rev = Number(before.artifactPolicyRevision);
    const [disable, unrelated] = await Promise.all([
      put({ ...revision(rev), artifactStorageMode: "disabled" }),
      put({ scratchRetentionDays: 17 }),
    ]);
    expect([disable.status, unrelated.status]).toEqual([200, 200]);
    const final = await current();
    expect(final).toMatchObject({
      ...before,
      updatedAt: expect.any(String),
      scratchRetentionDays: 17,
      artifactStorageMode: "disabled",
      artifactPolicyRevision: rev + 1,
    });
    const stale = await put({ ...revision(rev), artifactStorageMode: "enabled", scratchRetentionDays: 22 });
    expect(stale.status).toBe(409);
    expect(await current()).toEqual(final);
  });
});
