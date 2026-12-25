import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { catalogSkills } from "./catalog";
import { skillListingForTurn } from "./turn";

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
