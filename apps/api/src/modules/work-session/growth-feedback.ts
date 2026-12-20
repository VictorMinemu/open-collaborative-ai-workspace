import { detectSensitive, EventTypes, type WorkLearningInput } from "@ocw/contracts";
import { type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { PermissionService } from "../organization";
import { recordSkillUse, withSessionCreator } from "../skills";
import { sessionFacts, sessionFactsForUsers } from "./facts";
import type { SessionRow } from "./service";

export const excludedPromptOrigin = {
  learningInput: "excluded",
  learningFeedback: null,
  learningSkillVersionId: null,
} as const;
type Prompt = typeof workPrompts.$inferSelect;

async function appliedSkill(tx: Tx, s: SessionRow, userId: string, versionId: string) {
  if (!s.skillBundleAppliedId || s.skillBundleAppliedId !== s.skillBundleId) return null;
  const res = await tx.execute<{ skill_id: string }>(sql`
  select v.skill_id from app.skill_bundles b join app.skill_versions v
    on v.organization_id=b.organization_id and v.id=any(b.version_ids)
    where b.id=${s.skillBundleAppliedId} and v.id=${versionId} and not v.outside_content
      and app.skill_access(v.skill_id,${userId}) is not null limit 1`);
  return res.rows[0]?.skill_id ?? null;
}

/** Called on the locked session after the route has asserted work_session.prompt.
 * A choice names a specific applied version. Invalid hints never reject or rewrite the person's prompt. */
export async function promptOrigin(
  tx: Tx,
  s: SessionRow,
  userId: string,
  body: string,
  hint?: WorkLearningInput,
) {
  const actor = tenantOf(tx);
  if (
    hint?.kind !== "typed" ||
    !actor.sessionId ||
    actor.userId !== userId ||
    !["web", "desktop"].includes(actor.clientKind ?? "") ||
    s.startedByAgentId ||
    s.createdBy !== userId ||
    s.status === "archived" ||
    /^\s*[/>]/mu.test(body)
  )
    return excludedPromptOrigin;
  const feedback = hint.feedback;
  if (feedback && !(await appliedSkill(tx, s, userId, feedback.skillVersionId))) return excludedPromptOrigin;
  return {
    learningInput: "typed" as const,
    learningFeedback: feedback?.kind ?? null,
    learningSkillVersionId: feedback?.skillVersionId ?? null,
  };
}

async function allowed(tx: Tx, perms: PermissionService, s: SessionRow, userId: string) {
  if (s.status === "archived" || s.startedByAgentId || s.createdBy !== userId) return false;
  const facts =
    tenantOf(tx).userId === userId
      ? await sessionFacts(tx, userId, s)
      : (await sessionFactsForUsers(tx, s, [userId])).get(userId);
  if (!facts) return false;
  for (const permission of ["work_session.read", "work_session.prompt"] as const) {
    if (!(await perms.decide(tx, { kind: "user", userId }, permission, facts)).allowed) return false;
  }
  return true;
}

/** Verify the immutable queue receipt and the normalized events, all on this session.
 * Only event kinds and ids enter the proof. Assistant, file and tool payloads stay out. */
function proof(s: SessionRow) {
  return sql`p.author_user_id=${s.createdBy} and p.work_session_id=${s.id}
  and p.status='completed' and p.completed_at is not null and p.dispatched_at is not null
  and p.learning_input='typed' and p.learning_feedback is not null and p.learning_skill_version_id is not null
  and p.proposed_by_agent_id is null and p.author_agent_id is null and p.origin_device_id is null and not p.tainted
  and p.steered_into is null and not exists (select from app.attachments a where a.work_prompt_id=p.id)
  and exists (select from app.devices d where d.id=${s.deviceId} and d.revoked_at is null)
  and exists (select from app.audit_events q where q.resource_id=p.id::text and q.action='work_prompt.queued'
    and q.actor_kind='user' and q.user_id=p.author_user_id and q.device_id=${s.deviceId} and q.session_id=p.work_session_id::text
    and q.metadata->>'appliedBundleId'=${s.skillBundleAppliedId}::text
    and q.metadata->>'skillVersionId'=p.learning_skill_version_id::text)
  and (select array_agg(e.payload #>> '{event,type}' order by e.seq)
    from app.stream_events e where e.stream_id=${`ws:${s.id}`} and e.type=${EventTypes.workSessionEvent}
    and e.payload #>> '{event,promptId}'=p.id::text
    and e.payload #>> '{event,type}' in ('prompt.started','prompt.completed','prompt.steered'))
    = array['prompt.started','prompt.completed']::text[]`;
}

/** The device completion already holds the session lock. The only lens entered is the persisted creator's. */
export async function recordCompletedFeedback(tx: Tx, perms: PermissionService, s: SessionRow, p: Prompt) {
  if (
    !p.learningSkillVersionId ||
    p.status !== "completed" ||
    p.learningInput !== "typed" ||
    p.authorUserId !== s.createdBy ||
    !p.learningFeedback ||
    p.steeredInto ||
    p.tainted ||
    p.authorAgentId ||
    p.proposedByAgentId ||
    p.workSessionId !== s.id ||
    !(await allowed(tx, perms, s, p.authorUserId))
  )
    return;
  const versionId = p.learningSkillVersionId;
  await withSessionCreator(tx, s.createdBy, async () => {
    const skillId = await appliedSkill(tx, s, p.authorUserId, versionId);
    if (!skillId) return;
    const confirmed = await tx.execute(
      sql`select 1 from app.work_prompts p where p.id=${p.id} and ${proof(s)}`,
    );
    if (!confirmed.rows.length) return;
    const [claimed] = await tx
      .update(workPrompts)
      .set({ appliedSkillVersionId: versionId })
      .where(and(eq(workPrompts.id, p.id), isNull(workPrompts.appliedSkillVersionId)))
      .returning({ id: workPrompts.id });
    if (claimed)
      await recordSkillUse(tx, {
        skillId,
        versionId,
        surface: "work_zone",
        userId: p.authorUserId,
        agentId: null,
        conversationId: null,
        workSessionId: s.id,
        workPromptId: p.id,
      });
  });
}

export type WorkGrowthFeedback = {
  workPromptId: string;
  sessionId: string;
  skillId: string;
  versionId: string;
  text: string;
  signal: "correction" | "instruction";
  observedAt: Date;
};

/** Public reader for both triggers. A stale bundle, changed access or ambiguous run is no evidence. */
export async function loadWorkGrowthFeedback(
  tx: Tx,
  perms: PermissionService,
  a: { userId: string; sessionId: string; since?: Date; until?: Date; lastLocalSeq?: number },
): Promise<WorkGrowthFeedback[]> {
  if (tenantOf(tx).userId !== a.userId) return [];
  const [s] = await tx.select().from(workSessions).where(eq(workSessions.id, a.sessionId));
  if (
    !s?.skillBundleAppliedId ||
    s.skillBundleAppliedId !== s.skillBundleId ||
    (a.lastLocalSeq !== undefined && (s.status !== "completed" || a.lastLocalSeq !== s.lastLocalSeq)) ||
    !(await allowed(tx, perms, s, a.userId))
  )
    return [];
  const rows = await tx.execute<{
    id: string;
    skill_id: string;
    version_id: string;
    body: string;
    learning_feedback: "correction" | "instruction";
    completed_at: string;
  }>(sql`
  select p.id,u.skill_id,u.version_id,p.body,p.learning_feedback,p.completed_at from app.work_prompts p
   join app.skill_uses u on u.work_prompt_id=p.id and u.work_session_id=p.work_session_id and u.surface='work_zone'
    and u.user_id=p.author_user_id and u.version_id=p.applied_skill_version_id
   join app.skill_versions v on v.id=u.version_id and v.skill_id=u.skill_id and not v.outside_content
   join app.skill_bundles b on b.id=${s.skillBundleAppliedId} and v.id=any(b.version_ids)
   where ${proof(s)} and app.skill_access(u.skill_id,${a.userId}) is not null
    and p.completed_at>=${a.since?.toISOString() ?? "-infinity"}::timestamptz
    and p.completed_at<${a.until?.toISOString() ?? "infinity"}::timestamptz
   order by p.completed_at desc,p.id limit 50`);
  return rows.rows.flatMap((r) =>
    detectSensitive(r.body).findings.length
      ? []
      : [
          {
            workPromptId: r.id,
            sessionId: s.id,
            skillId: r.skill_id,
            versionId: r.version_id,
            text: r.body,
            signal: r.learning_feedback,
            observedAt: new Date(r.completed_at),
          },
        ],
  );
}
