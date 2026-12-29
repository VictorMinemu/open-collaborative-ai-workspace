import {
  SKILL_FINDING_CODES,
  type SkillFindingCode,
  type SkillHiddenReason,
  type SkillListGroup,
  type SkillListResponse,
  type SkillListTab,
  type SkillRowScope,
  type SkillRowState,
  type SkillRowView,
  type SkillRowViewer,
  STORE_SKILL_LIMITS,
  skillFindingSeverity,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { badRequest } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { type EffectiveSkill, effectiveSkillsForUser, isSkillMaintainer } from "./access";
import { freeInstallSlots, installPlaces } from "./installs";
import type { SystemSkills } from "./loader";

/**
 * Phase 07.27-11 (D-06, D-15, D-17, D-20, D-62; UI-SPEC R3, § 1.3, § 1.4): the Skills section's lists. Every candidate
 * row passes `app.skill_access(id, viewer) IS NOT NULL` in the SQL itself (the one readable-set decision, D-06), in the
 * viewer's own tenant transaction (the app role: `skills_personal_private` hides every personal skill from anyone but
 * its owner and the people it is shared with, so an admin gets none). The viewer's state on each row comes from one
 * `effectiveSkillsForUser` call, her own installs and her offers. Names, titles and descriptions are data in the
 * answer only: never a log line, never an audit row.
 */

/** Rows per group page (UI-SPEC § 1.2 "Show more"). */
export const SKILL_GROUP_PAGE = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (id: string): boolean => UUID.test(id);

/** A `uuid[]` literal; anything that is not a uuid is a programming error, never a query. */
export function uuidArray(ids: Iterable<string>): SQL {
  const list = [...new Set(ids)];
  for (const id of list) if (!isUuid(id)) throw new Error("skills: not a uuid");
  return sql`${`{${list.join(",")}}`}::uuid[]`;
}

/** A `LIKE` pattern that matches `text` literally (`artifact/attachments.ts` `likeLiteral`). */
const likeLiteral = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);
const iso = (value: unknown): string => new Date(value as string).toISOString();
const epochMs = (value: unknown): number => (value == null ? 0 : new Date(value as string).getTime());

/** The built-in skills' display titles (D-62); any other listed system skill shows its name. */
const BUILTIN_TITLES: Readonly<Record<string, string>> = {
  "about-ocw": "About Tandem",
  "ocw-memory": "Memory",
};
export const builtinTitle = (name: string): string => BUILTIN_TITLES[name] ?? name;

// ---------------------------------------------------------------- the viewer's facts

/** The viewer's own install of a skill (subject `user`). */
export interface OwnInstall {
  channel: "stable" | "candidate";
  pinnedVersionId: string | null;
  pin: { seq: number; version: string } | null;
  createdAt: number;
}

/** An offer of a shared skill to the viewer (D-18). */
export interface ViewerOffer {
  by: { id: string; name: string };
  at: string;
  state: "offered" | "installed" | "rejected";
}

/** Everything about the viewer that decides a row's state, read once per request in her transaction. */
export interface ViewerFacts {
  viewerId: string;
  effective: Map<string, EffectiveSkill>;
  installs: Map<string, OwnInstall>;
  /** Her own install rows the cap counts (D-08): an archived skill's take no place (07.45 CR-01). */
  installCount: number;
  /** Every own install row, archived included (`STORE_SKILL_LIMITS.installRows` bounds them). */
  installRowCount: number;
  offers: Map<string, ViewerOffer>;
  /** Her latest use of each skill (ms), for In use's order. */
  lastUse: Map<string, number>;
  /** Names of the units whose rules require a skill for her. */
  unitNames: Map<string, string>;
}

type InstallDb = {
  skill_id: string;
  channel: string;
  pinned_version_id: string | null;
  pin_seq: number | null;
  pin_semver: string | null;
  created_at: unknown;
  archived: boolean;
};
type OfferDb = {
  skill_id: string;
  state: string;
  offered_by: string;
  by_name: string | null;
  created_at: unknown;
};

/** The viewer's effective set, own installs, offers and uses (four reads, all under her RLS). */
export async function loadViewerFacts(tx: Tx, viewerId: string): Promise<ViewerFacts> {
  const effective = new Map(
    (await effectiveSkillsForUser(tx, { userId: viewerId })).map((e) => [e.skillId, e]),
  );
  const installRows = (
    await tx.execute(sql`
      select i.skill_id, i.channel, i.pinned_version_id, v.seq as pin_seq, v.semver as pin_semver, i.created_at,
             coalesce(k.state = 'archived', false) as archived
        from app.skill_installs i
        left join app.skill_versions v on v.id = i.pinned_version_id and v.skill_id = i.skill_id
        left join app.skills k on k.id = i.skill_id
       where i.subject = 'user' and i.subject_id = ${viewerId}::uuid
       order by coalesce(k.state = 'archived', false), i.created_at desc, i.id
       limit ${STORE_SKILL_LIMITS.installRows}`)
  ).rows as InstallDb[];
  const installs = new Map<string, OwnInstall>();
  for (const r of installRows) {
    installs.set(r.skill_id, {
      channel: r.channel === "candidate" ? "candidate" : "stable",
      pinnedVersionId: r.pinned_version_id,
      pin:
        r.pin_seq != null && r.pin_semver != null ? { seq: Number(r.pin_seq), version: r.pin_semver } : null,
      createdAt: epochMs(r.created_at),
    });
  }
  const offerRows = (
    await tx.execute(sql`
      select o.skill_id, o.state, o.offered_by, m.display_name as by_name, o.created_at
        from app.skill_share_offers o
        left join app.org_members m on m.organization_id = o.organization_id and m.user_id = o.offered_by
       where o.user_id = ${viewerId}::uuid`)
  ).rows as OfferDb[];
  const offers = new Map<string, ViewerOffer>();
  for (const r of offerRows) {
    if (r.state !== "offered" && r.state !== "installed" && r.state !== "rejected") continue;
    offers.set(r.skill_id, {
      by: { id: r.offered_by, name: personName(r.by_name) },
      at: iso(r.created_at),
      state: r.state,
    });
  }
  const uses = (
    await tx.execute(sql`
      select skill_id, max(at) as at from app.skill_uses where user_id = ${viewerId}::uuid group by skill_id`)
  ).rows as { skill_id: string; at: unknown }[];
  const lastUse = new Map(uses.map((u) => [u.skill_id, epochMs(u.at)]));
  const unitIds = [...effective.values()].flatMap((e) => (e.requiredUnitId ? [e.requiredUnitId] : []));
  const unitNames = new Map<string, string>();
  if (unitIds.length > 0) {
    const units = (
      await tx.execute(sql`select id, name from app.org_units where id = any(${uuidArray(unitIds)})`)
    ).rows as { id: string; name: string }[];
    for (const u of units) unitNames.set(u.id, u.name);
  }
  // 07.45 CR-01: an install of an archived skill takes no place (`installs.ts` `countedInstalls`); every row counts
  // against `installRows`. The read is bounded by it (live rows first), so the counts come from the database.
  const places = await installPlaces(tx, "user", viewerId);
  return {
    viewerId,
    effective,
    installs,
    installCount: places.counted,
    installRowCount: places.rows,
    offers,
    lastUse,
    unitNames,
  };
}

/** A member's display name as views show it (a person who left keeps a neutral label). */
export const personName = (name: string | null | undefined): string =>
  clip(name?.trim() || "Former member", 200);

// ---------------------------------------------------------------- one row

/** A skill row as the lists read it (before the per-page enrichment). */
export interface SkillBase {
  id: string;
  name: string;
  title: string;
  description: string;
  scope: "personal" | "unit" | "org" | "project";
  scopeUnitId: string | null;
  unitName: string | null;
  unitKind: "department" | "team" | "project" | null;
  unitDepth: number;
  state: "active" | "archived";
  /** Null only for a catalog skill (07.45 D-05), published by OCW. */
  ownerUserId: string | null;
  /** The built-in catalog name of a catalog skill (07.45 D-05), else null. */
  catalogKey: string | null;
  updatedAt: number;
  stableVersionId: string | null;
  candidateVersionId: string | null;
  access: string;
}

type BaseDb = {
  id: string;
  name: string;
  title: string;
  description: string | null;
  scope: string;
  scope_unit_id: string | null;
  state: string;
  owner_user_id: string | null;
  catalog_key: string | null;
  updated_at: unknown;
  stable_version_id: string | null;
  candidate_version_id: string | null;
  access: string;
  unit_name: string | null;
  unit_kind: string | null;
  unit_depth: number | null;
};

const SCOPES = new Set(["personal", "unit", "org", "project"]);
const UNIT_KINDS = new Set(["department", "team", "project"]);

const baseOf = (r: BaseDb): SkillBase => ({
  id: r.id,
  name: r.name,
  title: r.title,
  description: r.description ?? "",
  scope: (SCOPES.has(r.scope) ? r.scope : "personal") as SkillBase["scope"],
  scopeUnitId: r.scope_unit_id,
  unitName: r.unit_name,
  unitKind: r.unit_kind && UNIT_KINDS.has(r.unit_kind) ? (r.unit_kind as SkillBase["unitKind"]) : null,
  unitDepth: Number(r.unit_depth ?? 0),
  state: r.state === "archived" ? "archived" : "active",
  ownerUserId: r.owner_user_id,
  catalogKey: r.catalog_key ?? null,
  updatedAt: epochMs(r.updated_at),
  stableVersionId: r.stable_version_id,
  candidateVersionId: r.candidate_version_id,
  access: r.access,
});

/**
 * The readable skills matching `where`: each one passes `app.skill_access(id, viewer)` in SQL (D-06), joined to its
 * scope unit for the row's chip. `q` (≤ 100 characters) filters name, title and description literally.
 */
export async function readableSkills(tx: Tx, viewerId: string, where: SQL, q?: string): Promise<SkillBase[]> {
  const term = q?.trim().slice(0, 100) ?? "";
  const pattern = `%${likeLiteral(term)}%`;
  const filter = term
    ? sql`and (s.name ilike ${pattern} escape '\\' or s.title ilike ${pattern} escape '\\'
              or s.description ilike ${pattern} escape '\\')`
    : sql``;
  const res = await tx.execute(sql`
    select s.id, s.name, s.title, s.description, s.scope, s.scope_unit_id, s.state, s.owner_user_id, s.catalog_key,
           s.updated_at, s.stable_version_id, s.candidate_version_id, a.access,
           u.name as unit_name, u.kind as unit_kind, coalesce(cardinality(u.path), 0) as unit_depth
      from app.skills s
     cross join lateral (select app.skill_access(s.id, ${viewerId}::uuid) as access) a
      left join app.org_units u on u.organization_id = s.organization_id and u.id = s.scope_unit_id
     where a.access is not null and (${where}) ${filter}`);
  return (res.rows as BaseDb[]).map(baseOf);
}

/** The scope chip of a row (UI-SPEC § 1.4): no unit for personal and company skills; `ocw` for a catalog skill. */
export function scopeOf(b: SkillBase): SkillRowScope {
  if (b.catalogKey !== null) return { kind: "ocw" };
  const name = b.unitName ? clip(b.unitName, 200) : undefined;
  switch (b.scope) {
    case "unit":
      return {
        kind: "team",
        ...(b.scopeUnitId ? { unitId: b.scopeUnitId } : {}),
        ...(name ? { unitName: name } : {}),
      };
    case "project":
      return {
        kind: "project",
        ...(b.scopeUnitId ? { projectId: b.scopeUnitId } : {}),
        ...(name ? { projectName: name } : {}),
      };
    case "org":
      return { kind: "company" };
    default:
      return { kind: "personal" };
  }
}

const HIDDEN_REASON: Readonly<Record<EffectiveSkill["reason"], SkillHiddenReason>> = {
  mandatory_org: "required_company",
  mandatory_unit: "required_unit",
  mandatory_project: "required_unit",
  installed: "more_recent",
};

/**
 * The viewer's side of a row (D-04, D-09, D-17, D-19, D-20): archived, hidden (a same-name winner), required (a rule
 * covers her), installed (her own install, or an effective one) or none; her channel and pin; who requires it; whether
 * she may install it (`skill_archived`, `skill_install_cap`).
 */
export function viewerStateOf(b: SkillBase, f: ViewerFacts, maintainer: boolean): SkillRowViewer {
  const eff = f.effective.get(b.id);
  const own = f.installs.get(b.id);
  const archived = b.state === "archived";
  let state: SkillRowState = "none";
  if (archived) state = "archived";
  else if (eff?.hiddenBy) state = "hidden";
  else if (eff?.mandatory) state = "required";
  else if (own || eff) state = "installed";

  const atCap = !own && freeInstallSlots({ counted: f.installCount, rows: f.installRowCount }) < 1;
  const viewer: SkillRowViewer = {
    state,
    channel: own?.channel ?? "stable",
    maintainer,
    canInstall: !archived && !eff?.mandatory && !atCap,
  };
  if (own?.pin) viewer.pinnedVersion = own.pin;
  if (eff?.mandatory) {
    if (eff.reason === "mandatory_org" || !eff.requiredUnitId) viewer.requiredBy = { kind: "org" };
    else {
      const unitName = f.unitNames.get(eff.requiredUnitId);
      viewer.requiredBy = {
        kind: "unit",
        unitId: eff.requiredUnitId,
        ...(unitName ? { unitName: clip(unitName, 200) } : {}),
      };
    }
  }
  const winner = eff?.hiddenBy ? f.effective.get(eff.hiddenBy) : undefined;
  if (winner) {
    // 07.45 (D-17): a catalog row hidden by a non-catalog winner is "replaced by your (company's) own skill".
    const reason: SkillHiddenReason =
      b.catalogKey !== null && !winner.catalog ? "replaced_by_own" : HIDDEN_REASON[winner.reason];
    // "required by Sales" (UI-SPEC § 1.4): the unit whose rule requires the winner, when the viewer's facts name it.
    const unitName =
      reason === "required_unit" && winner.requiredUnitId
        ? f.unitNames.get(winner.requiredUnitId)
        : undefined;
    viewer.hiddenBy = {
      skillId: winner.skillId,
      title: winner.title,
      reason,
      ...(unitName ? { unitName: clip(unitName, 200) } : {}),
    };
  }
  if (archived) viewer.installReason = "skill_archived";
  else if (atCap && !eff?.mandatory) viewer.installReason = "skill_install_cap";
  return viewer;
}

/** A version's scan summary (codes and counts only, D-28): its blocking and warning finding counts. */
export function scanCounts(scan: unknown): { block: number; warn: number } {
  const out = { block: 0, warn: 0 };
  const known = new Set<string>(SKILL_FINDING_CODES);
  const add = (item: unknown) => {
    if (!item || typeof item !== "object") return;
    const { code, count } = item as { code?: unknown; count?: unknown };
    if (typeof code !== "string" || !known.has(code)) return;
    const n = typeof count === "number" && Number.isFinite(count) && count >= 1 ? Math.trunc(count) : 1;
    out[skillFindingSeverity(code as SkillFindingCode)] += n;
  };
  if (Array.isArray(scan)) for (const item of scan) add(item);
  else if (scan && typeof scan === "object") {
    const s = scan as { block?: unknown; warn?: unknown; findings?: unknown };
    if (Array.isArray(s.findings)) for (const item of s.findings) add(item);
    else {
      if (typeof s.block === "number" && s.block > 0) out.block = Math.trunc(s.block);
      if (typeof s.warn === "number" && s.warn > 0) out.warn = Math.trunc(s.warn);
    }
  }
  return out;
}

/** Whether the viewer maintains the skill: the readable-set answer first, then `isSkillMaintainer` (D-05). */
export async function maintains(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  b: SkillBase,
): Promise<boolean> {
  if (b.access === "owner" || b.access === "maintainer" || b.access === "editor") return true;
  if (b.scope === "personal") return false;
  return isSkillMaintainer(tx, perms, { skillId: b.id, userId: viewerId });
}

type VersionDb = { id: string; seq: number; semver: string; outside_content: boolean; scan: unknown };

/** The page's rows, whole: stable version facts, owners, share counts, maintainer flags and the viewer's state. */
export async function rowViews(
  tx: Tx,
  perms: PermissionService,
  f: ViewerFacts,
  bases: readonly SkillBase[],
): Promise<SkillRowView[]> {
  if (bases.length === 0) return [];
  const versionIds = bases.flatMap((b) => (b.stableVersionId ? [b.stableVersionId] : []));
  const versions = new Map<string, VersionDb>();
  if (versionIds.length > 0) {
    const res = await tx.execute(sql`
      select id, seq, semver, outside_content, scan from app.skill_versions where id = any(${uuidArray(versionIds)})`);
    for (const v of res.rows as VersionDb[]) versions.set(v.id, v);
  }
  const owners = new Map<string, string>();
  // A catalog skill has no owner (07.45 D-07): it is left out of the name lookup and shows the publisher OCW.
  const ownerIds = [...new Set(bases.flatMap((b) => (b.ownerUserId ? [b.ownerUserId] : [])))];
  const ownerRes = await tx.execute(sql`
    select user_id, display_name from app.org_members where user_id = any(${uuidArray(ownerIds)})`);
  for (const o of ownerRes.rows as { user_id: string; display_name: string }[])
    owners.set(o.user_id, o.display_name);

  const maintainer = new Map<string, boolean>();
  for (const b of bases) maintainer.set(b.id, await maintains(tx, perms, f.viewerId, b));
  const sharedIds = bases.filter((b) => b.scope === "personal" && maintainer.get(b.id)).map((b) => b.id);
  const shareCounts = new Map<string, number>();
  if (sharedIds.length > 0) {
    const res = await tx.execute(sql`
      select skill_id, count(*)::int as n from app.skill_shares where skill_id = any(${uuidArray(sharedIds)})
       group by skill_id`);
    for (const r of res.rows as { skill_id: string; n: number }[]) shareCounts.set(r.skill_id, Number(r.n));
  }

  return bases.map((b) => {
    const isMaintainer = maintainer.get(b.id) ?? false;
    const v = b.stableVersionId ? versions.get(b.stableVersionId) : undefined;
    const offer = f.offers.get(b.id);
    const shared = shareCounts.get(b.id);
    const row: SkillRowView = {
      id: b.id,
      name: b.name,
      title: b.title,
      description: clip(b.description, STORE_SKILL_LIMITS.listingDescription),
      scope: scopeOf(b),
      owner: b.ownerUserId ? { id: b.ownerUserId, name: personName(owners.get(b.ownerUserId)) } : null,
      viewer: viewerStateOf(b, f, isMaintainer),
      stable: v
        ? {
            seq: Number(v.seq),
            version: v.semver,
            outsideContent: v.outside_content,
            warnings: isMaintainer ? scanCounts(v.scan).warn : 0,
          }
        : null,
      archived: b.state === "archived",
    };
    if (shared !== undefined && shared > 0) row.sharedCount = shared;
    if (offer) row.offer = offer;
    return row;
  });
}

/** The listed built-in skills (`about-ocw`, `ocw-memory`), never an internal one (D-62). */
export function builtinRows(system: SystemSkills, q?: string): SkillRowView[] {
  const term = q?.trim().slice(0, 100).toLowerCase() ?? "";
  return system
    .listed()
    .filter((s) => !term || s.name.toLowerCase().includes(term) || s.description.toLowerCase().includes(term))
    .map((s) => ({
      id: null,
      name: s.name,
      title: builtinTitle(s.name),
      description: clip(s.description, STORE_SKILL_LIMITS.listingDescription),
      scope: { kind: "builtin" },
      owner: null,
      viewer: { state: "builtin", channel: "stable", maintainer: false, canInstall: false },
      stable: null,
      archived: false,
    }));
}

// ---------------------------------------------------------------- groups and paging

/** One sortable entry of a group: ascending `sort`, then the id (the keyset). */
interface Entry {
  sort: (number | string)[];
  id: string;
  base?: SkillBase;
  builtin?: SkillRowView;
}

interface GroupPlan {
  key: string;
  label: string;
  unit?: { id: string; kind: "department" | "team" | "project" };
  entries: Entry[];
}

/** The opaque per-group cursor: the group, the last row's sort key and its id (the notice cursor's shape). */
const ListCursor = z.strictObject({
  g: z.string().min(1).max(80),
  k: z
    .array(z.union([z.number(), z.string().max(200)]))
    .min(1)
    .max(4),
  id: z.string().regex(UUID),
});
type ListCursor = z.infer<typeof ListCursor>;
const encodeCursor = (c: ListCursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
const invalidCursor = () => badRequest("Invalid cursor", "invalid_cursor");

function decodeCursor(raw: string): ListCursor {
  try {
    return ListCursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw invalidCursor();
  }
}

/** Which groups a tab pages (Team: any `unit:<uuid>`; the Built in group is never paged). */
function tabOwnsGroup(tab: SkillListTab, key: string): boolean {
  switch (tab) {
    case "mine":
      return key === "yours" || key === "in_use";
    case "shared":
      return key === "offers" || key === "shared";
    case "team":
      return key.startsWith("unit:") && isUuid(key.slice(5));
    case "company":
      return key === "company";
    case "explore":
      return key === "available";
  }
}

function compareKeys(
  a: readonly (number | string)[],
  aId: string,
  b: readonly (number | string)[],
  bId: string,
) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number | string;
    const y = b[i] as number | string;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return aId === bId ? 0 : aId < bId ? -1 : 1;
}

const byTitle = (b: SkillBase) => b.title.toLowerCase();

/** A tab's groups in UI-SPEC § 1.3 order, each sorted (rows not yet sliced or enriched). */
async function planGroups(
  tx: Tx,
  system: SystemSkills,
  f: ViewerFacts,
  tab: SkillListTab,
  q: string | undefined,
): Promise<GroupPlan[]> {
  const viewer = f.viewerId;
  const required = (b: SkillBase) => (f.effective.get(b.id)?.mandatory ? 0 : 1);
  const entry = (b: SkillBase, sort: (number | string)[]): Entry => ({ sort, id: b.id, base: b });
  const sorted = (entries: Entry[]) => entries.sort((a, b) => compareKeys(a.sort, a.id, b.sort, b.id));

  if (tab === "mine") {
    const inUseIds = new Set([...f.effective.keys(), ...f.installs.keys()]);
    const rows = await readableSkills(
      tx,
      viewer,
      sql`(s.scope = 'personal' and a.access in ('owner', 'editor')) or s.id = any(${uuidArray(inUseIds)})`,
      q,
    );
    const yours = rows.filter(
      (b) => b.scope === "personal" && (b.access === "owner" || b.access === "editor"),
    );
    const yoursIds = new Set(yours.map((b) => b.id));
    const inUse = rows.filter((b) => !yoursIds.has(b.id));
    const builtins = builtinRows(system, q).map((row, i) => ({ sort: [2, i], id: "", builtin: row }));
    return [
      { key: "yours", label: "Yours", entries: sorted(yours.map((b) => entry(b, [-b.updatedAt]))) },
      {
        key: "in_use",
        label: "In use",
        entries: [
          ...sorted(
            inUse.map((b) =>
              entry(b, [required(b), -(f.lastUse.get(b.id) ?? 0), -(f.installs.get(b.id)?.createdAt ?? 0)]),
            ),
          ),
          ...builtins,
        ],
      },
    ];
  }

  if (tab === "shared") {
    const offered = [...f.offers.keys()];
    const rows = await readableSkills(
      tx,
      viewer,
      sql`s.scope = 'personal' and s.owner_user_id <> ${viewer}::uuid
          and (a.access in ('shared', 'editor') or s.id = any(${uuidArray(offered)}))`,
      q,
    );
    const shareAt = await newestShareTimes(
      tx,
      viewer,
      rows.map((b) => b.id),
    );
    const at = (b: SkillBase) => {
      const offer = f.offers.get(b.id);
      return -(offer ? epochMs(offer.at) : (shareAt.get(b.id) ?? 0));
    };
    const open = rows.filter((b) => f.offers.get(b.id)?.state === "offered");
    const rest = rows.filter((b) => f.offers.get(b.id)?.state !== "offered");
    return [
      { key: "offers", label: "Offers", entries: sorted(open.map((b) => entry(b, [at(b)]))) },
      { key: "shared", label: "Shared with you", entries: sorted(rest.map((b) => entry(b, [at(b)]))) },
    ];
  }

  if (tab === "team") {
    const rows = await readableSkills(
      tx,
      viewer,
      sql`s.state = 'active' and (
            (s.scope = 'unit' and s.scope_unit_id in (
               select x.unit_id from app.unit_memberships um
                 join app.org_units ou on ou.organization_id = um.organization_id and ou.id = um.unit_id
                                      and ou.kind <> 'project'
                cross join lateral unnest(ou.path) as x(unit_id)
                where um.user_id = ${viewer}::uuid))
            or (s.scope = 'project'
                and app.work_project_access(s.scope_unit_id, ${viewer}::uuid) in ('lead', 'member', 'team')))`,
      q,
    );
    const groups = new Map<string, { unit: SkillBase; rows: SkillBase[] }>();
    for (const b of rows) {
      if (!b.scopeUnitId) continue;
      const g = groups.get(b.scopeUnitId) ?? { unit: b, rows: [] };
      g.rows.push(b);
      groups.set(b.scopeUnitId, g);
    }
    const order = (u: SkillBase) => [
      u.scope === "project" ? 1 : 0,
      u.unitDepth,
      (u.unitName ?? "").toLowerCase(),
    ];
    return [...groups.entries()]
      .sort(([aId, a], [bId, b]) => compareKeys(order(a.unit), aId, order(b.unit), bId))
      .map(([unitId, g]) => ({
        key: `unit:${unitId}`,
        label: clip(g.unit.unitName?.trim() || (g.unit.scope === "project" ? "Project" : "Team"), 120),
        unit: { id: unitId, kind: g.unit.unitKind ?? (g.unit.scope === "project" ? "project" : "team") },
        entries: sorted(g.rows.map((b) => entry(b, [required(b), byTitle(b)]))),
      }));
  }

  if (tab === "company") {
    // 07.45 (D-18): catalog rows are listed through Packs and pack pages, never here.
    const rows = await readableSkills(
      tx,
      viewer,
      sql`s.state = 'active' and s.scope = 'org' and s.catalog_key is null`,
      q,
    );
    return [
      {
        key: "company",
        label: "Company",
        entries: sorted(rows.map((b) => entry(b, [required(b), byTitle(b)]))),
      },
    ];
  }

  // Explore: readable, active, not effective for her and not installed by her, not her own personal skills. 07.45
  // (D-18): catalog rows are listed through the Packs group and pack pages, never in these groups.
  const taken = new Set([...f.effective.keys(), ...f.installs.keys()]);
  const rows = await readableSkills(
    tx,
    viewer,
    sql`s.state = 'active' and s.catalog_key is null
        and not (s.scope = 'personal' and a.access in ('owner', 'editor'))
        and not (s.id = any(${uuidArray(taken)}))`,
    q,
  );
  return [
    { key: "available", label: "Available to you", entries: sorted(rows.map((b) => entry(b, [byTitle(b)]))) },
    {
      key: "builtin",
      label: "Built in",
      entries: builtinRows(system, q).map((row, i) => ({ sort: [i], id: "", builtin: row })),
    },
  ];
}

/** The newest share of each skill that reaches the viewer (to her, or to a unit on her membership paths). */
async function newestShareTimes(
  tx: Tx,
  viewerId: string,
  skillIds: readonly string[],
): Promise<Map<string, number>> {
  if (skillIds.length === 0) return new Map();
  const res = await tx.execute(sql`
    select sh.skill_id, max(sh.created_at) as at
      from app.skill_shares sh
     where sh.skill_id = any(${uuidArray(skillIds)})
       and (sh.grantee_user_id = ${viewerId}::uuid
            or sh.grantee_unit_id in (
              select x.unit_id from app.unit_memberships um
                join app.org_units ou on ou.organization_id = um.organization_id and ou.id = um.unit_id
               cross join lateral unnest(case when ou.kind = 'project' then array[ou.id] else ou.path end)
                     as x(unit_id)
               where um.user_id = ${viewerId}::uuid))
     group by sh.skill_id`);
  return new Map((res.rows as { skill_id: string; at: unknown }[]).map((r) => [r.skill_id, epochMs(r.at)]));
}

/**
 * `GET /skills?tab=&q=&cursor=` (UI-SPEC R3, § 1.3): the tab's groups, 50 rows each with an opaque cursor while more
 * remain. With a cursor, only that group's next page; a cursor of another tab is 400 `invalid_cursor`.
 */
export async function listSkills(
  tx: Tx,
  deps: { perms: PermissionService; system: SystemSkills },
  p: { viewerId: string; tab: SkillListTab; q?: string | undefined; cursor?: string | undefined },
): Promise<SkillListResponse> {
  const cursor = p.cursor ? decodeCursor(p.cursor) : null;
  if (cursor && !tabOwnsGroup(p.tab, cursor.g)) throw invalidCursor();

  const facts = await loadViewerFacts(tx, p.viewerId);
  const plans = await planGroups(tx, deps.system, facts, p.tab, p.q);
  const chosen = cursor ? plans.filter((g) => g.key === cursor.g) : plans;

  const groups: SkillListGroup[] = [];
  for (const plan of chosen) {
    const after = cursor
      ? plan.entries.filter((e) => compareKeys(e.sort, e.id, cursor.k, cursor.id) > 0)
      : plan.entries;
    const page = after.slice(0, SKILL_GROUP_PAGE);
    const more = after.length > page.length;
    const views = await rowViews(
      tx,
      deps.perms,
      facts,
      page.flatMap((e) => (e.base ? [e.base] : [])),
    );
    const byId = new Map(views.map((v) => [v.id, v]));
    const rows = page.flatMap((e) => {
      if (e.builtin) return [e.builtin];
      const view = e.base ? byId.get(e.base.id) : undefined;
      return view ? [view] : [];
    });
    const last = page.at(-1);
    const group: SkillListGroup = {
      key: plan.key,
      label: plan.label,
      ...(plan.unit ? { unit: plan.unit } : {}),
      rows,
    };
    if (more && last && isUuid(last.id))
      group.cursor = encodeCursor({ g: plan.key, k: last.sort, id: last.id });
    groups.push(group);
  }
  return { tab: p.tab, groups };
}

/** The viewer's state on one skill she reads (the install acts answer it, so the web updates in place). */
export async function rowViewerFor(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  skillId: string,
): Promise<SkillRowViewer | null> {
  const [base] = await readableSkills(tx, viewerId, sql`s.id = ${skillId}::uuid`);
  if (!base) return null;
  const facts = await loadViewerFacts(tx, viewerId);
  return viewerStateOf(base, facts, await maintains(tx, perms, viewerId, base));
}
