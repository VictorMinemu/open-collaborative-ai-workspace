import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  catalogVariant,
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedSkill,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { createPermissionService } from "../organization";
import { type Catalog, catalogSkills } from "./catalog";
import { handleCatalogSync } from "./catalog-sync";
import { resolveSkillForTurn, skillListingForTurn } from "./turn";

/**
 * Phase 07.45-01 (tracer; D-01, D-05, D-06, D-10, D-13, D-37): the catalog shipped in the build is materialized into
 * one organization by the `skills.catalog_sync` job as company-scope rows owned by nobody, each with one `catalog`
 * version authored by nobody as its stable; a second run with the same build is a no-op without audit; a member installs
 * a catalog skill through the existing install route and her personal agent's turn listing lists it; another
 * organization never reads the first one's rows and gets its own.
 *
 * Counts come from `catalogSkills()` (later plans add skills); only the six Everyday work names are fixed here.
 */

const EVERYDAY_WORK = [
  "meeting-notes",
  "email-writing",
  "document-summary",
  "presentation-outline",
  "clear-writing",
  "weekly-planning",
] as const;

interface CatalogRow {
  id: string;
  name: string;
  scope: string;
  scope_unit_id: string | null;
  owner_user_id: string | null;
  catalog_key: string | null;
  catalog_sha256: string | null;
  state: string;
  description: string;
  stable_version_id: string | null;
  updated_at: Date;
}

interface VersionRow {
  id: string;
  skill_id: string;
  seq: number;
  origin: string;
  author_user_id: string | null;
  author_agent_id: string | null;
  outside_content: boolean;
  manifest_sha256: string;
}

let s: SkillsStack;

beforeAll(async () => {
  s = await startSkillsStack();
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

async function catalogRows(org: string): Promise<CatalogRow[]> {
  const res = await s.su.query(
    `select id, name, scope, scope_unit_id, owner_user_id, catalog_key, catalog_sha256, state, description,
            stable_version_id, updated_at
       from app.skills where organization_id = $1 and catalog_key is not null order by name`,
    [org],
  );
  return res.rows as CatalogRow[];
}

async function catalogVersions(org: string): Promise<VersionRow[]> {
  const res = await s.su.query(
    `select v.id, v.skill_id, v.seq, v.origin, v.author_user_id, v.author_agent_id, v.outside_content,
            v.manifest_sha256
       from app.skill_versions v join app.skills k on k.id = v.skill_id
      where k.organization_id = $1 and k.catalog_key is not null order by v.id`,
    [org],
  );
  return res.rows as VersionRow[];
}

async function syncAudits(
  org: string,
): Promise<{ actor_kind: string; resource_id: string; metadata: Json }[]> {
  const res = await s.su.query(
    `select actor_kind, resource_type, resource_id, metadata from app.audit_events
      where organization_id = $1 and action = 'skill.catalog_synced' order by occurred_at`,
    [org],
  );
  return res.rows as { actor_kind: string; resource_id: string; metadata: Json }[];
}

describe("built-in catalog sync (07.45-01 tracer)", () => {
  let firstRows: CatalogRow[] = [];
  let firstVersions: VersionRow[] = [];

  it("the first sync creates one owner-less company row per catalog skill with one catalog version as stable", async () => {
    const catalog = await catalogSkills();
    for (const name of EVERYDAY_WORK) expect(catalog.skills.has(name), name).toBe(true);
    expect(await catalogRows(s.orgA)).toEqual([]);

    await syncCatalogFor(s, s.orgA);

    const rows = await catalogRows(s.orgA);
    expect(rows).toHaveLength(catalog.skills.size);
    const versions = await catalogVersions(s.orgA);
    expect(versions).toHaveLength(catalog.skills.size);
    for (const row of rows) {
      const shipped = catalog.skills.get(row.name);
      expect(shipped, row.name).toBeDefined();
      expect(row).toMatchObject({
        scope: "org",
        scope_unit_id: null,
        owner_user_id: null,
        catalog_key: row.name,
        state: "active",
        catalog_sha256: shipped?.manifestSha256,
        description: shipped?.description,
      });
      const own = versions.filter((v) => v.skill_id === row.id);
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({
        id: row.stable_version_id,
        seq: 1,
        origin: "catalog",
        author_user_id: null,
        author_agent_id: null,
        outside_content: false,
        manifest_sha256: shipped?.manifestSha256,
      });
    }
    expect(rows.map((r) => r.name)).toEqual(expect.arrayContaining([...EVERYDAY_WORK]));

    const audits = await syncAudits(s.orgA);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_kind: "system",
      resource_type: "organization",
      resource_id: s.orgA,
    });
    expect(audits[0]?.metadata).toMatchObject({ buildHash: catalog.buildHash, created: catalog.skills.size });
    const metadata = JSON.stringify(audits[0]?.metadata);
    for (const name of catalog.skills.keys()) expect(metadata).not.toContain(name);

    firstRows = rows;
    firstVersions = versions;
  });

  it("a second sync with the same build changes no row, inserts no version and writes no audit", async () => {
    await syncCatalogFor(s, s.orgA);

    expect(await catalogRows(s.orgA)).toEqual(firstRows);
    expect(await catalogVersions(s.orgA)).toEqual(firstVersions);
    expect(await syncAudits(s.orgA)).toHaveLength(1);
  });

  it("Ana installs meeting-notes and only it reaches her personal agent's turn listing, as written", async () => {
    const catalog = await catalogSkills();
    const meeting = firstRows.find((r) => r.name === "meeting-notes");
    expect(meeting).toBeDefined();
    await ok(s.ana.request("POST", `/api/v1/skills/${meeting?.id}/install`, {}) as Promise<Res>);

    const res = await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
      skillListingForTurn(tx, {
        agentId: "00000000-0000-0000-0000-000000000000",
        personalOwnerId: s.anaId,
        askerUserId: s.anaId,
        audience: { userIds: [s.anaId], unbounded: false },
      }),
    );
    const listed = Object.fromEntries(res.skills.map((k) => [k.name, k.description]));
    expect(listed["meeting-notes"]).toBe(catalog.skills.get("meeting-notes")?.description);
    for (const name of EVERYDAY_WORK.filter((n) => n !== "meeting-notes")) {
      expect(listed[name], name).toBeUndefined();
    }
  });

  it("organization B reads none of A's catalog rows and its own sync creates its own rows (orgB)", async () => {
    const meeting = firstRows.find((r) => r.name === "meeting-notes");
    expect(meeting).toBeDefined();

    const explore = await ok(s.leo.request("GET", "/api/v1/skills?tab=explore&q=meeting") as Promise<Res>);
    const rowsSeen = (explore.groups as Json[]).flatMap((g) => g.rows as Json[]);
    expect(rowsSeen.filter((r) => firstRows.some((a) => a.id === r.id))).toEqual([]);
    expect(rowsSeen.filter((r) => r.name === "meeting-notes")).toEqual([]);
    await fails(
      s.leo.request("GET", `/api/v1/skills/${meeting?.id}`) as Promise<Res>,
      404,
      "skill_not_found",
    );

    await syncCatalogFor(s, s.orgB);
    const catalog = await catalogSkills();
    const bRows = await catalogRows(s.orgB);
    expect(bRows).toHaveLength(catalog.skills.size);
    const aIds = new Set(firstRows.map((r) => r.id));
    expect(bRows.filter((r) => aIds.has(r.id))).toEqual([]);
    expect(await catalogRows(s.orgA)).toEqual(firstRows);
    expect(await syncAudits(s.orgB)).toHaveLength(1);
  });
});

/**
 * Phase 07.45-03 (D-11, D-12, D-13, D-31, D-37; RESEARCH Open Questions 1 and 6): a build whose content changed adds one
 * version and moves stable (pins stay), a revert moves stable back to the existing version, an unchanged build never
 * moves stable (a maintainer's rollback survives), a removed skill is archived by sync and restored by sync when it
 * returns, an admin-archived row is never touched, an own skill of the same name never blocks the catalog row, and two
 * concurrent runs make one row per skill and one audit. Pointers and pins a later plan's routes move are set by SQL.
 */
describe("built-in catalog sync: updates, reverts, archive, restore (07.45-03)", () => {
  const ZERO_AGENT = "00000000-0000-0000-0000-000000000000";

  interface Version {
    id: string;
    seq: number;
    origin: string;
    author_user_id: string | null;
    changelog: string | null;
    semver: string;
    manifest_sha256: string;
  }

  async function rowOf(org: string, name: string) {
    const res = await s.su.query(
      `select id, state, archived_at, archived_by, catalog_sha256, stable_version_id, updated_at
         from app.skills where organization_id = $1 and catalog_key = $2`,
      [org, name],
    );
    return res.rows[0] as {
      id: string;
      state: string;
      archived_at: Date | null;
      archived_by: string | null;
      catalog_sha256: string;
      stable_version_id: string;
      updated_at: Date;
    };
  }

  async function versionsOf(skillId: string): Promise<Version[]> {
    const res = await s.su.query(
      `select id, seq, origin, author_user_id, changelog, semver, manifest_sha256
         from app.skill_versions where skill_id = $1 order by seq`,
      [skillId],
    );
    return res.rows as Version[];
  }

  /** The version a person's personal agent runs for `name` (her effective set), or null. */
  async function runsFor(userId: string, name: string): Promise<string | null> {
    const hit = await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      resolveSkillForTurn(tx, {
        agentId: ZERO_AGENT,
        personalOwnerId: userId,
        askerUserId: userId,
        audience: { userIds: [userId], unbounded: false },
        name,
      }),
    );
    return hit?.kind === "store" ? hit.versionId : null;
  }

  async function listedFor(userId: string): Promise<string[]> {
    const res = await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      skillListingForTurn(tx, {
        agentId: ZERO_AGENT,
        personalOwnerId: userId,
        askerUserId: userId,
        audience: { userIds: [userId], unbounded: false },
      }),
    );
    return res.skills.map((k) => k.name);
  }

  /** The shipped `SKILL.md` of `name` with another frontmatter version and one more closing line. */
  function changedText(catalog: Catalog, name: string, semver: string): string {
    const text = catalog.skills.get(name)?.files.find((f) => f.path === "SKILL.md")?.text;
    if (!text) throw new Error(`no SKILL.md for ${name}`);
    return `${text.replace(/^version: .+$/mu, `version: ${semver}`).trimEnd()}\n\nKeep the summary short.\n`;
  }

  async function freshOrg(): Promise<string> {
    const id = randomUUID();
    await s.su.query("insert into auth.organization (id, name, slug) values ($1, 'Fresh Co', $2)", [
      id,
      `fresh-${id}`,
    ]);
    return id;
  }

  let real: Catalog;
  let seq1: Version;
  let seq2: Version;

  beforeAll(async () => {
    real = await catalogSkills();
  });

  it("a build with changed content adds one catalog version and moves stable; stable followers follow, a pin stays", async () => {
    const meeting = await rowOf(s.orgA, "meeting-notes");
    [seq1] = (await versionsOf(meeting.id)) as [Version];
    await ok(s.mia.request("POST", `/api/v1/skills/${meeting.id}/install`, {}) as Promise<Res>);
    await s.su.query(
      `update app.skill_installs set pinned_version_id = $1
        where skill_id = $2 and subject = 'user' and subject_id = $3`,
      [seq1.id, meeting.id, s.anaId],
    );
    const auditsBefore = (await syncAudits(s.orgA)).length;

    const changed = await catalogVariant(real, {
      change: { "meeting-notes": changedText(real, "meeting-notes", "1.1.0") },
    });
    const counts = await syncCatalogFor(s, s.orgA, changed);
    expect(counts).toEqual({ created: 0, updated: 1, reverted: 0, archived: 0, restored: 0 });

    const versions = await versionsOf(meeting.id);
    expect(versions).toHaveLength(2);
    seq2 = versions[1] as Version;
    const shipped = changed.skills.get("meeting-notes");
    expect(seq2).toMatchObject({
      seq: 2,
      origin: "catalog",
      author_user_id: null,
      changelog: "Updated with Tandem 1.1.0",
      semver: "1.1.0",
      manifest_sha256: shipped?.manifestSha256,
    });
    const after = await rowOf(s.orgA, "meeting-notes");
    expect(after.stable_version_id).toBe(seq2.id);
    expect(after.catalog_sha256).toBe(shipped?.manifestSha256);
    expect(after.updated_at.getTime()).toBeGreaterThan(meeting.updated_at.getTime());

    expect(await runsFor(s.miaId, "meeting-notes")).toBe(seq2.id);
    expect(await runsFor(s.anaId, "meeting-notes")).toBe(seq1.id);

    const audits = await syncAudits(s.orgA);
    expect(audits).toHaveLength(auditsBefore + 1);
    expect(audits.at(-1)?.metadata).toEqual({
      buildHash: changed.buildHash,
      created: 0,
      updated: 1,
      reverted: 0,
      archived: 0,
      restored: 0,
    });
  });

  it("a build that goes back to the earlier content moves stable to the existing version and inserts none", async () => {
    const auditsBefore = (await syncAudits(s.orgA)).length;
    const counts = await syncCatalogFor(s, s.orgA, real);
    expect(counts).toEqual({ created: 0, updated: 0, reverted: 1, archived: 0, restored: 0 });

    const meeting = await rowOf(s.orgA, "meeting-notes");
    expect(await versionsOf(meeting.id)).toEqual([seq1, seq2]);
    expect(meeting.stable_version_id).toBe(seq1.id);
    expect(meeting.catalog_sha256).toBe(seq1.manifest_sha256);
    expect(await runsFor(s.miaId, "meeting-notes")).toBe(seq1.id);
    expect(await syncAudits(s.orgA)).toHaveLength(auditsBefore + 1);
    expect((await syncAudits(s.orgA)).at(-1)?.metadata).toMatchObject({
      buildHash: real.buildHash,
      reverted: 1,
    });
  });

  it("an unchanged build never moves stable, so a maintainer's rollback survives (D-31), and audits nothing", async () => {
    const meeting = await rowOf(s.orgA, "meeting-notes");
    await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [seq2.id, meeting.id]);
    const auditsBefore = (await syncAudits(s.orgA)).length;

    const counts = await syncCatalogFor(s, s.orgA, real);
    expect(counts).toEqual({ created: 0, updated: 0, reverted: 0, archived: 0, restored: 0 });
    expect((await rowOf(s.orgA, "meeting-notes")).stable_version_id).toBe(seq2.id);
    expect(await versionsOf(meeting.id)).toEqual([seq1, seq2]);
    expect(await syncAudits(s.orgA)).toHaveLength(auditsBefore);

    await s.su.query("update app.skills set stable_version_id = $1 where id = $2", [seq1.id, meeting.id]);
  });

  it("a skill removed from the catalog is archived by sync and stops loading; when it returns sync restores it", async () => {
    const weekly = await rowOf(s.orgA, "weekly-planning");
    await ok(s.ana.request("POST", `/api/v1/skills/${weekly.id}/install`, {}) as Promise<Res>);
    expect(await listedFor(s.anaId)).toContain("weekly-planning");
    const versionsBefore = await versionsOf(weekly.id);

    const dropped = await catalogVariant(real, { drop: ["weekly-planning"] });
    const counts = await syncCatalogFor(s, s.orgA, dropped);
    expect(counts).toEqual({ created: 0, updated: 0, reverted: 0, archived: 1, restored: 0 });
    const archived = await rowOf(s.orgA, "weekly-planning");
    expect(archived.state).toBe("archived");
    expect(archived.archived_at).not.toBeNull();
    expect(archived.archived_by).toBeNull();
    expect(await listedFor(s.anaId)).not.toContain("weekly-planning");
    expect((await syncAudits(s.orgA)).at(-1)?.metadata).toMatchObject({
      buildHash: dropped.buildHash,
      archived: 1,
    });

    // The same build again: still archived, nothing to do.
    expect(await syncCatalogFor(s, s.orgA, dropped)).toEqual({
      created: 0,
      updated: 0,
      reverted: 0,
      archived: 0,
      restored: 0,
    });

    const back = await syncCatalogFor(s, s.orgA, real);
    expect(back).toEqual({ created: 0, updated: 0, reverted: 0, archived: 0, restored: 1 });
    const restored = await rowOf(s.orgA, "weekly-planning");
    expect(restored).toMatchObject({ state: "active", archived_at: null, archived_by: null });
    expect(restored.stable_version_id).toBe(weekly.stable_version_id);
    expect(await versionsOf(weekly.id)).toEqual(versionsBefore);
    expect(await listedFor(s.anaId)).toContain("weekly-planning");
  });

  it("a skill that returns with changed content is restored and updated in the same run", async () => {
    const weekly = await rowOf(s.orgA, "weekly-planning");
    await syncCatalogFor(s, s.orgA, await catalogVariant(real, { drop: ["weekly-planning"] }));
    const changed = await catalogVariant(real, {
      change: { "weekly-planning": changedText(real, "weekly-planning", "1.0.1") },
    });
    expect(await syncCatalogFor(s, s.orgA, changed)).toEqual({
      created: 0,
      updated: 1,
      reverted: 0,
      archived: 0,
      restored: 1,
    });
    const row = await rowOf(s.orgA, "weekly-planning");
    expect(row.state).toBe("active");
    expect(row.catalog_sha256).toBe(changed.skills.get("weekly-planning")?.manifestSha256);
    expect(await versionsOf(weekly.id)).toHaveLength(2);
    // Back to the shipped build: stable returns to seq 1.
    expect(await syncCatalogFor(s, s.orgA, real)).toMatchObject({ reverted: 1 });
    expect((await rowOf(s.orgA, "weekly-planning")).stable_version_id).toBe(weekly.stable_version_id);
  });

  it("an admin-archived catalog skill is never touched by sync, whatever the build says (D-12)", async () => {
    const doc = await rowOf(s.orgA, "document-summary");
    await ok(s.sam.request("POST", `/api/v1/skills/${doc.id}/archive`, {}) as Promise<Res>);
    const archived = await rowOf(s.orgA, "document-summary");
    expect(archived).toMatchObject({ state: "archived", archived_by: s.samId });
    const versionsBefore = await versionsOf(doc.id);
    const auditsBefore = (await syncAudits(s.orgA)).length;

    const changed = await catalogVariant(real, {
      change: { "document-summary": changedText(real, "document-summary", "2.0.0") },
    });
    expect(await syncCatalogFor(s, s.orgA, changed)).toEqual({
      created: 0,
      updated: 0,
      reverted: 0,
      archived: 0,
      restored: 0,
    });
    expect(
      await syncCatalogFor(s, s.orgA, await catalogVariant(real, { drop: ["document-summary"] })),
    ).toEqual({ created: 0, updated: 0, reverted: 0, archived: 0, restored: 0 });
    expect(await syncCatalogFor(s, s.orgA, real)).toEqual({
      created: 0,
      updated: 0,
      reverted: 0,
      archived: 0,
      restored: 0,
    });
    expect(await rowOf(s.orgA, "document-summary")).toEqual(archived);
    expect(await versionsOf(doc.id)).toEqual(versionsBefore);
    expect(await syncAudits(s.orgA)).toHaveLength(auditsBefore);
  });

  it("a company's own skill with a catalog name never blocks the catalog row (D-13)", async () => {
    const org = await freshOrg();
    const own = await seedSkill(s.su, { org, ownerUserId: s.samId, scope: "org", name: "meeting-notes" });
    const counts = await syncCatalogFor(s, org, real);
    expect(counts).toMatchObject({ created: real.skills.size });
    const named = await s.su.query(
      "select id, catalog_key from app.skills where organization_id = $1 and name = 'meeting-notes' order by id",
      [org],
    );
    expect(named.rows).toHaveLength(2);
    expect(named.rows.find((r) => r.id === own.skillId)?.catalog_key).toBeNull();
    expect(named.rows.find((r) => r.id !== own.skillId)?.catalog_key).toBe("meeting-notes");
  });

  it("two concurrent syncs of one organization produce one row per skill and one audit (D-37)", async () => {
    const org = await freshOrg();
    const { built } = s.stack;
    const ctx = {
      core: built.core,
      perms: createPermissionService(built.core),
      approvals: built.approvals,
      storage: built.storage,
    };
    const results = await Promise.all([
      handleCatalogSync(ctx, { organizationId: org }, real),
      handleCatalogSync(ctx, { organizationId: org }, real),
    ]);
    expect(results.map((r) => r.created).sort()).toEqual([0, real.skills.size]);
    const rows = await s.su.query(
      "select catalog_key, count(*)::int as n from app.skills where organization_id = $1 and catalog_key is not null group by catalog_key",
      [org],
    );
    expect(rows.rows).toHaveLength(real.skills.size);
    for (const r of rows.rows) expect(r.n).toBe(1);
    expect(await syncAudits(org)).toHaveLength(1);
  });
});
