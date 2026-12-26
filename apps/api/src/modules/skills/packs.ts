import {
  EventTypes,
  type InstallSkillPackResponse,
  type RequireSkillPackResponse,
  type SkillPackDetailResponse,
  SkillPackId,
  type SkillPackListResponse,
  type SkillPackView,
  type SkillRuleTarget,
  STORE_SKILL_LIMITS,
  type UninstallSkillPackResponse,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { orgResource, type PermissionService, unitResource } from "../organization";
import { type CatalogPack, catalogSkills } from "./catalog";
import { freeInstallSlots, installSkillFor, uninstallSkillFor } from "./installs";
import {
  loadViewerFacts,
  readableSkills,
  rowViews,
  type SkillBase,
  type ViewerFacts,
  viewerStateOf,
} from "./lists";
import { type RuleDeps, requireSkill } from "./rules";

/**
 * Phase 07.45-08 (D-18, D-19, D-21; SKP-08): built-in packs for a person. A pack is the build catalog's
 * (`catalog/packs.json`), never a table (D-09); its skills are the organization's catalog rows joined by `catalog_key`
 * and read through the one readable set (`readableSkills`, `app.skill_access`) in the caller's own tenant transaction, so
 * another organization's rows never answer. A pack id is checked against the loaded catalog and never reaches SQL; only
 * the catalog's own skill names do, as parameters.
 *
 * Every write goes through the per-skill paths: `installSkillFor` and `uninstallSkillFor` (their cap, lock, checks and
 * `skill.installed` / `skill.uninstalled` audits) and `requireSkill` (its `skill.enforce` decision, audience check, 15
 * Required cap and fan-out). This file adds only the pack's own audit (`skill.pack_installed`, `skill.pack_uninstalled`:
 * the pack id, skill ids and counts, never a title or a name) and the viewer's `skill.updated` frames.
 */

const packNotFound = () => new HttpError(404, "skill_pack_not_found", "This pack is not available");

/** Units listed as Require targets at most (`skill-detail.ts` `ACCESS_TARGETS_MAX`). */
const REQUIRE_TARGETS_MAX = 500;
/** Catalog rows a `q` search answers at most (`SkillPackListResponse.skills`). */
const SEARCH_ROWS_MAX = 50;

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** The catalog's pack for `packId`, or the one 404 (an id that is not a pack id never reaches the catalog lookup). */
async function packOf(packId: string): Promise<CatalogPack> {
  if (!SkillPackId.safeParse(packId).success) throw packNotFound();
  const pack = (await catalogSkills()).pack(packId);
  if (!pack) throw packNotFound();
  return pack;
}

/** `catalog_key = any(array[...])` over catalog names (parameters, never interpolated). */
function keyIn(names: readonly string[]): SQL {
  if (names.length === 0) return sql`false`;
  const list = sql.join(
    names.map((n) => sql`${n}`),
    sql`, `,
  );
  return sql`s.catalog_key = any(array[${list}]::text[])`;
}

/** The pack's catalog rows the viewer reads (active ones unless `withArchived`), in pack order. */
async function packRows(
  tx: Tx,
  viewerId: string,
  pack: CatalogPack,
  opts: { withArchived?: boolean } = {},
): Promise<SkillBase[]> {
  const state = opts.withArchived ? sql`true` : sql`s.state = 'active'`;
  const rows = await readableSkills(tx, viewerId, sql`${state} and ${keyIn(pack.skills)}`);
  const order = new Map(pack.skills.map((name, i) => [name, i]));
  return rows
    .filter((b) => b.catalogKey !== null && order.has(b.catalogKey))
    .sort((a, b) => (order.get(a.catalogKey ?? "") ?? 0) - (order.get(b.catalogKey ?? "") ?? 0));
}

/** Installed or Required for the viewer, as her rows show it (a hidden or replaced skill is not in use). */
const inUse = (b: SkillBase, f: ViewerFacts): boolean => {
  const state = viewerStateOf(b, f, false).state;
  return state === "installed" || state === "required";
};

const packView = (pack: CatalogPack, rows: readonly SkillBase[], f: ViewerFacts): SkillPackView => ({
  id: pack.id,
  title: pack.title,
  description: pack.description,
  roles: [...pack.roles],
  skillCount: rows.length,
  installedCount: rows.filter((b) => inUse(b, f)).length,
});

/**
 * `GET /skills/packs?q=` (D-18): the build's packs, in catalog order, that have at least one active catalog row the
 * viewer reads, each with its skill count and how many are in use for her. With `q` (≤ 100 characters), the matching
 * catalog skills as standard rows (by title, at most 50) and only the packs whose title, description or roles match, or
 * that hold a matching skill.
 */
export async function listPacks(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  q?: string,
): Promise<SkillPackListResponse> {
  const catalog = await catalogSkills();
  const names = [...new Set(catalog.packs.flatMap((p) => p.skills))];
  const rows = await readableSkills(tx, viewerId, sql`s.state = 'active' and ${keyIn(names)}`);
  if (rows.length === 0) return { packs: [], skills: [] };
  const byKey = new Map(rows.flatMap((b) => (b.catalogKey ? [[b.catalogKey, b] as const] : [])));
  const facts = await loadViewerFacts(tx, viewerId);

  const term = q?.trim().slice(0, 100).toLowerCase() ?? "";
  const matched = term
    ? await readableSkills(tx, viewerId, sql`s.state = 'active' and s.catalog_key is not null`, term)
    : [];
  const matchedKeys = new Set(matched.flatMap((b) => (b.catalogKey ? [b.catalogKey] : [])));
  const packMatches = (pack: CatalogPack) =>
    !term ||
    pack.title.toLowerCase().includes(term) ||
    pack.description.toLowerCase().includes(term) ||
    pack.roles.some((r) => r.toLowerCase().includes(term)) ||
    pack.skills.some((n) => matchedKeys.has(n));

  const packs: SkillPackView[] = [];
  for (const pack of catalog.packs) {
    const packRowsOf = pack.skills.flatMap((n) => {
      const b = byKey.get(n);
      return b ? [b] : [];
    });
    if (packRowsOf.length === 0 || !packMatches(pack)) continue;
    packs.push(packView(pack, packRowsOf, facts));
  }
  const found = [...matched]
    .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()) || (a.id < b.id ? -1 : 1))
    .slice(0, SEARCH_ROWS_MAX);
  return { packs, skills: await rowViews(tx, perms, facts, found) };
}

/** Where the viewer may require a pack (D-19): the shape of `SkillAccessView.enforceTargets`, decided per target. */
async function requireTargetsFor(
  tx: Tx,
  perms: PermissionService,
  req: FastifyRequest,
): Promise<SkillPackDetailResponse["requireTargets"]> {
  const org = await perms.can(req, tx, "skill.enforce", orgResource());
  const units = (
    await tx.execute(sql`
      select ou.id, ou.name, ou.kind, ou.path, ou.created_by
        from app.org_units ou
       order by cardinality(ou.path), lower(ou.name), ou.id`)
  ).rows as {
    id: string;
    name: string;
    kind: "department" | "team" | "project";
    path: string[];
    created_by: string | null;
  }[];
  const enforceable = await perms.filter(req, tx, units, "skill.enforce", (u) =>
    unitResource({ id: u.id, path: u.path, kind: u.kind, createdBy: u.created_by }),
  );
  return {
    org,
    // A catalog skill is a company skill: everyone a rule anywhere covers reads it (rules.ts `audienceCovers`).
    units: enforceable
      .slice(0, REQUIRE_TARGETS_MAX)
      .map((u) => ({ id: u.id, name: clip(u.name.trim() || "Team", 80), kind: u.kind, readable: true })),
  };
}

/**
 * `GET /skills/packs/:packId` (D-19): the pack, its skills in pack order as standard rows (Required, Installed, Hidden
 * by and Replaced as every list shows them) and where the viewer may require it. An unknown pack, or one with no
 * active row in her organization, is the one 404 `skill_pack_not_found`.
 */
export async function getPack(
  tx: Tx,
  perms: PermissionService,
  req: FastifyRequest,
  p: { viewerId: string; packId: string },
): Promise<SkillPackDetailResponse> {
  const pack = await packOf(p.packId);
  const rows = await packRows(tx, p.viewerId, pack);
  if (rows.length === 0) throw packNotFound();
  const facts = await loadViewerFacts(tx, p.viewerId);
  return {
    pack: packView(pack, rows, facts),
    skills: await rowViews(tx, perms, facts, rows),
    requireTargets: await requireTargetsFor(tx, perms, req),
  };
}

/**
 * The person's install lock (`installs.ts` `lockSubject`, the same key): taken once before the pack's cap check, so no
 * concurrent install passes the cap with this one. `installSkillFor` takes it again (re-entrant in one transaction).
 */
async function lockPerson(tx: Tx, userId: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const key = `skill_installs:${organizationId}:user:${userId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Names of the non-catalog skills in the person's effective set: a catalog skill of such a name is replaced (D-17). */
async function ownSkillNames(tx: Tx, userId: string): Promise<Set<string>> {
  const res = await tx.execute(sql`
    select s.name from app.effective_skills(${userId}::uuid) e
      join app.skills s on s.id = e.skill_id
     where s.catalog_key is null`);
  return new Set((res.rows as { name: string }[]).map((r) => r.name));
}

const frame = (core: Core, tx: Tx, userId: string, skillId: string) =>
  core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillUpdated, { skillId });

/**
 * `POST /skills/packs/:packId/install` (D-21): in the caller's one transaction, installs (channel stable, no pin) every
 * pack skill the person reads that is active, not installed by her, not Required for her and not replaced by an own
 * same-name skill. An already installed skill is skipped before `installSkillFor` (which would reset its channel or
 * pin). When the free slots under `STORE_SKILL_LIMITS.installs` are fewer than needed it installs nothing and answers
 * 409 `skill_install_cap` with `{ freeSlots, needed }`. Answers the installed ids (the Undo's) and the replaced ones;
 * one `skill.pack_installed` audit when it installed anything. 07.45 WR-04: `onlyKeys` (a suggestion card's snapshot)
 * limits it to those catalog names that are still in the pack, so a skill a later build added is never installed from a
 * card that did not show it.
 */
export async function installPackFor(
  tx: Tx,
  core: Core,
  p: { viewerId: string; packId: string; onlyKeys?: readonly string[] | undefined },
): Promise<InstallSkillPackResponse> {
  const pack = await packOf(p.packId);
  await lockPerson(tx, p.viewerId);
  const only = p.onlyKeys ? new Set(p.onlyKeys) : null;
  const rows = (await packRows(tx, p.viewerId, pack)).filter(
    (b) => !only || (b.catalogKey !== null && only.has(b.catalogKey)),
  );
  if (rows.length === 0) throw packNotFound();
  const facts = await loadViewerFacts(tx, p.viewerId);
  const own = await ownSkillNames(tx, p.viewerId);

  const candidates: string[] = [];
  const replaced: string[] = [];
  for (const b of rows) {
    if (facts.installs.has(b.id)) continue;
    if (facts.effective.get(b.id)?.mandatory) continue;
    if (own.has(b.name)) replaced.push(b.id);
    else candidates.push(b.id);
  }
  const freeSlots = freeInstallSlots({ counted: facts.installCount, rows: facts.installRowCount });
  if (candidates.length > freeSlots) {
    throw new HttpError(409, "skill_install_cap", `At most ${STORE_SKILL_LIMITS.installs} installed skills`, {
      freeSlots,
      needed: candidates.length,
    });
  }
  for (const skillId of candidates) {
    await installSkillFor(tx, core, {
      skillId,
      subject: "user",
      subjectId: p.viewerId,
      actorUserId: p.viewerId,
    });
    await frame(core, tx, p.viewerId, skillId);
  }
  if (candidates.length > 0) {
    await core.audit.record(tx, {
      action: "skill.pack_installed",
      resourceType: "skill_pack",
      resourceId: pack.id,
      actorKind: "user",
      actorId: p.viewerId,
      userId: p.viewerId,
      metadata: {
        packId: pack.id,
        installed: candidates.length,
        replaced: replaced.length,
        skillIds: candidates,
        replacedSkillIds: replaced,
      },
    });
  }
  return { packId: pack.id, installedSkillIds: candidates, replacedSkillIds: replaced };
}

/**
 * The person's own installs of catalog rows (any state, whether or not she still reads them): `catalog_key` by skill id.
 * An install row of an organization skill is hers under RLS whatever the skill's state (07.45 CR-01).
 */
async function ownCatalogInstalls(tx: Tx, userId: string): Promise<Map<string, string>> {
  const res = await tx.execute(sql`
    select s.id, s.catalog_key from app.skill_installs i
      join app.skills s on s.id = i.skill_id
     where i.subject = 'user' and i.subject_id = ${userId}::uuid and s.catalog_key is not null`);
  return new Map((res.rows as { id: string; catalog_key: string }[]).map((r) => [r.id, r.catalog_key]));
}

/**
 * `DELETE /skills/packs/:packId/install` (D-21): with `skillIds`, exactly those of the pack's skills (the Undo; ids
 * outside the pack are ignored); without, every pack skill. Each one Required for the person stays and is answered in
 * `keptRequiredSkillIds`; each other own install goes through `uninstallSkillFor`. 07.45 CR-01: her own installs are
 * found from her install rows, not from what she reads, so an archived pack skill (by an admin, or by the sync when a
 * build drops it) is removed too; the Undo also removes an install it names of a catalog row the running build lists in
 * no pack any more (the build dropped it since the install). 07.45 WR-02: without `skillIds` (Uninstall pack), a skill
 * that another pack also holds stays while that other pack is complete for her (every active row she reads installed,
 * Required or replaced by her own same-name skill: Install pack would add nothing), answered in `keptInOtherPackSkillIds`.
 * Installs record no origin, so an install she made by hand outside any pack is removed like the pack's own. One
 * `skill.pack_uninstalled` audit when it removed anything.
 */
export async function uninstallPackFor(
  tx: Tx,
  core: Core,
  p: { viewerId: string; packId: string; skillIds?: readonly string[] | undefined },
): Promise<UninstallSkillPackResponse> {
  const pack = await packOf(p.packId);
  await lockPerson(tx, p.viewerId);
  const rows = await packRows(tx, p.viewerId, pack, { withArchived: true });
  const asked = p.skillIds ? new Set(p.skillIds.map((id) => id.toLowerCase())) : null;
  const inPack = new Set(pack.skills);
  const catalog = await catalogSkills();
  const inAnyPack = new Set(catalog.packs.flatMap((k) => k.skills));
  const own = await ownCatalogInstalls(tx, p.viewerId);
  const ownTargets = [...own].flatMap(([id, key]) =>
    inPack.has(key) || (asked !== null && !inAnyPack.has(key)) ? [id] : [],
  );
  if (rows.length === 0 && ownTargets.length === 0) throw packNotFound();
  const ordered = [...new Set([...rows.map((b) => b.id), ...ownTargets])];
  const targets = asked ? ordered.filter((id) => asked.has(id.toLowerCase())) : ordered;
  const facts = await loadViewerFacts(tx, p.viewerId);
  const sharedKept = asked
    ? new Set<string>()
    : await heldByCompleteOtherPack(tx, p.viewerId, pack, rows, facts);

  const uninstalled: string[] = [];
  const kept: string[] = [];
  const keptInOtherPack: string[] = [];
  for (const id of targets) {
    if (facts.effective.get(id)?.mandatory) {
      kept.push(id);
      continue;
    }
    if (!facts.installs.has(id)) continue;
    if (sharedKept.has(id)) {
      keptInOtherPack.push(id);
      continue;
    }
    await uninstallSkillFor(tx, core, {
      skillId: id,
      subject: "user",
      subjectId: p.viewerId,
      actorUserId: p.viewerId,
    });
    await frame(core, tx, p.viewerId, id);
    uninstalled.push(id);
  }
  if (uninstalled.length > 0) {
    await core.audit.record(tx, {
      action: "skill.pack_uninstalled",
      resourceType: "skill_pack",
      resourceId: pack.id,
      actorKind: "user",
      actorId: p.viewerId,
      userId: p.viewerId,
      metadata: {
        packId: pack.id,
        uninstalled: uninstalled.length,
        kept: kept.length,
        skillIds: uninstalled,
        keptRequiredSkillIds: kept,
      },
    });
  }
  return {
    uninstalledSkillIds: uninstalled,
    keptRequiredSkillIds: kept,
    keptInOtherPackSkillIds: keptInOtherPack,
  };
}

/**
 * WR-02: the ids of `pack`'s rows that another pack of the build also lists and that pack is complete for the person
 * (each of its active rows she reads installed by her, Required for her or replaced by her own same-name skill; a pack
 * with no such row is not complete). Read before anything is removed, so one call keeps every skill it shares.
 */
async function heldByCompleteOtherPack(
  tx: Tx,
  viewerId: string,
  pack: CatalogPack,
  rows: readonly SkillBase[],
  facts: ViewerFacts,
): Promise<Set<string>> {
  const others = (await catalogSkills()).packs.filter(
    (k) => k.id !== pack.id && k.skills.some((n) => pack.skills.includes(n)),
  );
  if (others.length === 0) return new Set();
  const names = [...new Set(others.flatMap((k) => k.skills))];
  const byKey = new Map(
    (await readableSkills(tx, viewerId, sql`s.state = 'active' and ${keyIn(names)}`)).flatMap((b) =>
      b.catalogKey ? [[b.catalogKey, b] as const] : [],
    ),
  );
  const own = await ownSkillNames(tx, viewerId);
  const done = (b: SkillBase) =>
    facts.installs.has(b.id) || !!facts.effective.get(b.id)?.mandatory || own.has(b.name);
  const complete = others.filter((k) => {
    const live = k.skills.flatMap((n) => {
      const b = byKey.get(n);
      return b ? [b] : [];
    });
    return live.length > 0 && live.every(done);
  });
  const held = new Set(complete.flatMap((k) => k.skills));
  return new Set(rows.flatMap((b) => (b.catalogKey && held.has(b.catalogKey) ? [b.id] : [])));
}

/**
 * `POST /skills/packs/:packId/require` (D-19): one Required rule per active pack skill on the company or a unit, in pack
 * order, each through `requireSkill` (its `skill.enforce` decision on the target, audience check, 15 Required cap,
 * `skill.enforced` audit and fan-out). The caller's one transaction makes it all or nothing: a refusal part-way rolls
 * back every rule of this call. An existing rule is answered as it is, so a second call answers the same rules.
 */
export async function requirePack(
  deps: RuleDeps,
  req: FastifyRequest,
  tx: Tx,
  p: { packId: string; actorUserId: string; target: SkillRuleTarget },
): Promise<RequireSkillPackResponse> {
  const pack = await packOf(p.packId);
  const rows = await packRows(tx, p.actorUserId, pack);
  if (rows.length === 0) throw packNotFound();
  const ruleIds: string[] = [];
  for (const b of rows) {
    const rule = await requireSkill(deps, req, tx, {
      skillId: b.id,
      actorUserId: p.actorUserId,
      body: { target: p.target, version: "stable" },
    });
    ruleIds.push(rule.id);
  }
  return { packId: pack.id, ruleIds };
}
