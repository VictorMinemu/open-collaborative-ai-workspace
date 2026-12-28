import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODULE_CATALOG } from "@ocw/contracts";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { bootstrapRoles, MIGRATIONS_DIR } from "./migrate";
import { startEmptyTestDatabase } from "./testing";

/**
 * Phase 34 (34-02, D-01): `messaging.personal` joined the Bots module (13 → 14 catalog patterns). A unit, the
 * organization or a person that turned Bots off earlier holds only the 13 previous deny rows, so the new grain would be
 * allowed for them once the organization turns personal WhatsApp on. The backfill adds the missing deny row to every
 * complete previous set, with the same system audit record as the 07.38 delegation backfill (so turning Bots back on
 * removes it like a switch row), and leaves partial (custom) sets, allow rows and other organizations exactly as they
 * are. Upgrade from the real predecessor: every migration before the backfill, then the backfill (twice: idempotent).
 */
const BACKFILL = "20270102091000_personal_whatsapp_bots_off_backfill";
const PREVIOUS_BOTS = MODULE_CATALOG.bots.patterns.filter((p) => p !== "messaging.personal");

it("denies messaging.personal for every complete earlier Bots-off set and leaves custom sets untouched", async () => {
  expect(PREVIOUS_BOTS).toHaveLength(13);
  const migrations = readdirSync(MIGRATIONS_DIR)
    .filter((n) => /^\d{14}_/.test(n))
    .sort();
  expect(migrations).toContain(BACKFILL);
  const sql = readFileSync(join(MIGRATIONS_DIR, BACKFILL, "migration.sql"), "utf8");

  const container = await startEmptyTestDatabase();
  const passwords = {
    migrator: "local-migration-fixture",
    app: "local-app-fixture",
    auth: "local-auth-fixture",
  };
  const db = new pg.Pool({ connectionString: container.url("ocw_migrator", passwords.migrator), max: 1 });
  const folder = mkdtempSync(join(tmpdir(), "ocw-personal-bots-backfill-"));
  const links: string[] = [];
  try {
    await bootstrapRoles(container.superuserUrl, passwords);
    for (const n of migrations.filter((m) => m < BACKFILL)) {
      const to = join(folder, n);
      symlinkSync(join(MIGRATIONS_DIR, n), to, "junction");
      links.push(to);
    }
    await migrate(drizzle({ client: db }), { migrationsFolder: folder });

    const org = randomUUID(),
      other = randomUUID(),
      unit = randomUUID(),
      ana = randomUUID(),
      ben = randomUUID();
    for (const o of [org, other])
      await db.query("insert into auth.organization (id, name, slug) values ($1, 'Org', $2)", [o, `o-${o}`]);
    await db.query(
      "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Sales', ARRAY[$1]::uuid[])",
      [unit, org],
    );
    const deny = (
      organization: string,
      scope: string | null,
      kind: "everyone" | "user",
      subject: string | null,
      permissions: readonly string[],
    ) =>
      db.query(
        `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
         select $1, $2, $3, $4, p, 'deny' from unnest($5::text[]) as p`,
        [organization, scope, kind, subject, [...permissions]],
      );
    // Complete earlier sets: the organization, a unit, a person at a unit, and another organization.
    await deny(org, null, "everyone", null, PREVIOUS_BOTS);
    await deny(org, unit, "everyone", null, PREVIOUS_BOTS);
    await deny(org, unit, "user", ana, PREVIOUS_BOTS);
    await deny(other, null, "everyone", null, PREVIOUS_BOTS);
    // A partial (custom) set: one grain missing. A tool-scoped deny never counts towards a set.
    const partial = PREVIOUS_BOTS.filter((p) => p !== "agent.message");
    await deny(org, null, "user", ben, partial);
    await db.query(
      `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, tool, effect)
       values ($1, null, 'user', $2, 'agent.message', 'some_tool', 'deny')`,
      [org, ben],
    );
    // A set the switch already completed (re-toggled after the deploy): nothing is added twice.
    const carl = randomUUID();
    await deny(org, null, "user", carl, [...PREVIOUS_BOTS, "messaging.personal"]);

    const existing = (
      await db.query("select id from app.permission_rules where permission = 'messaging.personal'")
    ).rows.map((r) => r.id as string);
    const rulesBefore = (await db.query("select count(*)::int as n from app.permission_rules")).rows[0]
      .n as number;
    for (const statement of sql.split("--> statement-breakpoint")) await db.query(statement);
    for (const statement of sql.split("--> statement-breakpoint")) await db.query(statement);

    const deniedAt = async (
      organization: string,
      scope: string | null,
      kind: string,
      subject: string | null,
    ) =>
      (
        await db.query(
          `select permission from app.permission_rules
           where organization_id = $1 and scope_unit_id is not distinct from $2 and subject_kind = $3
             and subject_id is not distinct from $4 and effect = 'deny' and tool is null and path_prefix is null
           order by permission`,
          [organization, scope, kind, subject],
        )
      ).rows.map((r) => r.permission as string);
    const off = [...MODULE_CATALOG.bots.patterns].sort();
    // Each complete earlier set now holds every current Bots pattern: the module reads `off` and the resolver denies
    // messaging.personal there.
    expect(await deniedAt(org, null, "everyone", null)).toEqual(off);
    expect(await deniedAt(org, unit, "everyone", null)).toEqual(off);
    expect(await deniedAt(org, unit, "user", ana)).toEqual(off);
    expect(await deniedAt(other, null, "everyone", null)).toEqual(off);
    expect(await deniedAt(org, null, "user", carl)).toEqual(off);
    // The custom set is exactly as it was.
    expect(await deniedAt(org, null, "user", ben)).toEqual([...partial].sort());
    // Exactly four rows were added, once, and never an allow row.
    const rulesAfter = (await db.query("select count(*)::int as n from app.permission_rules")).rows[0]
      .n as number;
    expect(rulesAfter - rulesBefore).toBe(4);
    expect(
      (await db.query("select count(*)::int as n from app.permission_rules where effect = 'allow'")).rows[0]
        .n,
    ).toBe(0);

    // One system audit record per added row, the shape the module switch recognises as its own backfill.
    const added = (
      await db.query(
        `select id, organization_id, scope_unit_id, subject_kind, subject_id, permission, effect, tool, path_prefix,
                created_by, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
         from app.permission_rules where permission = 'messaging.personal' and not (id = any($1::uuid[]))`,
        [existing],
      )
    ).rows;
    expect(added).toHaveLength(4);
    const audit = (
      await db.query(
        `select organization_id, actor_kind, actor_id, user_id, resource_type, resource_id, action, result, metadata
         from app.audit_events where metadata->>'via' = 'module_access_backfill'
           and metadata->'rule'->>'permission' = 'messaging.personal'`,
      )
    ).rows;
    expect(audit).toHaveLength(4);
    for (const row of added) {
      const record = audit.find((a) => a.resource_id === row.id);
      expect(record).toMatchObject({
        organization_id: row.organization_id,
        actor_kind: "system",
        actor_id: null,
        user_id: null,
        resource_type: "permission_rule",
        action: "permission_rule.created",
        result: "success",
        metadata: {
          module: "bots",
          via: "module_access_backfill",
          rule: {
            id: row.id,
            scopeUnitId: row.scope_unit_id,
            subjectKind: row.subject_kind,
            subjectId: row.subject_id,
            permission: "messaging.personal",
            effect: "deny",
            tool: null,
            pathPrefix: null,
            createdBy: null,
            createdAt: row.created_at,
          },
        },
      });
    }
  } finally {
    for (const link of links) unlinkSync(link);
    rmdirSync(folder);
    await db.end();
    await container.stop();
  }
});
