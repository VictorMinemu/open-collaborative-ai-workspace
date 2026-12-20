import { type Tx, tenantOf } from "@ocw/db";
import { type SQL, sql } from "drizzle-orm";

/**
 * Phase 07.27-06 (D-35): one row per use of a skill, ids, the closed surface and the time only (no name, path, prompt or
 * text). Written in the caller's own transaction, so a use is recorded only with the turn that made it; read back as the
 * 30-day counts the skill page shows (through the same RLS, so a personal skill's uses are its readers' alone).
 */

export const SKILL_USE_SURFACES = ["bot", "work_zone", "ai_chat"] as const;
export type SkillUseSurface = (typeof SKILL_USE_SURFACES)[number];

export interface SkillUse {
  skillId: string;
  versionId: string;
  surface: SkillUseSurface;
  userId: string | null;
  agentId: string | null;
  conversationId: string | null;
  workSessionId: string | null;
  messageId?: string;
  workPromptId?: string;
}

export interface SkillUsage30d {
  total: number;
  bySurface: Record<SkillUseSurface, number>;
}

/** Records one use (the organization from the transaction's tenant context, the time from the database clock). */
export async function recordSkillUse(tx: Tx, use: SkillUse): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await tx.execute(sql`
    insert into app.skill_uses
      (organization_id, skill_id, version_id, surface, user_id, agent_id, conversation_id, work_session_id,message_id,work_prompt_id,at)
    values (${organizationId}::uuid, ${use.skillId}::uuid, ${use.versionId}::uuid, ${use.surface},
            ${use.userId}::uuid, ${use.agentId}::uuid, ${use.conversationId}::uuid,
            ${use.workSessionId}::uuid,${use.messageId ?? null}::uuid,${use.workPromptId ?? null}::uuid, now())
    on conflict (organization_id,work_prompt_id,version_id) where work_prompt_id is not null do nothing`);
}

/** The skill's uses over the last 30 days, per surface (zeros for a skill the caller may not read). */
export async function skillUsage30d(tx: Tx, skillId: string): Promise<SkillUsage30d> {
  const res = await tx.execute(sql`
    select surface, count(*)::int as n from app.skill_uses
     where skill_id = ${skillId}::uuid and at > now() - interval '30 days'
     group by surface`);
  const bySurface: Record<SkillUseSurface, number> = { bot: 0, work_zone: 0, ai_chat: 0 };
  for (const r of res.rows as { surface: string; n: number }[]) {
    if ((SKILL_USE_SURFACES as readonly string[]).includes(r.surface))
      bySurface[r.surface as SkillUseSurface] = r.n;
  }
  return { total: bySurface.bot + bySurface.work_zone + bySurface.ai_chat, bySurface };
}

/**
 * 07.27-15 (D-31): when `userId` last used each of `skillIds` (any surface), as epoch milliseconds; a skill never used (or
 * that the caller may not read) is absent. Listings order the installs they show by it, most recent first.
 */
export async function skillsLastUsedBy(
  tx: Tx,
  p: { userId: string; skillIds: readonly string[] },
): Promise<Map<string, number>> {
  return lastUses(tx, sql`user_id = ${p.userId}::uuid`, p.skillIds);
}

/**
 * 07.27-29 (D-31): when the bot `agentId` last used each of `skillIds` (its reads, whoever asked), as epoch milliseconds;
 * the same rules as `skillsLastUsedBy`. A team bot's turn listing orders its installs by it.
 */
export async function skillsLastUsedByAgent(
  tx: Tx,
  p: { agentId: string; skillIds: readonly string[] },
): Promise<Map<string, number>> {
  return lastUses(tx, sql`agent_id = ${p.agentId}::uuid`, p.skillIds);
}

/** One query: the latest `at` per skill among the uses `who` selects (RLS hides a skill the caller may not read). */
async function lastUses(tx: Tx, who: SQL, skillIds: readonly string[]): Promise<Map<string, number>> {
  if (skillIds.length === 0) return new Map();
  const res = await tx.execute(sql`
    select skill_id, max(at) as last_at from app.skill_uses
     where ${who} and skill_id = any(${`{${skillIds.join(",")}}`}::uuid[])
     group by skill_id`);
  const out = new Map<string, number>();
  for (const r of res.rows as { skill_id: string; last_at: string | Date }[]) {
    out.set(r.skill_id, new Date(r.last_at).getTime());
  }
  return out;
}
