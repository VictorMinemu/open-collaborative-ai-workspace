import { memoryGrowthRuns, memoryGrowthSettings, type Tx, workSessions } from "@ocw/db";
import { and, asc, eq, sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import { loadWorkGrowthFeedback } from "../work-session";
import type { GrowthRun, GrowthSource } from "./evidence";
import type { GrowthDeps } from "./index";
import { growthPolicy, growthReason } from "./policy";

/** The worker sees only the trusted author of the acknowledged prompt. Queue
 * arguments cannot supply an owner, personal agent, version or completion time. */
export async function claimGrowthCompletion(deps: GrowthDeps, job: JobData<"memory_growth.completed">) {
  const { organizationId, receiptId, workSessionId } = job;
  const { db } = deps.core;
  const receipt = await db.withTenant({ organizationId }, async (tx) => {
    const q = await tx.execute<{ user_id: string; seq: string; at: Date }>(sql`
   select s.created_by as user_id,r.last_local_seq as seq,r.created_at as at
    from app.memory_growth_completions r join app.work_sessions s on s.id=r.work_session_id and s.organization_id=r.organization_id
    where r.id=${receiptId} and r.work_session_id=${workSessionId} and s.started_by_agent_id is null
     and s.status='completed' and s.last_local_seq=r.last_local_seq and r.created_at>now()-interval '24 hours'
     and exists(select from app.work_prompts p where p.work_session_id=s.id and p.author_user_id=s.created_by
        and p.completed_at<=r.created_at and p.applied_skill_version_id is not null and p.learning_input='typed')`);
    return q.rows[0];
  });
  if (!receipt) return null;
  const ownerUserId = receipt.user_id;
  const lastLocalSeq = Number(receipt.seq);
  return db.withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
    const t = memoryGrowthSettings;
    const [settings] = await tx
      .select()
      .from(t)
      .where(
        and(
          eq(t.enabled, true),
          eq(t.completions, true),
          eq(t.skills, true),
          sql`${t.enrolledAt}<=${new Date(receipt.at).toISOString()}`,
        ),
      )
      .orderBy(asc(t.enrolledAt), asc(t.agentId))
      .limit(1)
      .for("update");
    if (!settings?.enrolledAt) return null;
    const { agentId, revision } = settings;
    const policy = await growthPolicy(tx, deps, ownerUserId, agentId);
    if (!policy || (await growthReason(tx, policy, settings))) return null;
    const [session] = await tx
      .select({ id: workSessions.id })
      .from(workSessions)
      .where(
        and(
          eq(workSessions.id, workSessionId),
          eq(workSessions.lastLocalSeq, lastLocalSeq),
          eq(workSessions.status, "completed"),
        ),
      )
      .for("share");
    if (!session) return null;
    const signals = await loadWorkGrowthFeedback(tx, deps.perms, {
      userId: ownerUserId,
      sessionId: workSessionId,
      lastLocalSeq,
      since: new Date(settings.enrolledAt),
    });
    if (!signals.length) return null;
    const [run] = await tx
      .insert(memoryGrowthRuns)
      .values({
        organizationId,
        ownerUserId,
        agentId,
        workSessionId,
        lastLocalSeq,
        revision,
        trigger: "completion",
      })
      .onConflictDoNothing()
      .returning();
    if (!run) return null;
    const queued = await deps.core.jobs.sendInTx(tx, "memory_growth.run", {
      organizationId,
      ownerUserId,
      agentId,
      runId: run.id,
    });
    if (!queued) throw Error("Could not enqueue a completed session for review");
    await deps.core.audit.record(tx, {
      actorKind: "system",
      actorId: null,
      userId: ownerUserId,
      agentId,
      resourceType: "memory_growth_run",
      resourceId: run.id,
      action: "memory_growth.queued",
      result: "success",
      metadata: { workSessionId, receiptId },
    });
    return run;
  });
}

/** Re-read at both triggers. Only actual completed uses can select a session.
 * The summary, device paths and agent or tool output are never loaded. */
export async function workEvidence(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  enrolledAt: string,
  only?: string[],
  lock = false,
) {
  const sources: GrowthSource[] = [];
  if (only && !only.length) return sources;
  const since = new Date(run.windowStart ?? enrolledAt);
  const until = new Date(run.windowEnd ?? run.createdAt);
  const { rows } = await tx.execute<{ session_id: string }>(sql`
 select p.work_session_id as session_id from app.work_prompts p
 join app.skill_uses u on u.work_prompt_id=p.id and u.user_id=p.author_user_id
 where p.author_user_id=${run.ownerUserId} and p.learning_input='typed' and p.applied_skill_version_id is not null
 and p.completed_at>=${since.toISOString()} and p.completed_at<${until.toISOString()}
 ${run.workSessionId ? sql`and p.work_session_id=${run.workSessionId}` : sql``}
 ${only ? sql`and p.id=any(${`{${only.join(",")}}`}::uuid[])` : sql``}
 group by p.work_session_id order by max(p.completed_at) desc,p.work_session_id limit 100`);
  for (const { session_id: sessionId } of rows) {
    if (lock)
      await tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(eq(workSessions.id, sessionId))
        .for("share");
    const feedback = await loadWorkGrowthFeedback(tx, deps.perms, {
      userId: run.ownerUserId,
      sessionId,
      since,
      until,
      ...(run.lastLocalSeq !== null ? { lastLocalSeq: run.lastLocalSeq } : {}),
    });
    for (const signal of feedback) {
      if (only && !only.includes(signal.workPromptId)) continue;
      if (!only) {
        const seen = await tx.execute(sql`select 1 from app.memory_growth_evidence e
      where e.work_prompt_id=${signal.workPromptId} and e.run_id<>${run.id} and e.agent_id=${run.agentId}
      and e.signal is not null limit 1`);
        if (seen.rows.length) continue;
      }
      sources.push({
        id: "",
        text: signal.text,
        observedAt: signal.observedAt.toISOString(),
        messageId: null,
        workPromptId: signal.workPromptId,
        conversationId: null,
        revision: 1,
        scopeId: null,
        signal: signal.signal,
        skillId: signal.skillId,
        skillVersionId: signal.versionId,
        reactionId: null,
        reactedAt: null,
        sourceDigest: "",
      });
    }
  }
  return sources;
}
