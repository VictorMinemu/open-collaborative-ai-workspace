import {
  composeNoticeTitle,
  EventTypes,
  type ShareSkillRequest,
  type SkillGrantLevel,
  type SkillGrantView,
  type SkillOfferState,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { PermissionService } from "../organization";
import { isSkillMaintainer, type SkillAccess, skillAccess } from "./access";
import { installSkillFor, uninstallSkillFor } from "./installs";
import { assertNotCatalog } from "./read-only";

/**
 * Phase 07.27-12 (D-08, D-18, D-29, D-35, D-36, D-37, D-46; UI-SPEC § 4): sharing a personal skill with people and
 * teams, with an offer. Every act runs in the actor's own tenant transaction, reads the skill only through the readable
 * set (`app.skill_access`) and RLS, and is audited with ids, the closed grantee kind and the level only (never a title,
 * a name or a description).
 *
 * - A person grant writes that person's offer (`skill_share_offers`, one per skill and person, ever: a Reject stays),
 *   one `skill.offered` notice (dedupe key `skill.offered:<skillId>`) and a `skill_offer.updated` frame on their own
 *   `user:` stream.
 * - A team grant sends `skill_offer.fanout { organizationId, shareId }`; the job offers it to each current member
 *   (`share-jobs.ts`). People who join later read it in Shared with me with no notice.
 * - Unsharing deletes the grant, then removes the skill (its offer and the person's own install) from everyone who no
 *   longer reads it. A Rejected offer is kept, so a later share never offers it again.
 */

export interface ShareDeps {
  core: Core;
  perms: PermissionService;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** A `skill.offered` body: the skill's description, plain, at most this many characters (UI-SPEC § 13). */
const OFFER_BODY_MAX = 300;

const notFound = () => new HttpError(404, "skill_not_found", "Skill not found");
const invalid = (message: string) => new HttpError(400, "skill_invalid", message);
const notMaintainer = () =>
  new HttpError(403, "skill_not_maintainer", "Only the people who maintain this skill can do this");

/** A `uuid[]` literal of ids; anything that is not a uuid is a programming error, never a query. */
function uuidArray(ids: readonly string[]): SQL {
  for (const id of ids) if (!UUID.test(id)) throw new Error("skills: not a uuid");
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

/** Characters (code points) of `s`, at most `max`. */
const clip = (s: string, max: number) => [...s].slice(0, max).join("");

/** The skill as sharing reads it (RLS applies: a personal skill is visible only to its readers). */
export interface ShareableSkill {
  id: string;
  ownerUserId: string;
  /** 07.45: set for a built-in catalog skill, which is never shared or unshared (D-14). */
  catalogKey: string | null;
  scope: string;
  state: string;
  title: string;
  description: string;
  /** Its stable version came from outside content and nobody marked it as reviewed yet (D-29). */
  flagged: boolean;
}

async function loadSkill(tx: Tx, skillId: string): Promise<ShareableSkill | null> {
  const res = await tx.execute(sql`
    select s.id, s.owner_user_id, s.catalog_key, s.scope, s.state, s.title, s.description,
           coalesce(v.outside_content and v.reviewed_at is null, false) as flagged
      from app.skills s
      left join app.skill_versions v on v.id = s.stable_version_id and v.skill_id = s.id
     where s.id = ${skillId}::uuid`);
  const r = res.rows[0] as
    | {
        id: string;
        owner_user_id: string;
        catalog_key: string | null;
        scope: string;
        state: string;
        title: string;
        description: string;
        flagged: boolean;
      }
    | undefined;
  if (!r) return null;
  return {
    id: r.id,
    ownerUserId: r.owner_user_id,
    catalogKey: r.catalog_key,
    scope: r.scope,
    state: r.state,
    title: r.title,
    description: r.description,
    flagged: r.flagged,
  };
}

/** The skill as `userId` reads it, with how they reach it; `skill_not_found` otherwise (one answer, no existence leak). */
async function readable(
  tx: Tx,
  skillId: string,
  userId: string,
): Promise<{ skill: ShareableSkill; access: SkillAccess }> {
  if (!UUID.test(skillId)) throw notFound();
  const access = await skillAccess(tx, { skillId, userId });
  if (!access) throw notFound();
  const skill = await loadSkill(tx, skillId);
  if (!skill) throw notFound();
  return { skill, access };
}

/**
 * A personal skill the actor maintains (its owner or an `edit` grantee), else the refusal. `write`: a change of its
 * grants, refused first for a built-in catalog skill (07.45, D-14: 409 `skill_catalog_read_only`).
 */
async function maintained(deps: ShareDeps, tx: Tx, skillId: string, actorUserId: string, write: boolean) {
  const found = await readable(tx, skillId, actorUserId);
  if (write) assertNotCatalog(found.skill);
  if (!(await isSkillMaintainer(tx, deps.perms, { skillId, userId: actorUserId }))) throw notMaintainer();
  return found;
}

/** Serialises the grants of one skill (the cap and the grantee rows) for the rest of the transaction. */
async function lockShares(tx: Tx, skillId: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const key = `skill_shares:${organizationId}:${skillId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Display names of members of this organization (RLS), by user id. */
async function memberNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const res = await tx.execute(
    sql`select user_id, display_name from app.org_members where user_id = any(${uuidArray(ids)})`,
  );
  return new Map(
    (res.rows as { user_id: string; display_name: string }[]).map((r) => [
      r.user_id,
      clip(r.display_name, 200),
    ]),
  );
}

// ---------------------------------------------------------------- offers

/**
 * Offers `skillId` to `userId` (D-18): one offer row per skill and person, ever (an existing row, a Rejected one
 * included, is kept as it is and nothing is sent). A new row is `installed` when the person already installed the skill
 * (nothing to offer), else `offered`, with one `skill.offered` notice; either way a `skill_offer.updated` frame goes to
 * their own stream. Answers whether a row was written. Used by a person grant and by the team fan-out job.
 */
export async function offerSkillTo(
  tx: Tx,
  core: Core,
  p: {
    skillId: string;
    userId: string;
    shareId: string | null;
    offeredBy: string;
    title: string;
    description: string;
    offeredByName: string;
  },
): Promise<boolean> {
  const { organizationId } = tenantOf(tx);
  const res = await tx.execute(sql`
    insert into app.skill_share_offers (organization_id, skill_id, user_id, share_id, state, offered_by, decided_at)
    select ${organizationId}::uuid, ${p.skillId}::uuid, ${p.userId}::uuid, ${p.shareId}::uuid, x.state,
           ${p.offeredBy}::uuid, case when x.state = 'installed' then now() end
      from (select case when exists (
                     select 1 from app.skill_installs i
                      where i.skill_id = ${p.skillId}::uuid and i.subject = 'user'
                        and i.subject_id = ${p.userId}::uuid)
                   then 'installed' else 'offered' end as state) x
    on conflict (skill_id, user_id) do nothing
    returning state`);
  const row = res.rows[0] as { state: string } | undefined;
  if (!row) return false;
  if (row.state === "offered") {
    const writer = core.notices ?? createNoticeWriter(core);
    const body = clip(p.description.trim(), OFFER_BODY_MAX);
    await writer.write(tx, {
      userId: p.userId,
      kind: "skill.offered",
      title: composeNoticeTitle("skill.offered", { person: p.offeredByName, title: p.title }),
      body: body.length > 0 ? body : null,
      link: { kind: "skill", skillId: p.skillId },
      dedupeKey: `skill.offered:${p.skillId}`,
    });
  }
  await core.realtime.appendEvent(tx, `user:${p.userId}`, EventTypes.skillOfferUpdated, {
    skillId: p.skillId,
  });
  return true;
}

/**
 * Install or Reject from an offer (D-18, D-46): the recipient acts on a skill she reads through a share. Install puts it
 * in her own installs (`installSkillFor`, audited `skill.installed`; a second tap changes nothing); Reject is remembered
 * (audited `skill.offer_rejected`), never deletes her notice, and never removes an install. A skill she does not read
 * through a share (unknown, foreign, unshared, or reached otherwise) answers `skill_not_found`.
 */
export async function decideSkillOffer(
  tx: Tx,
  core: Core,
  p: { skillId: string; userId: string; outcome: "install" | "reject" },
): Promise<{ skillId: string; state: SkillOfferState }> {
  const { skill, access } = await readable(tx, p.skillId, p.userId);
  if (access !== "shared" && access !== "editor") throw notFound();
  const { organizationId } = tenantOf(tx);
  const current = await tx.execute(sql`
    select id, state from app.skill_share_offers
     where skill_id = ${p.skillId}::uuid and user_id = ${p.userId}::uuid for update`);
  let offer = current.rows[0] as { id: string; state: SkillOfferState } | undefined;
  if (!offer) {
    // Reached through a team she joined after the share (no offer was sent): the act creates her offer row.
    const res = await tx.execute(sql`
      insert into app.skill_share_offers (organization_id, skill_id, user_id, share_id, state, offered_by)
      values (${organizationId}::uuid, ${p.skillId}::uuid, ${p.userId}::uuid, null, 'offered',
              ${skill.ownerUserId}::uuid)
      on conflict (skill_id, user_id) do nothing
      returning id, state`);
    offer = res.rows[0] as { id: string; state: SkillOfferState } | undefined;
    if (!offer) throw new Error("skill offer insert returned no row");
  }

  if (p.outcome === "install") {
    const own = await tx.execute(sql`
      select 1 from app.skill_installs
       where skill_id = ${p.skillId}::uuid and subject = 'user' and subject_id = ${p.userId}::uuid`);
    if (own.rows.length === 0) {
      await installSkillFor(tx, core, {
        skillId: p.skillId,
        subject: "user",
        subjectId: p.userId,
        actorUserId: p.userId,
      });
    }
    if (offer.state !== "installed") {
      await tx.execute(sql`
        update app.skill_share_offers set state = 'installed', decided_at = now() where id = ${offer.id}::uuid`);
      await core.realtime.appendEvent(tx, `user:${p.userId}`, EventTypes.skillOfferUpdated, {
        skillId: p.skillId,
      });
    }
    return { skillId: p.skillId, state: "installed" };
  }

  // Reject: only an open offer changes; an installed skill stays installed (Uninstall is the way out of it).
  if (offer.state === "offered") {
    await tx.execute(sql`
      update app.skill_share_offers set state = 'rejected', decided_at = now() where id = ${offer.id}::uuid`);
    await core.audit.record(tx, {
      action: "skill.offer_rejected",
      resourceType: "skill",
      resourceId: p.skillId,
      actorKind: "user",
      actorId: p.userId,
      userId: p.userId,
      metadata: { skillId: p.skillId, offerId: offer.id },
    });
    await core.realtime.appendEvent(tx, `user:${p.userId}`, EventTypes.skillOfferUpdated, {
      skillId: p.skillId,
    });
    return { skillId: p.skillId, state: "rejected" };
  }
  return { skillId: p.skillId, state: offer.state };
}

// ---------------------------------------------------------------- grants

type GrantRow = {
  id: string;
  grantee_user_id: string | null;
  grantee_unit_id: string | null;
  access: string;
  created_at: string | Date;
  display_name: string | null;
  offer_state: string | null;
  unit_name: string | null;
  unit_kind: string | null;
  members: number | null;
  installed: number | null;
};

const iso = (v: string | Date) => new Date(v).toISOString();
const levelOf = (v: string): SkillGrantLevel => (v === "edit" ? "edit" : "use");
const OFFER_STATES: ReadonlySet<string> = new Set<SkillOfferState>(["offered", "installed", "rejected"]);
const UNIT_KINDS: ReadonlySet<string> = new Set(["department", "team", "project"]);

/**
 * The grants of a skill as its maintainers see them: a person with the state of their offer, a unit with its members
 * (the people the grant reaches, as `app.skill_access` reaches them) and how many of them installed it.
 */
async function grantViews(tx: Tx, skillId: string, grantId?: string): Promise<SkillGrantView[]> {
  const res = await tx.execute(sql`
    select sh.id, sh.grantee_user_id, sh.grantee_unit_id, sh.access, sh.created_at,
           om.display_name, o.state as offer_state, u.name as unit_name, u.kind as unit_kind,
           c.members, c.installed
      from app.skill_shares sh
      left join app.org_members om on om.user_id = sh.grantee_user_id
      left join app.skill_share_offers o on o.skill_id = sh.skill_id and o.user_id = sh.grantee_user_id
      left join app.org_units u on u.id = sh.grantee_unit_id
      left join lateral (
        select count(distinct r.user_id)::int as members,
               (count(distinct r.user_id) filter (where exists (
                  select 1 from app.skill_installs i
                   where i.skill_id = sh.skill_id and i.subject = 'user' and i.subject_id = r.user_id)))::int
                 as installed
          from (select um.user_id
                  from app.unit_memberships um
                  join app.org_units ou on ou.id = um.unit_id
                  join app.org_members m on m.user_id = um.user_id and m.deactivated_at is null
                 where sh.grantee_unit_id is not null
                   and ((ou.kind <> 'project' and sh.grantee_unit_id = any (ou.path))
                        or (ou.kind = 'project' and um.unit_id = sh.grantee_unit_id))) r
      ) c on sh.grantee_unit_id is not null
     where sh.skill_id = ${skillId}::uuid
       and (${grantId ?? null}::uuid is null or sh.id = ${grantId ?? null}::uuid)
     order by sh.created_at, sh.id`);
  const out: SkillGrantView[] = [];
  for (const r of res.rows as GrantRow[]) {
    if (r.grantee_user_id) {
      out.push({
        id: r.id,
        kind: "user",
        grantee: { id: r.grantee_user_id, name: clip(r.display_name ?? "", 200) || "Someone" },
        level: levelOf(r.access),
        offer:
          r.offer_state !== null && OFFER_STATES.has(r.offer_state)
            ? (r.offer_state as SkillOfferState)
            : null,
        createdAt: iso(r.created_at),
      });
    } else if (r.grantee_unit_id && r.unit_name !== null && r.unit_kind && UNIT_KINDS.has(r.unit_kind)) {
      out.push({
        id: r.id,
        kind: "unit",
        grantee: {
          id: r.grantee_unit_id,
          name: clip(r.unit_name, 200),
          unitKind: r.unit_kind as "department" | "team" | "project",
        },
        level: levelOf(r.access),
        members: r.members ?? 0,
        installed: r.installed ?? 0,
        createdAt: iso(r.created_at),
      });
    }
  }
  return out;
}

/** `GET /skills/:id/grants` (UI-SPEC § 2.10, R8): maintainers only (a reader who is not one: `skill_not_maintainer`). */
export async function listSkillGrants(
  deps: ShareDeps,
  tx: Tx,
  p: { skillId: string; actorUserId: string },
): Promise<SkillGrantView[]> {
  const { skill } = await maintained(deps, tx, p.skillId, p.actorUserId, false);
  if (skill.scope !== "personal") return [];
  return grantViews(tx, p.skillId);
}

/**
 * Shares a personal skill (D-18): the actor must read it (else `skill_not_found`) and maintain it (owner or `edit`
 * grantee, else `skill_not_maintainer`); only a personal, active skill whose stable version is not flagged outside
 * content is shared (`skill_invalid`, `skill_archived`, `skill_outside_content`). Each grantee is an active member or a
 * unit of this organization other than the owner (else `skill_invalid`, never echoing the id); a grantee already there
 * is not a new one (use PATCH for its level). At most `shareGrantees` grantees in all (a team counts once, else
 * `skill_share_cap`). Answers every grant of the skill.
 */
export async function shareSkill(
  deps: ShareDeps,
  tx: Tx,
  p: { skillId: string; actorUserId: string; grants: ShareSkillRequest["grants"] },
): Promise<SkillGrantView[]> {
  const { core } = deps;
  const { skill } = await maintained(deps, tx, p.skillId, p.actorUserId, true);
  if (skill.scope !== "personal") throw invalid("Only a personal skill is shared with people and teams");
  if (skill.state !== "active") throw new HttpError(409, "skill_archived", "This skill is archived");
  if (skill.flagged) {
    throw new HttpError(409, "skill_outside_content", "Mark this version as reviewed before sharing it");
  }
  await lockShares(tx, p.skillId);

  const userIds = p.grants.filter((g) => g.kind === "user").map((g) => g.id);
  const unitIds = p.grants.filter((g) => g.kind === "unit").map((g) => g.id);
  if (userIds.includes(skill.ownerUserId)) throw invalid("A person or team is not one you can share with");
  if (userIds.length > 0) {
    const res = await tx.execute(sql`
      select count(distinct user_id)::int as n from app.org_members
       where user_id = any(${uuidArray(userIds)}) and deactivated_at is null`);
    if ((res.rows[0] as { n: number }).n !== new Set(userIds).size) {
      throw invalid("A person or team is not one you can share with");
    }
  }
  if (unitIds.length > 0) {
    const res = await tx.execute(
      sql`select count(distinct id)::int as n from app.org_units where id = any(${uuidArray(unitIds)})`,
    );
    if ((res.rows[0] as { n: number }).n !== new Set(unitIds).size) {
      throw invalid("A person or team is not one you can share with");
    }
  }

  const existing = await tx.execute(
    sql`select grantee_user_id, grantee_unit_id from app.skill_shares where skill_id = ${p.skillId}::uuid`,
  );
  const have = new Set(
    (existing.rows as { grantee_user_id: string | null; grantee_unit_id: string | null }[]).map((r) =>
      r.grantee_user_id ? `user:${r.grantee_user_id}` : `unit:${r.grantee_unit_id}`,
    ),
  );
  const fresh = p.grants.filter((g) => !have.has(`${g.kind}:${g.id}`));
  if (have.size + fresh.length > STORE_SKILL_LIMITS.shareGrantees) {
    throw new HttpError(
      409,
      "skill_share_cap",
      `You can share a skill with up to ${STORE_SKILL_LIMITS.shareGrantees} people and teams`,
    );
  }

  const { organizationId } = tenantOf(tx);
  const sharer = (await memberNames(tx, [p.actorUserId])).get(p.actorUserId) ?? "Someone";
  for (const g of fresh) {
    const res = await tx.execute(sql`
      insert into app.skill_shares (organization_id, skill_id, grantee_user_id, grantee_unit_id, access, shared_by)
      values (${organizationId}::uuid, ${p.skillId}::uuid,
              ${g.kind === "user" ? g.id : null}::uuid, ${g.kind === "unit" ? g.id : null}::uuid,
              ${g.level}, ${p.actorUserId}::uuid)
      on conflict do nothing
      returning id`);
    const shareId = (res.rows[0] as { id: string } | undefined)?.id;
    if (!shareId) continue;
    await core.audit.record(tx, {
      action: "skill.shared",
      resourceType: "skill",
      resourceId: p.skillId,
      actorKind: "user",
      actorId: p.actorUserId,
      userId: p.actorUserId,
      metadata: { skillId: p.skillId, shareId, granteeKind: g.kind, level: g.level },
    });
    if (g.kind === "user") {
      await offerSkillTo(tx, core, {
        skillId: p.skillId,
        userId: g.id,
        shareId,
        offeredBy: p.actorUserId,
        title: skill.title,
        description: skill.description,
        offeredByName: sharer,
      });
    } else {
      await core.jobs.sendInTx(
        tx,
        "skill_offer.fanout",
        { organizationId, shareId },
        { singletonKey: shareId },
      );
    }
  }
  return grantViews(tx, p.skillId);
}

/**
 * Changes a grant's level (UI-SPEC § 2.10): the owner only (an editor or any other reader: `skill_not_maintainer`).
 * Audited `skill.shared` again with the new level.
 */
export async function updateSkillGrant(
  deps: ShareDeps,
  tx: Tx,
  p: { skillId: string; grantId: string; actorUserId: string; level: SkillGrantLevel },
): Promise<SkillGrantView> {
  const { core } = deps;
  const { skill, access } = await readable(tx, p.skillId, p.actorUserId);
  assertNotCatalog(skill);
  if (access !== "owner") throw notMaintainer();
  await lockShares(tx, p.skillId);
  const res = await tx.execute(sql`
    select id, grantee_user_id, access from app.skill_shares
     where id = ${p.grantId}::uuid and skill_id = ${p.skillId}::uuid for update`);
  const row = res.rows[0] as { id: string; grantee_user_id: string | null; access: string } | undefined;
  if (!row) throw notFound();
  if (row.access !== p.level) {
    await tx.execute(sql`update app.skill_shares set access = ${p.level} where id = ${row.id}::uuid`);
    await core.audit.record(tx, {
      action: "skill.shared",
      resourceType: "skill",
      resourceId: p.skillId,
      actorKind: "user",
      actorId: p.actorUserId,
      userId: p.actorUserId,
      metadata: {
        skillId: p.skillId,
        shareId: row.id,
        granteeKind: row.grantee_user_id ? "user" : "unit",
        level: p.level,
      },
    });
    if (row.grantee_user_id) {
      await core.realtime.appendEvent(tx, `user:${row.grantee_user_id}`, EventTypes.skillUpdated, {
        skillId: p.skillId,
      });
    }
  }
  const [view] = await grantViews(tx, p.skillId, row.id);
  if (!view) throw notFound();
  return view;
}

/**
 * Stops sharing (D-18): a maintainer deletes one grant (none: `skill_not_found`), audited `skill.unshared`. Then, for
 * everyone who held an offer or their own install and no longer reads the skill: the offer goes (a Rejected one stays,
 * so a later share does not offer it again), their install is removed (`uninstallSkillFor`, audited
 * `skill.uninstalled`), and a `skill.updated` frame goes to their own stream. People who still read it another way
 * (another grant) keep it.
 */
export async function unshareSkill(
  deps: ShareDeps,
  tx: Tx,
  p: { skillId: string; grantId: string; actorUserId: string },
): Promise<void> {
  const { core } = deps;
  const { skill } = await maintained(deps, tx, p.skillId, p.actorUserId, true);
  await lockShares(tx, p.skillId);
  const holders = await tx.execute(sql`
    select user_id from app.skill_share_offers where skill_id = ${p.skillId}::uuid
    union
    select subject_id from app.skill_installs
     where skill_id = ${p.skillId}::uuid and subject = 'user' and subject_id is not null`);
  const deleted = await tx.execute(sql`
    delete from app.skill_shares where id = ${p.grantId}::uuid and skill_id = ${p.skillId}::uuid returning id`);
  if (deleted.rows.length === 0) throw notFound();
  await core.audit.record(tx, {
    action: "skill.unshared",
    resourceType: "skill",
    resourceId: p.skillId,
    actorKind: "user",
    actorId: p.actorUserId,
    userId: p.actorUserId,
    metadata: { skillId: p.skillId, shareId: p.grantId },
  });

  for (const { user_id: userId } of holders.rows as { user_id: string }[]) {
    if (userId === skill.ownerUserId) continue;
    if (await skillAccess(tx, { skillId: p.skillId, userId })) continue;
    await tx.execute(sql`
      delete from app.skill_share_offers
       where skill_id = ${p.skillId}::uuid and user_id = ${userId}::uuid and state <> 'rejected'`);
    const own = await tx.execute(sql`
      select 1 from app.skill_installs
       where skill_id = ${p.skillId}::uuid and subject = 'user' and subject_id = ${userId}::uuid`);
    if (own.rows.length > 0) {
      await uninstallSkillFor(tx, core, {
        skillId: p.skillId,
        subject: "user",
        subjectId: userId,
        actorUserId: p.actorUserId,
      });
    }
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillUpdated, { skillId: p.skillId });
  }
}

/** The display name of the person a share names as its sharer, for the fan-out's notices. */
export async function sharerName(tx: Tx, userId: string): Promise<string> {
  return (await memberNames(tx, [userId])).get(userId) ?? "Someone";
}
