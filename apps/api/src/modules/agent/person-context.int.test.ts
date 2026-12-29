import { randomUUID } from "node:crypto";
import { MEMORY_LIMITS, TURN_PERSON_CONTEXT_BYTES, TurnPersonContext } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertConnectorAccount } from "../../testing-connectors";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { storeSharedAccount } from "../connectors";
import { createPermissionService } from "../organization";
import { buildPersonContext } from "./person-context";

/**
 * 07.26-10 Task 3 (AGS4-01; D-04): what OCW already knows about Ana, for Nova's onboarding interview. Built as Ana under
 * RLS from an allowlist: her name, zone, role, units with their leads' names, her team projects, connectors and Nova's
 * name; never an email, an id other than Nova's (inside the import path) or another member's private data; at most
 * 12 KiB (Phase 33 D-03: room for a full 6 KiB profile). Seeded with the superuser. Real PostgreSQL.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` ("Sam Lee", standard), Mia = `s.alex` ("Alex Kim"), Sam (admin) =
 * `s.victor`, Leo = `s.eve` (organization B).
 */

let s: SandboxStack;
let novaId: string;
let novaScope: string;
const unitIds: Record<string, string> = {};
const projectIds: string[] = [];
const serverIds: string[] = [];

const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;

async function contextAs(orgId: string, userId: string, agentId: string, locale: string | null = "es-ES") {
  const perms = createPermissionService(core());
  return core().db.withTenant({ organizationId: orgId, userId }, (tx) =>
    buildPersonContext(tx, { userId, agentId, locale, perms }),
  );
}

async function unit(kind: "department" | "team" | "project", name: string, parent: string | null) {
  const id = randomUUID();
  const path = parent
    ? [...((await q("select path from app.org_units where id = $1", [parent]))[0]!.path as string[]), id]
    : [id];
  await s.su.query(
    "insert into app.org_units (id, organization_id, parent_id, kind, name, path) values ($1, $2, $3, $4, $5, $6::uuid[])",
    [id, s.orgA, parent, kind, name, path],
  );
  return id;
}
const member = (unitId: string, userId: string, role: "member" | "lead" = "member") =>
  s.su.query(
    "insert into app.unit_memberships (organization_id, unit_id, user_id, role) values ($1, $2, $3, $4)",
    [s.orgA, unitId, userId, role],
  );
async function server(name: string, authMode: string) {
  const id = randomUUID();
  await s.su.query(
    `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode)
     values ($1, $2, $3, $4, 'streamable-http', 'https://mcp.example.test/mcp', 'ready', $5)`,
    [id, s.orgA, name, `m${id.replace(/-/gu, "").slice(0, 8)}`, authMode],
  );
  serverIds.push(id);
  return id;
}

beforeAll(async () => {
  s = await startSandboxStack();
  novaId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>))
    .agent.id;
  novaScope = (
    await ok(
      s.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: novaId }) as Promise<Res>,
    )
  ).id;

  // Mia's own private data, which Ana's context must never carry.
  const muse = (await ok(s.alex.request("POST", "/api/v1/agents/personal", { name: "Muse" }) as Promise<Res>))
    .agent.id;
  const museScope = (
    await ok(
      s.alex.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: muse }) as Promise<Res>,
    )
  ).id;
  await ok(
    s.alex.request("POST", `/api/v1/memory/scopes/${museScope}/files`, {
      path: "PROFILE.md",
      content: "## Who you are\nMIA-PRIVATE-PROFILE text.\n",
    }) as Promise<Res>,
  );

  unitIds.sales = await unit("department", "Sales Iberia", null);
  await member(unitIds.sales, s.samId);
  await member(unitIds.sales, s.alexId, "lead");
  unitIds.platform = await unit("team", "Platform", null);
  await member(unitIds.platform, s.samId, "lead");
  for (let i = 1; i <= 25; i++) {
    const id = await unit("project", `Project ${String(i).padStart(2, "0")}`, unitIds.platform);
    await member(id, s.samId);
    projectIds.push(id);
  }
  // Project 01 is archived: never listed.
  await s.su.query(
    "insert into app.work_project_settings (organization_id, unit_id, updated_by, archived_at) values ($1, $2, $3, now())",
    [s.orgA, projectIds[0], s.victorId],
  );

  const holded = await server("Holded", "per_member_oauth");
  await insertConnectorAccount(s.su, {
    organization_id: s.orgA,
    server_id: holded,
    custody: "member",
    owner_user_id: s.samId,
  });
  for (let i = 1; i <= 35; i++) await server(`Tool ${String(i).padStart(2, "0")}`, "per_member_secret");
  await server("Aaa Org Drive", "org_oauth");

  await s.su.query(
    "insert into app.person_preferences (organization_id, user_id, time_zone) values ($1, $2, 'Europe/Madrid') on conflict (organization_id, user_id) do update set time_zone = 'Europe/Madrid'",
    [s.orgA, s.samId],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("person_context for Ana (D-04)", () => {
  it("names her display name, time zone, role, units with their leads, 20 projects, connectors, Nova and the locale", async () => {
    const ctx = await contextAs(s.orgA, s.samId, novaId);
    expect(ctx).not.toBeNull();
    expect(ctx).toMatchObject({
      displayName: "Sam Lee",
      timeZone: "Europe/Madrid",
      orgRole: "standard",
      agentName: "Nova",
      locale: "es-ES",
      importPath: `/agent/${novaId}/import`,
      currentProfile: null,
      connectorsConnected: ["Holded"],
    });
    expect(ctx!.units).toEqual([
      { name: "Platform", role: "lead", leads: [] },
      { name: "Sales Iberia", role: "member", leads: ["Alex Kim"] },
    ]);
    expect(ctx!.workZoneProjects).toEqual(
      Array.from({ length: 20 }, (_, i) => `Project ${String(i + 2).padStart(2, "0")}`),
    );
    expect(ctx!.connectorsAvailable).toHaveLength(30);
    expect(ctx!.connectorsAvailable[0]).toBe("Aaa Org Drive");
    expect(ctx!.connectorsAvailable).not.toContain("Holded");

    // After Ana saves a profile, the context carries its text.
    const profile = "## Who you are\nAna, account manager.\n";
    await ok(
      s.sam.request("POST", `/api/v1/memory/scopes/${novaScope}/files`, {
        path: "PROFILE.md",
        content: profile,
      }) as Promise<Res>,
    );
    expect((await contextAs(s.orgA, s.samId, novaId))?.currentProfile).toBe(profile);
  });

  it("07.40 (CC-04): lists only her own connected accounts, once per service; never a company, team or Mia's account", async () => {
    const serverId = async (name: string) =>
      (await q("select id from app.mcp_servers where name = $1", [name]))[0]!.id as string;
    const drive = await serverId("Aaa Org Drive");
    const holded = await serverId("Holded");
    const tool01 = await serverId("Tool 01");
    const tool02 = await serverId("Tool 02");
    const tool03 = await serverId("Tool 03");
    const seeded: string[] = [];
    const own = async (userId: string, serverId: string, label: string, status = "connected") => {
      const id = randomUUID();
      // A member account that exists only in connector_accounts (written there directly, not mirrored).
      await s.su.query(
        `insert into app.connector_accounts (id, organization_id, server_id, custody, method, audience_kind,
           owner_user_id, label, label_key, aad_form, status, created_by)
         values ($1, $2, $3, 'member', 'secret', 'owner', $4, $5, lower($5), 1, $6, $4)`,
        [id, s.orgA, serverId, userId, label, status],
      );
      seeded.push(id);
    };
    const { core: c } = s.stack.built;
    const shared = (label: string, audience: Parameters<typeof storeSharedAccount>[2]["audience"]) =>
      c.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
        storeSharedAccount(tx, c, {
          serverId: drive,
          label,
          audience,
          method: "oauth",
          bundle: {
            kind: "oauth",
            accessToken: `synthetic-${label}`,
            expiresAt: null,
            scopes: [],
            issuer: "https://issuer.example.test",
            clientId: "synthetic-client",
            resource: "https://mcp.example.test/mcp",
            tokenEndpoint: "https://issuer.example.test/token",
            revocationEndpoint: null,
            authMethod: "none",
            accountLabel: null,
          },
          createdBy: s.victorId,
        }),
      );
    try {
      // The company account and a Platform-only account Ana may use: pooled, never "her" connected services.
      seeded.push((await shared("info@", { kind: "company" })).id);
      seeded.push((await shared("platform@", { kind: "units", unitIds: [unitIds.platform!] })).id);
      // Mia's own accounts: on Holded (which Ana connected too) and on Tool 01.
      await own(s.alexId, holded, "Mia Holded");
      await own(s.alexId, tool01, "Mia Tool");
      // Ana: a second own account on Holded, a connected own account on Tool 02, one needing reconnection on Tool 03.
      await own(s.samId, holded, "Work");
      await own(s.samId, tool02, "Mine");
      await own(s.samId, tool03, "Stale", "needs_reconnect");

      const ctx = await contextAs(s.orgA, s.samId, novaId);
      expect(ctx!.connectorsConnected).toEqual(["Holded", "Tool 02"]);
      expect(ctx!.connectorsAvailable).not.toContain("Tool 02");
      // Mia sees her own, never Ana's.
      const muse = (await q("select id from app.agents where name = 'Muse'"))[0]!.id as string;
      expect((await contextAs(s.orgA, s.alexId, muse))!.connectorsConnected).toEqual(["Holded", "Tool 01"]);
    } finally {
      await s.su.query("delete from app.connector_accounts where id = any($1::uuid[])", [seeded]);
    }
  });

  it("never contains an email, an id other than Nova's, or Mia's private data; ≤ 12 KiB with a full profile and 120-character names", async () => {
    const ctx = await contextAs(s.orgA, s.samId, novaId);
    const json = JSON.stringify(ctx);
    expect(Object.keys(ctx!).sort()).toEqual(
      [
        "agentName",
        "connectorsAvailable",
        "connectorsConnected",
        "currentProfile",
        "displayName",
        "importPath",
        "locale",
        "orgRole",
        "timeZone",
        "units",
        "workZoneProjects",
      ].sort(),
    );
    for (const secret of ["sam@example.test", "alex@example.test", "Muse", "MIA-PRIVATE-PROFILE", "@"]) {
      expect(json).not.toContain(secret);
    }
    expect(json.match(UUID)).toEqual([novaId]);

    // A 120-character name on every seeded row, and a near-6 KiB profile (Phase 33 D-03): still ≤ 12 KiB, the profile
    // whole, the lists cut from the least useful end.
    const long = (prefix: string) => `${prefix} ${"x".repeat(120 - prefix.length - 1)}`;
    for (const [i, id] of [...Object.values(unitIds), ...projectIds].entries()) {
      await s.su.query("update app.org_units set name = $2 where id = $1", [
        id,
        long(`U${String(i).padStart(3, "0")}`),
      ]);
    }
    for (const [i, id] of serverIds.entries()) {
      await s.su.query("update app.mcp_servers set name = $2 where id = $1", [
        id,
        long(`S${String(i).padStart(3, "0")}`),
      ]);
    }
    await s.su.query("update app.org_members set display_name = $2 where user_id = $1", [
      s.alexId,
      long("Alex"),
    ]);
    const sentence = "Ana works on renewals and onboarding. ";
    const frame = "## Who you are\n\n".length;
    const bigProfile = `## Who you are\n${sentence.repeat(Math.floor((MEMORY_LIMITS.profileBytes - frame) / sentence.length))}\n`;
    expect(Buffer.byteLength(bigProfile, "utf8")).toBeGreaterThanOrEqual(5_900);
    expect(Buffer.byteLength(bigProfile, "utf8")).toBeLessThanOrEqual(MEMORY_LIMITS.profileBytes);
    const [file] = await q(
      "select id, version from app.memory_files where scope_id = $1 and path = 'PROFILE.md' and deleted_at is null",
      [novaScope],
    );
    await ok(
      s.sam.request("PUT", `/api/v1/memory/files/${file!.id}`, {
        content: bigProfile,
        expectedVersion: file!.version,
      }) as Promise<Res>,
    );
    const big = await contextAs(s.orgA, s.samId, novaId);
    expect(big).not.toBeNull();
    expect(TurnPersonContext.safeParse(big).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(big), "utf8")).toBeLessThanOrEqual(TURN_PERSON_CONTEXT_BYTES);
    expect(big!.currentProfile).toBe(bigProfile);
    // `connectorsAvailable` goes first; projects only once it is empty, units only once projects are.
    expect(big!.connectorsAvailable.length).toBeLessThan(30);
    if (big!.connectorsAvailable.length > 0) expect(big!.workZoneProjects).toHaveLength(20);
    if (big!.workZoneProjects.length > 0) expect(big!.units).toHaveLength(2);
    // Phase 33 (D-03): with a full profile, 12 KiB still holds both units, all 20 projects and some connectors to offer.
    expect(big!.units).toHaveLength(2);
    expect(big!.workZoneProjects).toHaveLength(20);
    expect(big!.connectorsAvailable.length).toBeGreaterThan(0);
    expect(big!.units.every((u) => u.name.length === 120)).toBe(true);
    expect(JSON.stringify(big).match(UUID)).toEqual([novaId]);
  });

  it("IN-02: a profile whose JSON escapes alone pass 12 KiB is cut to fit, never a thrown turn", async () => {
    // Quotes and backslashes take two bytes each once escaped: a 6 KiB profile of them is about 12 KiB of JSON.
    const escaped = `## Who you are\n${'"\\'.repeat(Math.floor((MEMORY_LIMITS.profileBytes - 20) / 2))}\n`;
    expect(Buffer.byteLength(escaped, "utf8")).toBeLessThanOrEqual(MEMORY_LIMITS.profileBytes);
    const [file] = await q(
      "select id, version from app.memory_files where scope_id = $1 and path = 'PROFILE.md' and deleted_at is null",
      [novaScope],
    );
    await s.su.query("update app.memory_files set content = $2 where id = $1", [file!.id, escaped]);
    const ctx = await contextAs(s.orgA, s.samId, novaId);
    expect(ctx).not.toBeNull();
    expect(TurnPersonContext.safeParse(ctx).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(ctx), "utf8")).toBeLessThanOrEqual(TURN_PERSON_CONTEXT_BYTES);
    // Cut from the end, never rewritten: what is left is the profile's own start.
    expect(ctx!.currentProfile).not.toBeNull();
    expect(escaped.startsWith(ctx!.currentProfile as string)).toBe(true);
    expect((ctx!.currentProfile as string).length).toBeGreaterThan(1_000);
  });

  it("built for anyone but Ana it is null: Mia, the admin, and Leo in organization B", async () => {
    expect(await contextAs(s.orgA, s.alexId, novaId)).toBeNull();
    expect(await contextAs(s.orgA, s.victorId, novaId)).toBeNull();
    expect(await contextAs(s.orgB, s.eveId, novaId)).toBeNull();
  });
});
