import { type SkillSuggestionState, STORE_SKILL_LIMITS } from "@ocw/contracts";
import { skillSuggestionDismissals, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { catalogSkills } from "./catalog";
import { freeInstallSlots } from "./installs";
import { loadViewerFacts, readableSkills, type SkillBase, uuidArray, type ViewerFacts } from "./lists";

/**
 * Phase 07.45 (D-25, D-26; SKP-11): a person's skill suggestions as the skills module answers them, for the Agent
 * Channel's `skill_suggestion` card and plan 18's find. Everything runs in the caller's own tenant transaction as the
 * person: readability is `app.skill_access` (through `readableSkills`), the effective set is hers, and her dismissals
 * are owner-only rows (PERMISSIVE + RESTRICTIVE in post-migrate), so no one reads another person's Not now.
 *
 * A pack id is checked against the build catalog and never reaches SQL; only the catalog's own skill names do, as
 * parameters. Nothing here logs or audits a title, a description or a query: the card module writes the audits, ids
 * only.
 */

/**
 * One suggested item, as the card stores it: a skill by id or a pack by its catalog id. 07.45 WR-04: a pack item also
 * carries the catalog names the pack held when the card was posted (`skillKeys`); its state, count and install then
 * cover only those still in the pack, never a skill a later build added.
 */
export type SuggestionRef =
  | { kind: "skill"; skillId: string }
  | { kind: "pack"; packId: string; skillKeys?: readonly string[] | undefined };

/** One item's live state for its reader, with what the card shows (bounded). */
export interface SuggestionItemState {
  state: SkillSuggestionState;
  title: string;
  description: string;
  /** For a pack: how many of its skills the reader reads now. */
  skillCount?: number;
}

/** The reader's facts about the items, in the item order, and the free install slots she has. */
export interface SuggestionStates {
  items: SuggestionItemState[];
  freeSlots: number;
}

/** What the card shows of a description: one bounded line (the full text stays on the skill's page). */
const DESCRIPTION_MAX = 300;
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);
const GONE_SKILL: SuggestionItemState = { state: "gone", title: "Skill", description: "" };

/** The person's dismissed catalog skills and pack ids (her own rows only, RLS). */
export async function dismissedFor(
  tx: Tx,
  p: { userId: string },
): Promise<{ skillIds: Set<string>; packKeys: Set<string> }> {
  const rows = await tx
    .select({ skillId: skillSuggestionDismissals.skillId, packKey: skillSuggestionDismissals.packKey })
    .from(skillSuggestionDismissals)
    .where(eq(skillSuggestionDismissals.userId, p.userId));
  const skillIds = new Set<string>();
  const packKeys = new Set<string>();
  for (const r of rows) {
    if (r.skillId) skillIds.add(r.skillId);
    if (r.packKey) packKeys.add(r.packKey);
  }
  return { skillIds, packKeys };
}

/**
 * D-26: one "Not now" of the person on a skill or a pack (exactly one of the two). A repeat is a no-op (`on conflict do
 * nothing` over the two partial unique indexes); true when this call wrote the row.
 */
export async function dismissSuggestion(
  tx: Tx,
  p: { userId: string } & (
    | { skillId: string; packKey?: undefined }
    | { packKey: string; skillId?: undefined }
  ),
): Promise<boolean> {
  const { organizationId } = tenantOf(tx);
  const rows = await tx
    .insert(skillSuggestionDismissals)
    .values({
      organizationId,
      userId: p.userId,
      skillId: p.skillId ?? null,
      packKey: p.packKey ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: skillSuggestionDismissals.id });
  return rows.length > 0;
}

/** In use for her: her own install or any effective entry (installed, Required, or hidden by a same-name winner). */
const inUse = (id: string, f: ViewerFacts) => f.installs.has(id) || f.effective.has(id);

function skillState(b: SkillBase | undefined, f: ViewerFacts, dismissed: Set<string>): SuggestionItemState {
  if (!b) return GONE_SKILL;
  if (b.state !== "active") return { ...GONE_SKILL, title: clip(b.title, STORE_SKILL_LIMITS.titleMax) };
  const shown = {
    title: clip(b.title || b.name, STORE_SKILL_LIMITS.titleMax),
    description: clip(b.description, DESCRIPTION_MAX),
  };
  if (inUse(b.id, f)) return { state: "installed", ...shown };
  if (dismissed.has(b.id)) return { state: "dismissed", ...shown };
  return { state: "installable", ...shown };
}

/**
 * D-25: each item's live state for `viewerId`, in order. A skill: gone when unreadable or archived, installed when in
 * her effective set or installed by her, dismissed when she put it aside, else installable. A pack (only its rows the
 * card showed when it carries `skillKeys`, WR-04): gone when the build has no such pack or she reads none of its active
 * rows; installed when a pack install would add nothing (each row in
 * use or replaced by her own same-name skill, `installPackFor`'s rule); dismissed when she put the pack aside; else
 * installable. A dismissed pack never blocks one of its skills (D-26).
 */
export async function suggestionStates(
  tx: Tx,
  p: { viewerId: string; items: readonly SuggestionRef[] },
): Promise<SuggestionStates> {
  const facts = await loadViewerFacts(tx, p.viewerId);
  const freeSlots = freeInstallSlots({ counted: facts.installCount, rows: facts.installRowCount });
  if (p.items.length === 0) return { items: [], freeSlots };
  const dismissed = await dismissedFor(tx, { userId: p.viewerId });

  const skillIds = p.items.flatMap((i) => (i.kind === "skill" ? [i.skillId] : []));
  const skills = new Map(
    skillIds.length > 0
      ? (await readableSkills(tx, p.viewerId, sql`s.id = any(${uuidArray(skillIds)})`)).map((b) => [b.id, b])
      : [],
  );

  const catalog = p.items.some((i) => i.kind === "pack") ? await catalogSkills() : null;
  const ownNames = new Set([...facts.effective.values()].filter((e) => !e.catalog).map((e) => e.name));

  const items: SuggestionItemState[] = [];
  for (const item of p.items) {
    if (item.kind === "skill") {
      items.push(skillState(skills.get(item.skillId), facts, dismissed.skillIds));
      continue;
    }
    const pack = catalog?.pack(item.packId);
    if (!pack) {
      items.push({ state: "gone", title: "Pack", description: "" });
      continue;
    }
    const shown = item.skillKeys ? new Set(item.skillKeys) : null;
    const names = pack.skills.filter((n) => !shown || shown.has(n));
    if (names.length === 0) {
      items.push({ state: "gone", title: clip(pack.title, STORE_SKILL_LIMITS.titleMax), description: "" });
      continue;
    }
    const rows = (
      await readableSkills(
        tx,
        p.viewerId,
        sql`s.state = 'active' and s.catalog_key = any(array[${sql.join(
          names.map((n) => sql`${n}`),
          sql`, `,
        )}]::text[])`,
      )
    ).filter((b) => b.catalogKey !== null && names.includes(b.catalogKey));
    const view = {
      title: clip(pack.title, STORE_SKILL_LIMITS.titleMax),
      description: clip(pack.description, DESCRIPTION_MAX),
      skillCount: rows.length,
    };
    if (rows.length === 0) items.push({ state: "gone", ...view });
    else if (rows.every((b) => inUse(b.id, facts) || ownNames.has(b.name)))
      items.push({ state: "installed", ...view });
    else if (dismissed.packKeys.has(pack.id)) items.push({ state: "dismissed", ...view });
    else items.push({ state: "installable", ...view });
  }
  return { items, freeSlots };
}
