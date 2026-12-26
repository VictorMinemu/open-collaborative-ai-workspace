import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  catalogVariant,
  type Json,
  ok,
  type Res,
  type SeededSkill,
  type SkillsStack,
  seedSkill,
  skillMd,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { type EffectiveSkill, effectiveSkillsForUser } from "./access";
import { catalogSkills } from "./catalog";
import { skillListingForTurn } from "./turn";

/**
 * Phase 07.45-07 Task 2 (D-16, D-17, D-34; SKP-07; T-07.45-07-02, -03): a catalog skill never overrides what an
 * organization wrote. In the effective set it loses to a same-name company, unit or project skill, Required or not,
 * and to a same-name personal skill only when it is not Required for the person (07.45 WR-03, the owner's decision: a
 * Required rule beats a person's own skill, AGENTS.md principle 6). A loser shows "Hidden by" with the reason
 * `replaced_by_own`, and a Required catalog loser takes none of the 15 Required places. Two non-catalog skills of one
 * name rank as before.
 * Inside each turn listing tier (required, recently used, rest) catalog skills come after the person's and the company's
 * own. The Company tab and Explore's existing groups list no catalog row; My skills lists an installed one. The
 * database refuses a non-catalog version on a catalog row and a catalog version on any other row (defence in depth).
 *
 * Personas (`startSkillsStack`): Sam (admin), Ana and Mia (standard).
 */

let s: SkillsStack;
/** organization A's catalog rows by catalog key. */
const cat = new Map<string, { id: string; versionId: string }>();
let anaMeeting: SeededSkill;
let companySummary: SeededSkill;

const core = () => s.stack.built.core;
const as = <T>(userId: string | null, fn: (tx: Tx) => Promise<T>) =>
  core().db.withTenant({ organizationId: s.orgA, userId }, fn);
const effectiveOf = (userId: string) => as(userId, (tx) => effectiveSkillsForUser(tx, { userId }));
const byName = (rows: EffectiveSkill[], name: string) => rows.filter((e) => e.name === name);
const catId = (key: string) => {
  const row = cat.get(key);
  if (!row) throw new Error(`no catalog row ${key}`);
  return row.id;
};
const detailViewer = async (skillId: string) =>
  (await ok(s.ana.request("GET", `/api/v1/skills/${skillId}`) as Promise<Res>)).viewer as Json;
const listingNames = async (): Promise<string[]> =>
  (
    await as(s.anaId, (tx) =>
      skillListingForTurn(tx, {
        agentId: "00000000-0000-0000-0000-000000000000",
        personalOwnerId: s.anaId,
        askerUserId: s.anaId,
        audience: { userIds: [s.anaId], unbounded: false },
      }),
    )
  ).skills.map((k) => k.name);
const orgRule = (skillId: string, at: string) =>
  s.su.query(
    `insert into app.skill_installs
       (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by, created_at)
     values ($1, $2, 'org', null, 'stable', null, true, $3, $4)`,
    [s.orgA, skillId, s.samId, at],
  );
const userInstall = (skillId: string, userId: string) =>
  s.su.query(
    `insert into app.skill_installs
       (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
     values ($1, $2, 'user', $3, 'stable', null, false, $3)`,
    [s.orgA, skillId, userId],
  );
const named = (name: string) => ({
  files: [{ path: "SKILL.md", text: skillMd({ name, description: `${name} (own).`, body: `# ${name}\n` }) }],
});
const groupRows = async (tab: string): Promise<Json[]> => {
  const res = await ok(s.ana.request("GET", `/api/v1/skills?tab=${tab}`) as Promise<Res>);
  return (res.groups as Json[]).flatMap((g) => (g.rows as Json[]).map((r) => ({ ...r, group: g.key })));
};

beforeAll(async () => {
  s = await startSkillsStack();
  await syncCatalogFor(s, s.orgA);
  const rows = (
    await s.su.query(
      "select id, catalog_key, stable_version_id from app.skills where organization_id = $1 and catalog_key is not null",
      [s.orgA],
    )
  ).rows as Json[];
  for (const r of rows) cat.set(r.catalog_key as string, { id: r.id, versionId: r.stable_version_id });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("a catalog skill loses to any same-name non-catalog skill (D-17, D-34)", () => {
  it("Ana's own meeting-notes beats the catalog one she installed later; its page says replaced_by_own", async () => {
    anaMeeting = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "meeting-notes",
      ...named("meeting-notes"),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    await ok(s.ana.request("POST", `/api/v1/skills/${catId("meeting-notes")}/install`, {}) as Promise<Res>);

    const rows = byName(await effectiveOf(s.anaId), "meeting-notes");
    expect(rows).toHaveLength(2);
    expect(rows.find((e) => e.skillId === anaMeeting.skillId)?.hiddenBy).toBeNull();
    expect(rows.find((e) => e.skillId === catId("meeting-notes"))?.hiddenBy).toBe(anaMeeting.skillId);

    const viewer = await detailViewer(catId("meeting-notes"));
    expect(viewer.state).toBe("hidden");
    expect(viewer.hiddenBy).toMatchObject({ skillId: anaMeeting.skillId, reason: "replaced_by_own" });
    expect((await listingNames()).filter((n) => n === "meeting-notes")).toHaveLength(1);
  });

  it("a Required catalog skill still loses to the company's own installed skill of the same name (D-34)", async () => {
    companySummary = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "document-summary",
      ...named("document-summary"),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    await ok(
      s.sam.request("POST", `/api/v1/skills/${catId("document-summary")}/rules`, {
        target: { kind: "org" },
        version: "stable",
      }) as Promise<Res>,
    );
    const rows = byName(await effectiveOf(s.anaId), "document-summary");
    const catalog = rows.find((e) => e.skillId === catId("document-summary"));
    expect(catalog).toMatchObject({ mandatory: true, hiddenBy: companySummary.skillId });
    expect(rows.find((e) => e.skillId === companySummary.skillId)?.hiddenBy).toBeNull();
    const viewer = await detailViewer(catId("document-summary"));
    expect(viewer.hiddenBy).toMatchObject({ skillId: companySummary.skillId, reason: "replaced_by_own" });
  });

  it("a Required catalog skill beats Ana's personal skill of the same name; it is not Required, it loses (WR-03)", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    await orgRule(catId("meeting-notes"), new Date().toISOString());
    try {
      const rows = byName(await effectiveOf(s.anaId), "meeting-notes");
      expect(rows.find((e) => e.skillId === catId("meeting-notes"))).toMatchObject({
        mandatory: true,
        hiddenBy: null,
      });
      expect(rows.find((e) => e.skillId === anaMeeting.skillId)?.hiddenBy).toBe(catId("meeting-notes"));
      expect(await detailViewer(catId("meeting-notes"))).toMatchObject({ state: "required" });
      expect((await detailViewer(anaMeeting.skillId)).hiddenBy).toMatchObject({
        skillId: catId("meeting-notes"),
        reason: "required_company",
      });
      const listing = await listingNames();
      expect(listing.filter((n) => n === "meeting-notes")).toHaveLength(1);
    } finally {
      await s.su.query("delete from app.skill_installs where mandatory");
    }
    // The rule gone, her own skill wins over the catalog one she installed again.
    const rows = byName(await effectiveOf(s.anaId), "meeting-notes");
    expect(rows.find((e) => e.skillId === catId("meeting-notes"))?.hiddenBy).toBe(anaMeeting.skillId);
  });

  it("a Required catalog loser takes none of the 15 Required places (T-07.45-07-03)", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    // The catalog rule is the oldest, so the oldest-first cap would have given it a place.
    await orgRule(catId("document-summary"), "2026-01-01T00:00:00Z");
    for (let i = 0; i < 15; i++) {
      const name = `cap-${String(i).padStart(2, "0")}`;
      const seeded = await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.samId,
        scope: "org",
        name,
        ...named(name),
      });
      await orgRule(seeded.skillId, `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
    }
    const effective = await effectiveOf(s.anaId);
    const required = effective.filter((e) => e.mandatory && e.name.startsWith("cap-"));
    expect(required).toHaveLength(15);
    expect(required.every((e) => e.hiddenBy === null)).toBe(true);
    const loser = effective.find((e) => e.skillId === catId("document-summary"));
    expect(loser).toMatchObject({ mandatory: true, hiddenBy: companySummary.skillId });
    await s.su.query("delete from app.skill_installs where mandatory");
  });

  it("Required catalog + the company's skill + a newer personal skill: the company's wins, never the personal one (WR-03 follow-up)", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    const name = "three-way";
    // The catalog row stands in for a catalog skill named like the others (catalog names are the build's; this one
    // borrows weekly-planning's row under a test name and gives it back after).
    const catalogRow = catId("weekly-planning");
    await s.su.query("update app.skills set name = $2 where id = $1", [catalogRow, name]);
    const company = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name,
      ...named(name),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    const personal = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name,
      ...named(name),
    });
    // Ana's own install of her personal skill is the newest of the three.
    await s.su.query(
      `insert into app.skill_installs
         (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by, created_at)
       values ($1, $2, 'user', $3, 'stable', null, false, $3, now() + interval '1 hour')`,
      [s.orgA, personal.skillId, s.anaId],
    );
    await orgRule(catalogRow, new Date().toISOString());
    try {
      // By id: the catalog row's version still names it weekly-planning; the resolver ranks by the row's name.
      const three = new Set([catalogRow, company.skillId, personal.skillId]);
      const rows = (await effectiveOf(s.anaId)).filter((e) => three.has(e.skillId));
      expect(rows).toHaveLength(3);
      expect(rows.find((e) => e.skillId === company.skillId)?.hiddenBy).toBeNull();
      expect(rows.find((e) => e.skillId === catalogRow)).toMatchObject({
        mandatory: true,
        hiddenBy: company.skillId,
      });
      expect(rows.find((e) => e.skillId === personal.skillId)?.hiddenBy).toBe(company.skillId);
    } finally {
      await s.su.query("delete from app.skill_installs where mandatory");
      await s.su.query("delete from app.skill_installs where skill_id = any($1::uuid[])", [
        [company.skillId, personal.skillId],
      ]);
      await s.su.query("update app.skills set name = 'weekly-planning' where id = $1", [catalogRow]);
    }
  });

  it("the 15 Required cap check does not count a Required catalog skill an own skill replaced (WR-01)", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    // Everyone the company covers has the company's own document-summary, which replaces the Required catalog one.
    await s.su.query(
      `insert into app.skill_installs
         (organization_id, skill_id, subject, subject_id, channel, pinned_version_id, mandatory, installed_by)
       select $1, $2, 'user', om.user_id, 'stable', null, false, om.user_id
         from app.org_members om where om.organization_id = $1 and om.deactivated_at is null
       on conflict do nothing`,
      [s.orgA, companySummary.skillId],
    );
    await orgRule(catId("document-summary"), "2026-01-01T00:00:00Z");
    for (let i = 0; i < 14; i++) {
      const name = `wr01-cap-${String(i).padStart(2, "0")}`;
      const seeded = await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.samId,
        scope: "org",
        name,
        ...named(name),
      });
      await orgRule(seeded.skillId, `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
    }
    const fifteenth = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "wr01-fifteenth",
      ...named("wr01-fifteenth"),
    });
    try {
      await ok(
        s.sam.request("POST", `/api/v1/skills/${fifteenth.skillId}/rules`, {
          target: { kind: "org" },
          version: "stable",
        }) as Promise<Res>,
      );
      const required = (await effectiveOf(s.anaId)).filter((e) => e.mandatory && e.hiddenBy === null);
      expect(required).toHaveLength(15);
      expect(required.some((e) => e.skillId === fifteenth.skillId)).toBe(true);
    } finally {
      await s.su.query("delete from app.skill_installs where mandatory");
      await s.su.query("delete from app.skill_installs where skill_id = $1 and subject_id <> $2", [
        companySummary.skillId,
        s.anaId,
      ]);
    }
  });

  it("two non-catalog skills of one name keep today's ranking (the newer install wins, more_recent)", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    const company = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "rank-check",
      ...named("rank-check"),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    const mias = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.miaId,
      scope: "personal",
      name: "rank-check",
    });
    await s.su.query(
      "insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by) values ($1, $2, $3, 'use', $4)",
      [s.orgA, mias.skillId, s.anaId, s.miaId],
    );
    await userInstall(mias.skillId, s.anaId);
    const rows = byName(await effectiveOf(s.anaId), "rank-check");
    expect(rows.find((e) => e.skillId === mias.skillId)?.hiddenBy).toBeNull();
    expect(rows.find((e) => e.skillId === company.skillId)?.hiddenBy).toBe(mias.skillId);
    expect((await detailViewer(company.skillId)).hiddenBy).toMatchObject({ reason: "more_recent" });

    // Required beats installed, as before: the company's rule makes its skill win over Mia's newer install.
    await orgRule(company.skillId, new Date().toISOString());
    const after = byName(await effectiveOf(s.anaId), "rank-check");
    expect(after.find((e) => e.skillId === company.skillId)?.hiddenBy).toBeNull();
    expect(after.find((e) => e.skillId === mias.skillId)?.hiddenBy).toBe(company.skillId);
    await s.su.query("delete from app.skill_installs where mandatory");
  });
});

describe("turn listing: catalog after own inside each tier (D-16)", () => {
  it("required, recently used and the rest each list non-catalog skills before catalog ones, order kept inside", async () => {
    await s.su.query("delete from app.skill_installs where mandatory");
    const zzRequired = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.samId,
      scope: "org",
      name: "zz-required",
      ...named("zz-required"),
    });
    await orgRule(zzRequired.skillId, new Date().toISOString());
    await orgRule(catId("email-writing"), new Date().toISOString());

    const zzUsed = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "zz-used",
      ...named("zz-used"),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    await userInstall(catId("clear-writing"), s.anaId);
    const use = (skillId: string, versionId: string, at: string) =>
      s.su.query(
        "insert into app.skill_uses (organization_id, skill_id, version_id, surface, user_id, at) values ($1, $2, $3, 'ai_chat', $4, $5)",
        [s.orgA, skillId, versionId, s.anaId, at],
      );
    // The catalog skill was used more recently than Ana's own: still listed after it.
    await use(zzUsed.skillId, zzUsed.versionId, new Date(Date.now() - 3_600_000).toISOString());
    await use(catId("clear-writing"), cat.get("clear-writing")!.versionId, new Date().toISOString());

    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "zz-rest",
      ...named("zz-rest"),
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    await userInstall(catId("presentation-outline"), s.anaId);
    await userInstall(catId("weekly-planning"), s.anaId);

    const names = await listingNames();
    const at = (n: string) => {
      const i = names.indexOf(n);
      expect(i, `${n} in ${names.join(",")}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    // Required tier.
    expect(at("zz-required")).toBeLessThan(at("email-writing"));
    // Used tier, after the required tier.
    expect(at("email-writing")).toBeLessThan(at("zz-used"));
    expect(at("zz-used")).toBeLessThan(at("clear-writing"));
    // The rest, after the used tier: own by name, then catalog by name.
    expect(at("clear-writing")).toBeLessThan(at("document-summary"));
    expect(at("document-summary")).toBeLessThan(at("meeting-notes"));
    expect(at("meeting-notes")).toBeLessThan(at("zz-rest"));
    expect(at("zz-rest")).toBeLessThan(at("presentation-outline"));
    expect(at("presentation-outline")).toBeLessThan(at("weekly-planning"));
    // Each name once: the catalog meeting-notes and document-summary are hidden by Ana's and the company's own.
    expect(names.filter((n) => n === "meeting-notes")).toHaveLength(1);
    expect(names.filter((n) => n === "document-summary")).toHaveLength(1);
  });
});

describe("tabs: catalog rows appear through Packs, never in Company or Explore's groups", () => {
  it("the Company tab lists the company's own skills and no catalog row", async () => {
    const rows = await groupRows("company");
    expect(rows.some((r) => r.id === companySummary.skillId)).toBe(true);
    expect(rows.filter((r) => r.scope?.kind === "ocw")).toEqual([]);
  });

  it("Explore's existing groups list no catalog row, even one Ana has not installed", async () => {
    const installed = new Set(((await effectiveOf(s.anaId)) as EffectiveSkill[]).map((e) => e.skillId));
    const notInstalled = [...cat.values()].filter((c) => !installed.has(c.id));
    expect(notInstalled.length).toBeGreaterThan(0);
    const rows = await groupRows("explore");
    expect(rows.filter((r) => r.scope?.kind === "ocw")).toEqual([]);
    const searched = await ok(s.ana.request("GET", "/api/v1/skills?tab=explore&q=summary") as Promise<Res>);
    const hits = (searched.groups as Json[]).flatMap((g) => g.rows as Json[]);
    expect(hits.filter((r) => r.scope?.kind === "ocw")).toEqual([]);
  });

  it("My skills lists an installed catalog skill", async () => {
    const rows = await groupRows("mine");
    expect(rows.find((r) => r.id === catId("clear-writing"))).toMatchObject({ scope: { kind: "ocw" } });
  });
});

describe("the database ties catalog versions to catalog rows (defence in depth)", () => {
  const insertVersion = (skillId: string, origin: string, author: string | null) =>
    s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       values ($1, $2, 90, '9.0.0', 'Test.', $3, '{}'::jsonb, $4, $5, false, '[]'::jsonb, 0, 0)`,
      [s.orgA, skillId, "a".repeat(64), author, origin],
    );

  it("refuses a person-authored version on a catalog row", async () => {
    await expect(insertVersion(catId("weekly-planning"), "editor", s.samId)).rejects.toThrow(
      /skill_versions_catalog_origin/,
    );
  });

  it("refuses a catalog version on a row that is not a catalog row", async () => {
    await expect(insertVersion(companySummary.skillId, "catalog", null)).rejects.toThrow(
      /skill_versions_catalog_origin/,
    );
  });

  it("the catalog sync still writes its versions", async () => {
    const real = await catalogSkills();
    const text = real.skills.get("weekly-planning")?.files.find((f) => f.path === "SKILL.md")?.text ?? "";
    const changed = await catalogVariant(real, {
      change: {
        "weekly-planning": `${text.replace(/^version: .+$/mu, "version: 1.1.0").trimEnd()}\n\nPlan the week first.\n`,
      },
    });
    expect(await syncCatalogFor(s, s.orgA, changed)).toMatchObject({ updated: 1 });
    const versions = (
      await s.su.query("select seq, origin from app.skill_versions where skill_id = $1 order by seq", [
        catId("weekly-planning"),
      ])
    ).rows;
    expect(versions).toEqual([
      { seq: 1, origin: "catalog" },
      { seq: 2, origin: "catalog" },
    ]);
  });
});
