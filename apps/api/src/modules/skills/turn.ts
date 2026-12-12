import { TURN_SKILLS_LISTED_MAX, type TurnSkillSummary } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import {
  type EffectiveSkill,
  effectiveSkillsForAgent,
  effectiveSkillsForUser,
  listableSkillDescriptions,
  readableSkillIdsNamed,
  skillsForAudience,
  skillVersionTrust,
} from "./access";
import { systemSkills } from "./index";
import { INTERNAL_SKILL_NAMES } from "./loader";

/**
 * Phase 07.27 (D-21, D-22, D-48; SKL-05): what a bot's turn lists and reads. A turn's skills are OCW's listed system
 * skills, then the turn subject's effective store skills: a personal agent's are its owner's (`effective_skills`), a
 * team bot's its own (`agent_effective_skills`: the company's and its units' mandatory skills and its installs). Only
 * skills every reader of the conversation may read are kept (the audience rule, `skills_for_audience`; the caller
 * computes the audience, so this module never imports the Agent Channel); same-name losers (`hiddenBy`) are dropped.
 * Everything here goes through the 07.27-06 helpers, in the caller's transaction.
 */

/** The conversation's readers as the Agent Channel computes them (`conversationAudience`). */
export interface TurnSkillAudience {
  userIds: readonly string[];
  unbounded: boolean;
}

export interface TurnSkillSubject {
  agentId: string;
  /** The owner of a personal agent (its skills are hers, D-22); null for a team bot. */
  personalOwnerId: string | null;
  /** The person the turn answers (the mention's author); a description they wrote is listed as written. */
  askerUserId: string | null;
  audience: TurnSkillAudience;
}

/**
 * Security review (D-48): what a listed store skill says instead of a description nobody reviewed and the asker did not
 * write (another person's shared skill, an unreviewed outside-content version). Reading the skill still taints.
 */
export const UNREVIEWED_SKILL_DESCRIPTION =
  "Shared by another person and not reviewed. Read it before relying on it.";

const DESCRIPTION_MAX = 300;

/** System skill names (listed and internal): a store skill never answers to one (drafts refuse them, D-22). */
const reservedNames = (listed: readonly { name: string }[]): ReadonlySet<string> =>
  new Set<string>([...listed.map((s) => s.name), ...INTERNAL_SKILL_NAMES]);

/** The subject's effective store skills the whole audience may read, winners only, mandatory first then by name. */
async function storeSkillsForTurn(
  tx: Tx,
  p: TurnSkillSubject,
  reserved: ReadonlySet<string>,
): Promise<EffectiveSkill[]> {
  const effective = p.personalOwnerId
    ? await effectiveSkillsForUser(tx, { userId: p.personalOwnerId })
    : await effectiveSkillsForAgent(tx, p.agentId);
  const winners = effective.filter((e) => e.hiddenBy === null && !reserved.has(e.name));
  const kept = await skillsForAudience(tx, {
    skillIds: winners.map((e) => e.skillId),
    userIds: p.audience.userIds,
    unbounded: p.audience.unbounded,
  });
  return winners.filter((e) => kept.has(e.skillId));
}

/**
 * D-22: the turn's `available_skills`: the listed system skills first, then the subject's store skills (mandatory ones
 * marked `required`), descriptions cut to 300 characters, at most `TURN_SKILLS_LISTED_MAX`; the rest are only counted
 * (`moreInstalled`, absent when 0). The remaining order rules (recently used first) are 07.27-29's.
 */
export async function skillListingForTurn(
  tx: Tx,
  p: TurnSkillSubject,
): Promise<{ skills: TurnSkillSummary[]; moreInstalled: number }> {
  const system = (await systemSkills()).listed();
  const reserved = reservedNames(system);
  const store = await storeSkillsForTurn(tx, p, reserved);
  const listable = await listableSkillDescriptions(tx, {
    versionIds: store.map((e) => e.versionId),
    userId: p.askerUserId,
  });
  const all: TurnSkillSummary[] = [
    ...system.map((s) => ({ name: s.name, description: s.description.slice(0, DESCRIPTION_MAX) })),
    ...store.map((e) => ({
      name: e.name,
      description: listable.has(e.versionId)
        ? (e.description.trim() || e.title).slice(0, DESCRIPTION_MAX)
        : UNREVIEWED_SKILL_DESCRIPTION,
      ...(e.mandatory ? { required: true } : {}),
    })),
  ];
  return {
    skills: all.slice(0, TURN_SKILLS_LISTED_MAX),
    moreInstalled: Math.max(0, all.length - TURN_SKILLS_LISTED_MAX),
  };
}

/**
 * What a skill name means on a turn: a system skill, a store skill's version (and whether its text is trusted), a store
 * skill the turn's human may read that the conversation's audience refuses (`audience`), or none.
 */
export type TurnSkillResolution =
  | { kind: "system" }
  | { kind: "audience" }
  | {
      kind: "store";
      skillId: string;
      versionId: string;
      /** The version's `manifest_sha256`, the read's `version`. */
      manifestSha256: string;
      untrusted: boolean;
    }
  | null;

/**
 * D-21, D-22, D-48: resolves `name` for a turn, system → mandatory → installed (the effective set is ordered mandatory
 * first; a store skill never takes a system skill's name). A store version is trusted (`untrusted: false`) only when the
 * asker authored it and every version before it, and none came from outside content; otherwise its text is untrusted and
 * reading it taints the turn.
 *
 * 07.27-29 (D-21): a name that is not one of the subject's effective skills every reader may read resolves to
 * `{ kind: "audience" }` only when a skill of that name is one the turn's human reads (`app.skill_access`, decided in
 * SQL over the rows the transaction may see) and the conversation's audience refuses it (the read answers
 * `skill_audience_too_wide`); anything else, a skill the human may not read included, is null (`skill_not_found`), so
 * the refusal never confirms a skill the human could not see.
 */
export async function resolveSkillForTurn(
  tx: Tx,
  p: TurnSkillSubject & { name: string; askerUserId: string },
): Promise<TurnSkillResolution> {
  const system = (await systemSkills()).listed();
  if (system.some((s) => s.name === p.name)) return { kind: "system" };
  const reserved = reservedNames(system);
  if (reserved.has(p.name)) return null;
  const hit = (await storeSkillsForTurn(tx, p, reserved)).find((e) => e.name === p.name);
  if (!hit) {
    const named = await readableSkillIdsNamed(tx, { name: p.name, userId: p.askerUserId });
    if (named.length === 0) return null;
    const kept = await skillsForAudience(tx, {
      skillIds: named,
      userIds: p.audience.userIds,
      unbounded: p.audience.unbounded,
    });
    return named.some((id) => !kept.has(id)) ? { kind: "audience" } : null;
  }
  const trust = await skillVersionTrust(tx, { versionId: hit.versionId, userId: p.askerUserId });
  if (!trust) return null;
  return {
    kind: "store",
    skillId: hit.skillId,
    versionId: hit.versionId,
    manifestSha256: trust.manifestSha256,
    untrusted: !trust.trusted,
  };
}
