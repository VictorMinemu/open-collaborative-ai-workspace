import {
  InstallSkillPackResponse,
  SkillPackDetailResponse,
  SkillPackListResponse,
  STORE_SKILL_LIMITS,
  UninstallSkillPackResponse,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedSkill,
  seedUnit,
  startSkillsStack,
  syncCatalogFor,
} from "../../testing-skills";
import { type CatalogPack, catalogSkills } from "./index";

/**
 * Phase 07.45-08 (D-18, D-19, D-21; SKP-08; T-07.45-08-01 … -06): the packs API on real PostgreSQL and Redis. A pack is
 * the build catalog's (`packs.json`), never a table; its skills are the organization's catalog rows by `catalog_key`,
 * read through the one readable set. Install and uninstall go through the per-skill paths (`installSkillFor`,
 * `uninstallSkillFor`) in one transaction under the 50 cap; Undo removes exactly what the install created; Require for…
 * goes through `requireSkill` for every pack skill, all or nothing within the 15 Required cap.
 *
 * Tests name packs that exist in every build (Everyday work) and take counts from `catalogSkills()`, never a literal:
 * the catalog grows while this suite stays valid.
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana and Mia (Sales), Lia (lead of Sales), Leo (organization B); Sales EU, a
 * team under Sales, is seeded here.
 */

const PACK = "everyday-work";

let s: SkillsStack;
let pack: CatalogPack;
let salesEu: string;
/** The answers before any sync of organization A (D-18: a pack with no row is not listed). */
let beforeSync: { list: Res; detail: Res; install: Res };
/** Everyday work's rows in organization A, by catalog name. */
const rowId = new Map<string, string>();

const req = (c: TestClient, method: string, path: string, body?: unknown) =>
  c.request(method, `/api/v1${path}`, body) as Promise<Res>;
const list = async (c: TestClient, q?: string) =>
  SkillPackListResponse.parse(
    await ok(req(c, "GET", `/skills/packs${q !== undefined ? `?q=${encodeURIComponent(q)}` : ""}`)),
  );
const detail = async (c: TestClient, id = PACK) =>
  SkillPackDetailResponse.parse(await ok(req(c, "GET", `/skills/packs/${id}`)));
const install = async (c: TestClient, id = PACK) =>
  InstallSkillPackResponse.parse(await ok(req(c, "POST", `/skills/packs/${id}/install`)));
const uninstall = async (c: TestClient, body?: { skillIds?: string[] }, id = PACK) =>
  UninstallSkillPackResponse.parse(await ok(req(c, "DELETE", `/skills/packs/${id}/install`, body)));

const ids = () => pack.skills.map((name) => rowId.get(name) as string);
const sorted = (xs: readonly string[]) => [...xs].sort();

/** Ana's own installs: skill id → channel and pin. */
const ownInstalls = async (userId: string) =>
  new Map(
    (
      await s.su.query(
        `select skill_id, channel, pinned_version_id from app.skill_installs
          where subject = 'user' and subject_id = $1`,
        [userId],
      )
    ).rows.map((r) => [r.skill_id as string, { channel: r.channel, pin: r.pinned_version_id }]),
  );
/** Audit rows are append-only: each test reads only the rows written after its own mark. */
let mark = new Date(0);
const markAudits = async () => {
  mark = (await s.su.query("select clock_timestamp() as at")).rows[0]?.at as Date;
};
const audits = async (action: string, userId: string) =>
  (
    await s.su.query(
      `select resource_type, resource_id, metadata from app.audit_events
        where action = $1 and user_id = $2 and occurred_at > $3 order by occurred_at, id`,
      [action, userId, mark],
    )
  ).rows as Json[];
const resetInstalls = async (userId: string) =>
  s.su.query("delete from app.skill_installs where subject = 'user' and subject_id = $1", [userId]);

beforeAll(async () => {
  s = await startSkillsStack();
  const catalog = await catalogSkills();
  const everyday = catalog.pack(PACK);
  if (!everyday) throw new Error("the build has no Everyday work pack");
  pack = everyday;
  salesEu = await seedUnit(s.su, { org: s.orgA, name: "Sales EU", parentId: s.sales, createdBy: s.samId });
  beforeSync = {
    list: await req(s.ana, "GET", "/skills/packs"),
    detail: await req(s.ana, "GET", `/skills/packs/${PACK}`),
    install: await req(s.ana, "POST", `/skills/packs/${PACK}/install`),
  };
  await syncCatalogFor(s, s.orgA);
  const rows = await s.su.query(
    "select id, catalog_key from app.skills where organization_id = $1 and catalog_key = any($2::text[])",
    [s.orgA, [...pack.skills]],
  );
  for (const r of rows.rows) rowId.set(r.catalog_key as string, r.id as string);
  expect(rowId.size).toBe(pack.skills.length);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("list and read a pack (D-18, D-19)", () => {
  it("before any sync there is no pack: an empty list, and the pack itself is 404 skill_pack_not_found", async () => {
    expect(beforeSync.list.status).toBe(200);
    expect(beforeSync.list.body).toEqual({ packs: [], skills: [] });
    await fails(beforeSync.detail, 404, "skill_pack_not_found");
    await fails(beforeSync.install, 404, "skill_pack_not_found");
  });

  it("after the sync Ana's list has Everyday work with its catalog facts, its skill count and nothing installed", async () => {
    const res = await list(s.ana);
    expect(res.skills).toEqual([]);
    const view = res.packs.find((p) => p.id === PACK);
    expect(view).toEqual({
      id: PACK,
      title: pack.title,
      description: pack.description,
      roles: [...pack.roles],
      skillCount: pack.skills.length,
      installedCount: 0,
    });
  });

  it("q=meeting answers the matching catalog skills as standard rows and the packs they belong to", async () => {
    const res = await list(s.ana, "meeting");
    const meeting = res.skills.find((r) => r.id === rowId.get("meeting-notes"));
    expect(meeting).toMatchObject({ name: "meeting-notes", scope: { kind: "ocw" }, owner: null });
    for (const row of res.skills) expect(row.scope).toEqual({ kind: "ocw" });
    expect(res.packs.map((p) => p.id)).toContain(PACK);

    // A pack matches on its own words too; a term nothing has matches nothing.
    expect((await list(s.ana, pack.title.toLowerCase())).packs.map((p) => p.id)).toContain(PACK);
    expect(await list(s.ana, "zz-no-such-thing-zz")).toEqual({ packs: [], skills: [] });
  });

  it("the pack page lists its skills in pack order as standard rows", async () => {
    const d = await detail(s.ana);
    expect(d.pack).toMatchObject({ id: PACK, skillCount: pack.skills.length, installedCount: 0 });
    expect(d.skills.map((r) => r.name)).toEqual([...pack.skills]);
    for (const row of d.skills) {
      expect(row.scope).toEqual({ kind: "ocw" });
      expect(row.viewer).toMatchObject({ state: "none", canInstall: true });
    }
  });

  it("requireTargets: Sam the company and every unit, Lia only Sales and below, Ana none", async () => {
    const sam = (await detail(s.sam)).requireTargets;
    expect(sam.org).toBe(true);
    expect(sam.units.map((u) => u.id)).toEqual(expect.arrayContaining([s.sales, s.finance, salesEu]));
    for (const u of sam.units) expect(u.readable).toBe(true);

    const lia = (await detail(s.lia)).requireTargets;
    expect(lia.org).toBe(false);
    expect(sorted(lia.units.map((u) => u.id))).toEqual(sorted([s.sales, salesEu]));

    expect((await detail(s.ana)).requireTargets).toEqual({ org: false, units: [] });
  });

  it("an unknown or malformed pack id is the one 404 skill_pack_not_found", async () => {
    for (const id of ["no-such-pack", "Everyday_Work", "-x", "a".repeat(80), "%27%3B"]) {
      await fails(req(s.ana, "GET", `/skills/packs/${id}`), 404, "skill_pack_not_found");
      await fails(req(s.ana, "POST", `/skills/packs/${id}/install`), 404, "skill_pack_not_found");
      await fails(req(s.ana, "DELETE", `/skills/packs/${id}/install`), 404, "skill_pack_not_found");
    }
    expect(await ownInstalls(s.anaId)).toEqual(new Map());
  });

  it("a member whose module access denies skill.use gets 403 on every pack route", async () => {
    const setSkills = (enabled: boolean) =>
      ok(
        s.sam.request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: s.sales,
          subject: { kind: "user", userId: s.miaId },
          enabled,
        }) as Promise<Res>,
      );
    await setSkills(false);
    try {
      await fails(req(s.mia, "GET", "/skills/packs"), 403);
      await fails(req(s.mia, "GET", `/skills/packs/${PACK}`), 403);
      await fails(req(s.mia, "POST", `/skills/packs/${PACK}/install`), 403);
      await fails(req(s.mia, "DELETE", `/skills/packs/${PACK}/install`), 403);
      expect(await ownInstalls(s.miaId)).toEqual(new Map());
    } finally {
      await setSkills(true);
    }
  });
});

describe("install a pack for the person (D-21)", () => {
  it("Ana installs Everyday work: every pack skill, one pack audit with ids and counts, one install audit each", async () => {
    await resetInstalls(s.anaId);
    await markAudits();
    const res = await install(s.ana);
    expect(res.packId).toBe(PACK);
    expect(sorted(res.installedSkillIds)).toEqual(sorted(ids()));
    expect(res.replacedSkillIds).toEqual([]);
    expect(sorted([...(await ownInstalls(s.anaId)).keys()])).toEqual(sorted(ids()));
    expect((await detail(s.ana)).pack.installedCount).toBe(pack.skills.length);
    expect((await list(s.ana)).packs.find((p) => p.id === PACK)?.installedCount).toBe(pack.skills.length);

    const packAudits = await audits("skill.pack_installed", s.anaId);
    expect(packAudits).toHaveLength(1);
    expect(packAudits[0]).toMatchObject({ resource_type: "skill_pack", resource_id: PACK });
    expect(packAudits[0]?.metadata).toEqual({
      packId: PACK,
      installed: pack.skills.length,
      replaced: 0,
      skillIds: res.installedSkillIds,
      replacedSkillIds: [],
    });
    // Ids and counts only: never a pack title, a skill name or a title.
    const text = JSON.stringify(packAudits);
    for (const word of [pack.title, ...pack.skills]) expect(text).not.toContain(word);
    expect(await audits("skill.installed", s.anaId)).toHaveLength(pack.skills.length);

    // A second install has nothing left to install: no change, no further audit.
    expect(await install(s.ana)).toEqual({ packId: PACK, installedSkillIds: [], replacedSkillIds: [] });
    expect(await audits("skill.pack_installed", s.anaId)).toHaveLength(1);
  });

  it("an existing install keeps its channel and pin; Undo removes exactly what the pack install created", async () => {
    await resetInstalls(s.anaId);
    await markAudits();
    const meeting = rowId.get("meeting-notes") as string;
    const stable = (await s.su.query("select stable_version_id from app.skills where id = $1", [meeting]))
      .rows[0]?.stable_version_id as string;
    await ok(
      req(s.ana, "POST", `/skills/${meeting}/install`, { channel: "candidate", pinnedVersionId: stable }),
    );

    const res = await install(s.ana);
    expect(res.installedSkillIds).not.toContain(meeting);
    expect(sorted(res.installedSkillIds)).toEqual(sorted(ids().filter((id) => id !== meeting)));
    expect((await ownInstalls(s.anaId)).get(meeting)).toEqual({ channel: "candidate", pin: stable });
    expect(await audits("skill.pinned", s.anaId)).toEqual([]);

    // Undo: exactly the ids the install answered; the earlier pinned install stays as it was.
    const undo = await uninstall(s.ana, { skillIds: res.installedSkillIds });
    expect(sorted(undo.uninstalledSkillIds)).toEqual(sorted(res.installedSkillIds));
    expect(undo.keptRequiredSkillIds).toEqual([]);
    expect([...(await ownInstalls(s.anaId)).entries()]).toEqual([
      [meeting, { channel: "candidate", pin: stable }],
    ]);
    expect(await audits("skill.uninstalled", s.anaId)).toHaveLength(res.installedSkillIds.length);
    const undoAudits = await audits("skill.pack_uninstalled", s.anaId);
    expect(undoAudits).toHaveLength(1);
    expect(undoAudits[0]?.metadata).toEqual({
      packId: PACK,
      uninstalled: res.installedSkillIds.length,
      kept: 0,
      skillIds: undo.uninstalledSkillIds,
      keptRequiredSkillIds: [],
    });

    // Ids outside the pack are ignored: Undo never reaches an install the pack does not hold.
    const other = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "packs-outside",
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    expect(await uninstall(s.ana, { skillIds: [other.skillId] })).toEqual({
      uninstalledSkillIds: [],
      keptRequiredSkillIds: [],
    });
    expect((await ownInstalls(s.anaId)).has(other.skillId)).toBe(true);

    // Without ids: every own install of the pack's skills, the pinned one included; nothing else.
    const all = await uninstall(s.ana);
    expect(all.uninstalledSkillIds).toEqual([meeting]);
    expect([...(await ownInstalls(s.anaId)).keys()]).toEqual([other.skillId]);
  });

  it("a pack skill required for Ana is skipped and kept; one replaced by her own same-name skill is reported", async () => {
    await resetInstalls(s.anaId);
    await markAudits();
    const email = rowId.get("email-writing") as string;
    const summary = rowId.get("document-summary") as string;
    const rule = await ok(
      req(s.sam, "POST", `/skills/${email}/rules`, {
        target: { kind: "unit", unitId: s.sales },
        version: "stable",
      }),
    );
    const own = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "document-summary",
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    try {
      const res = await install(s.ana);
      expect(res.installedSkillIds).not.toContain(email);
      expect(res.installedSkillIds).not.toContain(summary);
      expect(res.replacedSkillIds).toEqual([summary]);
      expect(sorted(res.installedSkillIds)).toEqual(
        sorted(ids().filter((id) => id !== email && id !== summary)),
      );
      const installs = await ownInstalls(s.anaId);
      expect(installs.has(email)).toBe(false);
      expect(installs.has(summary)).toBe(false);

      const d = await detail(s.ana);
      expect(d.skills.find((r) => r.id === email)?.viewer.state).toBe("required");
      expect(d.pack.installedCount).toBe(res.installedSkillIds.length + 1);

      const all = await uninstall(s.ana);
      expect(all.keptRequiredSkillIds).toEqual([email]);
      expect(sorted(all.uninstalledSkillIds)).toEqual(sorted(res.installedSkillIds));
      expect([...(await ownInstalls(s.anaId)).keys()]).toEqual([own.skillId]);
    } finally {
      await ok(req(s.sam, "DELETE", `/skills/${email}/rules/${rule.id}`), 204).catch(() => undefined);
      await s.su.query("delete from app.skill_installs where skill_id = $1", [email]);
      await s.su.query("update app.skills set state = 'archived', archived_at = now() where id = $1", [
        own.skillId,
      ]);
    }
  });

  it("past the 50 cap the install writes nothing and answers skill_install_cap with the free slots and the need", async () => {
    await resetInstalls(s.anaId);
    for (let i = 0; i < STORE_SKILL_LIMITS.installs - 2; i++) {
      await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.anaId,
        scope: "personal",
        name: `packs-cap-${i}`,
        install: { subject: "user", subjectId: s.anaId, mandatory: false },
      });
    }
    const before = await ownInstalls(s.anaId);
    expect(before.size).toBe(STORE_SKILL_LIMITS.installs - 2);
    expect(pack.skills.length).toBeGreaterThan(2);
    const body = await fails(req(s.ana, "POST", `/skills/packs/${PACK}/install`), 409, "skill_install_cap");
    expect(body.error.details).toEqual({ freeSlots: 2, needed: pack.skills.length });
    expect(await ownInstalls(s.anaId)).toEqual(before);
    await resetInstalls(s.anaId);
  });
});

describe("organization B (T-07.45-08-04)", () => {
  it("Leo never reaches A's rows: no pack before B's sync, then only B's own rows", async () => {
    expect(await list(s.leo)).toEqual({ packs: [], skills: [] });
    await fails(req(s.leo, "POST", `/skills/packs/${PACK}/install`), 404, "skill_pack_not_found");

    await syncCatalogFor(s, s.orgB);
    const res = await install(s.leo);
    expect(res.installedSkillIds).toHaveLength(pack.skills.length);
    const orgs = await s.su.query(
      "select distinct organization_id from app.skills where id = any($1::uuid[])",
      [res.installedSkillIds],
    );
    expect(orgs.rows.map((r) => r.organization_id)).toEqual([s.orgB]);
    for (const id of ids()) expect(res.installedSkillIds).not.toContain(id);
    const leoInstalls = await s.su.query(
      "select organization_id from app.skill_installs where subject = 'user' and subject_id = $1",
      [s.leoId],
    );
    for (const r of leoInstalls.rows) expect(r.organization_id).toBe(s.orgB);
  });
});
