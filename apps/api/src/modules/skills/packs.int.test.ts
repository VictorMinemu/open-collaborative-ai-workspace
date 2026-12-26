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
  catalogVariant,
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
    expect(undo.keptInOtherPackSkillIds).toEqual([]);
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
      keptInOtherPackSkillIds: [],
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

describe("Uninstall pack keeps what another pack she has fully installed holds (07.45 WR-02)", () => {
  const EA = "executive-assistant-office";

  it("meeting-notes stays while Executive assistant is complete, and goes with the last pack that holds it", async () => {
    const ea = (await catalogSkills()).pack(EA);
    if (!ea) throw new Error("the build has no Executive assistant pack");
    expect(ea.skills).toContain("meeting-notes");
    const meeting = rowId.get("meeting-notes") as string;
    await resetInstalls(s.anaId);
    await install(s.ana);
    const eaRes = await install(s.ana, EA);
    expect(eaRes.installedSkillIds).not.toContain(meeting);

    const first = await uninstall(s.ana);
    expect(first.uninstalledSkillIds).not.toContain(meeting);
    expect(first.keptInOtherPackSkillIds).toEqual([meeting]);
    expect(sorted(first.uninstalledSkillIds)).toEqual(sorted(ids().filter((id) => id !== meeting)));
    expect((await ownInstalls(s.anaId)).has(meeting)).toBe(true);

    // Everyday work is no longer complete, so Executive assistant's uninstall takes meeting-notes with it.
    const second = await uninstall(s.ana, undefined, EA);
    expect(second.uninstalledSkillIds).toContain(meeting);
    expect(second.keptInOtherPackSkillIds).toEqual([]);
    expect(await ownInstalls(s.anaId)).toEqual(new Map());
  });

  it("the Undo still removes exactly the ids it names, a shared skill included", async () => {
    await resetInstalls(s.anaId);
    await install(s.ana, EA);
    const res = await install(s.ana);
    expect(res.installedSkillIds).not.toContain(rowId.get("meeting-notes"));
    const undo = await uninstall(s.ana, { skillIds: res.installedSkillIds });
    expect(sorted(undo.uninstalledSkillIds)).toEqual(sorted(res.installedSkillIds));
    expect(undo.keptInOtherPackSkillIds).toEqual([]);
    await resetInstalls(s.anaId);
  });
});

describe("an archived catalog skill stays hers to remove and takes no place (07.45 CR-01)", () => {
  const WEEKLY = "weekly-planning";
  /** A build that no longer ships `weekly-planning`: the sync archives its row (`archived_by` NULL). */
  const dropWeekly = async () => {
    const real = await catalogSkills();
    expect(await syncCatalogFor(s, s.orgA, await catalogVariant(real, { drop: [WEEKLY] }))).toMatchObject({
      archived: 1,
    });
  };
  /** The running build again: the sync restores the row it archived. */
  const restoreWeekly = async () => {
    expect(await syncCatalogFor(s, s.orgA, await catalogSkills())).toMatchObject({ restored: 1 });
  };
  const weekly = () => rowId.get(WEEKLY) as string;

  it("Undo and Uninstall pack remove an install the sync archived since", async () => {
    await resetInstalls(s.anaId);
    const res = await install(s.ana);
    expect(res.installedSkillIds).toContain(weekly());
    await dropWeekly();
    try {
      const undo = await uninstall(s.ana, { skillIds: res.installedSkillIds });
      expect(sorted(undo.uninstalledSkillIds)).toEqual(sorted(res.installedSkillIds));
      expect(await ownInstalls(s.anaId)).toEqual(new Map());
    } finally {
      await restoreWeekly();
    }

    await install(s.ana);
    await dropWeekly();
    try {
      const all = await uninstall(s.ana);
      expect(all.uninstalledSkillIds).toContain(weekly());
      expect(await ownInstalls(s.anaId)).toEqual(new Map());
    } finally {
      await restoreWeekly();
    }
  });

  it("Undo removes an install of a catalog row the build no longer lists in any pack", async () => {
    await resetInstalls(s.anaId);
    const res = await install(s.ana);
    await s.su.query(
      "update app.skills set catalog_key = 'retired-weekly', state = 'archived', archived_at = now() where id = $1",
      [weekly()],
    );
    try {
      const undo = await uninstall(s.ana, { skillIds: res.installedSkillIds });
      expect(sorted(undo.uninstalledSkillIds)).toEqual(sorted(res.installedSkillIds));
      expect(await ownInstalls(s.anaId)).toEqual(new Map());
    } finally {
      await s.su.query(
        "update app.skills set catalog_key = $2, state = 'active', archived_at = null where id = $1",
        [weekly(), WEEKLY],
      );
    }
  });

  it("the single uninstall of an archived skill she installed answers her row, never 404", async () => {
    await resetInstalls(s.anaId);
    await ok(req(s.ana, "POST", `/skills/${weekly()}/install`, {}));
    await dropWeekly();
    try {
      await markAudits();
      const viewer = await ok(req(s.ana, "DELETE", `/skills/${weekly()}/install`));
      expect(viewer).toMatchObject({ state: "archived", canInstall: false, maintainer: false });
      expect(await ownInstalls(s.anaId)).toEqual(new Map());
      expect(await audits("skill.uninstalled", s.anaId)).toHaveLength(1);
      // Nothing left to remove: the one 404 again.
      await fails(req(s.ana, "DELETE", `/skills/${weekly()}/install`), 404, "skill_not_found");
      // Mia never installed it and reads nothing of it.
      await fails(req(s.mia, "DELETE", `/skills/${weekly()}/install`), 404, "skill_not_found");
    } finally {
      await restoreWeekly();
    }
  });

  it("an archived install takes none of the 50 places; the restore brings it back and the cap holds after", async () => {
    await resetInstalls(s.anaId);
    await ok(req(s.ana, "POST", `/skills/${weekly()}/install`, {}));
    for (let i = 0; i < STORE_SKILL_LIMITS.installs - 1; i++) {
      await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.anaId,
        scope: "personal",
        name: `packs-archived-cap-${i}`,
        install: { subject: "user", subjectId: s.anaId, mandatory: false },
      });
    }
    const meeting = rowId.get("meeting-notes") as string;
    await fails(req(s.ana, "POST", `/skills/${meeting}/install`, {}), 409, "skill_install_cap");
    await dropWeekly();
    try {
      // 49 places taken: the archived one is not counted.
      expect((await detail(s.ana)).skills.find((r) => r.id === meeting)?.viewer.canInstall).toBe(true);
      await ok(req(s.ana, "POST", `/skills/${meeting}/install`, {}));
    } finally {
      await restoreWeekly();
    }
    // Restored: her install loads again, past the cap; new installs wait until she is under it.
    expect((await ownInstalls(s.anaId)).size).toBe(STORE_SKILL_LIMITS.installs + 1);
    expect((await detail(s.ana)).skills.find((r) => r.id === weekly())?.viewer.state).toBe("installed");
    const clear = rowId.get("clear-writing") as string;
    await fails(req(s.ana, "POST", `/skills/${clear}/install`, {}), 409, "skill_install_cap");
    await s.su.query(
      "delete from app.skill_installs where subject = 'user' and subject_id = $1 and skill_id in (select id from app.skills where name like 'packs-archived-cap-%')",
      [s.anaId],
    );
    await s.su.query("delete from app.skills where name like 'packs-archived-cap-%'");
    await resetInstalls(s.anaId);
  });
});

describe("an absolute bound on install rows (07.45 CR-01 follow-up)", () => {
  /** `live` active and `archived` archived personal skills of Ana's, each installed by her (written directly). */
  const fill = (live: number, archived: number) =>
    s.su.query(
      `with made as (
         insert into app.skills (organization_id, owner_user_id, scope, name, title, description, state, archived_at)
         select $1, $2, 'personal', 'rows-cap-' || lpad(g::text, 3, '0'), 'rows-cap-' || lpad(g::text, 3, '0'),
                'Cap filler.', case when g > $3::int then 'archived' else 'active' end,
                case when g > $3::int then now() end
           from generate_series(1, $3::int + $4::int) g
         returning id)
       insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
       select $1, id, 'user', $2, 'stable', false, $2 from made`,
      [s.orgA, s.anaId, live, archived],
    );
  const clear = async () => {
    await resetInstalls(s.anaId);
    await s.su.query("delete from app.skills where name like 'rows-cap-%'");
  };

  for (const [live, archived] of [
    [STORE_SKILL_LIMITS.installs, STORE_SKILL_LIMITS.installRows - STORE_SKILL_LIMITS.installs],
    [STORE_SKILL_LIMITS.installs - 10, STORE_SKILL_LIMITS.installRows - STORE_SKILL_LIMITS.installs + 10],
  ] as const) {
    it(`at ${live} live and ${archived} archived installs nothing more installs, and the views stay in contract`, async () => {
      await clear();
      await fill(live, archived);
      try {
        const meeting = rowId.get("meeting-notes") as string;
        await fails(req(s.ana, "POST", `/skills/${meeting}/install`, {}), 409, "skill_install_cap");
        const body = await fails(
          req(s.ana, "POST", `/skills/packs/${PACK}/install`),
          409,
          "skill_install_cap",
        );
        expect(body.error.details).toMatchObject({ freeSlots: 0 });
        const d = await detail(s.ana);
        expect(d.skills.find((r) => r.id === meeting)?.viewer.canInstall).toBe(false);
        await ok(req(s.ana, "GET", "/skills?tab=mine"));
        expect((await ownInstalls(s.anaId)).size).toBe(STORE_SKILL_LIMITS.installRows);
      } finally {
        await clear();
      }
    });
  }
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

describe("Require for… a pack (D-19; T-07.45-08-01, -03)", () => {
  const requirePack = (c: TestClient, target: Json, id = PACK) =>
    req(c, "POST", `/skills/packs/${id}/require`, { target });
  /** The mandatory rules on the pack's rows: `subject:subjectId` per skill id. */
  const packRules = async () =>
    (
      await s.su.query(
        `select id, skill_id, subject, subject_id from app.skill_installs
          where mandatory and skill_id = any($1::uuid[]) order by created_at, id`,
        [ids()],
      )
    ).rows as Json[];
  const clearRules = () => s.su.query("delete from app.skill_installs where mandatory");
  const fanouts = async (ruleIds: readonly string[]) =>
    (
      await s.su.query(
        "select count(*)::int as n from pgboss.job where name = 'skill_required.fanout' and data->>'installId' = any($1::text[])",
        [ruleIds],
      )
    ).rows[0]?.n as number;

  it("Sam requires Everyday work for the company: one rule per pack skill, each audited and fanned out; again, the same rules", async () => {
    await clearRules();
    await markAudits();
    const res = await ok(requirePack(s.sam, { kind: "org" }));
    expect(res.packId).toBe(PACK);
    expect(res.ruleIds).toHaveLength(pack.skills.length);
    const rules = await packRules();
    expect(rules.map((r) => r.skill_id)).toEqual(ids());
    for (const r of rules) expect(r).toMatchObject({ subject: "org", subject_id: null });
    expect(sorted(rules.map((r) => r.id as string))).toEqual(sorted(res.ruleIds));
    const enforced = await audits("skill.enforced", s.samId);
    expect(sorted(enforced.map((a) => a.metadata.skillId as string))).toEqual(sorted(ids()));
    expect(await fanouts(res.ruleIds)).toBe(pack.skills.length);

    // Every pack skill is Required for Ana now.
    const d = await detail(s.ana);
    for (const row of d.skills) expect(row.viewer.state).toBe("required");

    const again = await ok(requirePack(s.sam, { kind: "org" }));
    expect(again.ruleIds).toEqual(res.ruleIds);
    expect(await packRules()).toHaveLength(pack.skills.length);
    expect(await audits("skill.enforced", s.samId)).toHaveLength(pack.skills.length);
  });

  it("Lia (lead of Sales) requires it for Sales; for the company or Finance the resolver refuses and nothing is written", async () => {
    await clearRules();
    await fails(requirePack(s.lia, { kind: "org" }), 403);
    await fails(requirePack(s.lia, { kind: "unit", unitId: s.finance }), 403);
    expect(await packRules()).toEqual([]);

    const res = await ok(requirePack(s.lia, { kind: "unit", unitId: s.sales }));
    expect(res.ruleIds).toHaveLength(pack.skills.length);
    for (const r of await packRules()) expect(r).toMatchObject({ subject: "unit", subject_id: s.sales });
  });

  it("Ana (member) may require it nowhere", async () => {
    await clearRules();
    await fails(requirePack(s.ana, { kind: "org" }), 403);
    await fails(requirePack(s.ana, { kind: "unit", unitId: s.sales }), 403);
    expect(await packRules()).toEqual([]);
  });

  it("when a covered person would pass 15 Required part-way, the whole call is refused and no rule of it remains", async () => {
    await clearRules();
    expect(pack.skills.length).toBeGreaterThan(2);
    // Two places left: the pack's first two rules would fit, its third would not.
    for (let i = 0; i < STORE_SKILL_LIMITS.mandatoryEffective - 2; i++) {
      await seedSkill(s.su, {
        org: s.orgA,
        ownerUserId: s.samId,
        scope: "org",
        name: `packs-required-${i}`,
        install: { subject: "org", subjectId: null, mandatory: true },
      });
    }
    await markAudits();
    await fails(requirePack(s.sam, { kind: "org" }), 409, "skill_mandatory_cap");
    expect(await packRules()).toEqual([]);
    expect(await audits("skill.enforced", s.samId)).toEqual([]);
    await clearRules();
  });

  it("an unknown pack is the one 404, and a malformed target a 400", async () => {
    await fails(requirePack(s.sam, { kind: "org" }, "no-such-pack"), 404, "skill_pack_not_found");
    await fails(requirePack(s.sam, { kind: "user", userId: s.anaId }), 400);
  });
});
