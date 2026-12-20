import {
  automationDrafts,
  memoryGrowthEvidence as e,
  memoryGrowthSuggestions as g,
  memoryProposals,
  memoryGrowthSettings as prefs,
  memoryGrowthRuns as r,
  skillDrafts,
  skillGrowthEvaluations,
  memoryGrowthSteps as steps,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { GrowthDeps } from "./index";

export const reviewDefaults = {
  enabled: false,
  memory: false,
  style: false,
  patterns: false,
  skills: false,
  completions: false,
  sharedScopeId: null,
  model: null,
  timeZone: "UTC",
  allowMetered: false,
};

/** Work only on immutable ids selected behind owner RLS. Close through the existing approval kind before
 * removing the draft. Neither applied versions nor the underlying messages are retention targets. */
async function retire(
  tx: Tx,
  deps: GrowthDeps,
  agentId: string,
  mode: "clear" | "revision" | "expiry",
  through?: string,
) {
  const expired = mode === "expiry";
  // Release a receipt early at approval expiry unless it still supports another live proposal.
  const cutoff = through ? sql`${through}::timestamptz` : sql`now()`;
  const expireWhen = sql`(${g.expiresAt}<=${cutoff} or exists (select from app.memory_growth_evidence e where e.id=any(${g.evidenceIds}) and e.expires_at<=${cutoff}))`;
  const receipts = expired
    ? (
        await tx
          .select({ ids: g.evidenceIds })
          .from(g)
          .where(and(eq(g.agentId, agentId), expireWhen))
      ).flatMap((s) => s.ids)
    : [];
  const removed = await tx
    .update(g)
    .set({
      payload: null,
      evidenceIds: [],
      state: sql`case when ${g.state}='pending' then ${expired ? "expired" : "stale"} else ${g.state} end`,
      decidedAt: sql`coalesce(${g.decidedAt},now())`,
    })
    .where(
      and(
        eq(g.agentId, agentId),
        mode === "revision"
          ? eq(g.state, "pending")
          : or(isNotNull(g.payload), sql`cardinality(${g.evidenceIds})>0`),
        expired ? expireWhen : undefined,
      ),
    )
    .returning({ id: g.id, approval: g.approvalRequestId });
  if (!removed.length) return;
  const approvals = removed.flatMap((row) => (row.approval ? [row.approval] : []));
  if (approvals.length) await deps.approvals.closeGone(tx, { ids: approvals });
  if (receipts.length)
    await tx
      .delete(e)
      .where(
        and(
          eq(e.agentId, agentId),
          inArray(e.id, receipts),
          sql`not exists(select 1 from app.memory_growth_suggestions s where app.memory_growth_evidence.id=any(s.evidence_ids))`,
        ),
      );
  const ids = removed.map((row) => row.id);
  await tx.delete(skillGrowthEvaluations).where(inArray(skillGrowthEvaluations.suggestionId, ids));
  await tx.delete(skillDrafts).where(inArray(skillDrafts.growthSuggestionId, ids));
  await tx.delete(automationDrafts).where(inArray(automationDrafts.growthSuggestionId, ids));
  await tx.delete(memoryProposals).where(inArray(memoryProposals.growthSuggestionId, ids));
}

/** The settings row is locked first. In-flight requests keep their durable accounting path, but the
 * worker rechecks the revision before any new dispatch or change. Reserved steps have not left the API. */
export async function invalidateGrowth(tx: Tx, deps: GrowthDeps, agentId: string, clear: boolean) {
  await tx
    .update(r)
    .set({ state: "stale", reason: "consent_changed", updatedAt: sql`now()` })
    .where(and(eq(r.agentId, agentId), inArray(r.state, ["queued", "running", "deferred"])));
  await tx
    .update(steps)
    .set({ state: "refused", reason: "consent_changed", updatedAt: sql`now()` })
    .where(and(eq(steps.agentId, agentId), eq(steps.state, "reserved")));
  await retire(tx, deps, agentId, clear ? "clear" : "revision");
  if (!clear) return;
  await tx.delete(skillGrowthEvaluations).where(eq(skillGrowthEvaluations.agentId, agentId));
  await tx.delete(e).where(eq(e.agentId, agentId));
  await tx
    .update(r)
    .set({ changes: [], sourceDigest: null, clearedAt: sql`now()` })
    .where(and(eq(r.agentId, agentId), isNull(r.clearedAt)));
}

/** Forget and deactivation erase all choices. Keep a revision tombstone to reject already-open forms. */
export async function forgetReviews(tx: Tx, deps: GrowthDeps, ownerUserId: string, agentId?: string) {
  const keys = await tx
    .select({ id: prefs.agentId })
    .from(prefs)
    .where(and(eq(prefs.ownerUserId, ownerUserId), agentId ? eq(prefs.agentId, agentId) : undefined))
    .orderBy(prefs.agentId)
    .for("update");
  for (const { id } of keys) {
    await tx
      .update(prefs)
      .set({
        ...reviewDefaults,
        revision: sql`${prefs.revision}+1`,
        reason: null,
        enrolledAt: null,
        nextRun: null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(prefs.ownerUserId, ownerUserId), eq(prefs.agentId, id)));
    await invalidateGrowth(tx, deps, id, true);
    await deps.core.audit.record(tx, {
      action: "memory_growth.cleared",
      agentId: id,
      userId: ownerUserId,
      resourceType: "agent",
      resourceId: id,
      metadata: { cause: agentId ? "forget" : "deactivation" },
    });
  }
}

/** The caller holds the preference lock. A local clock can advance to a
 * deadline taken from a pending review, never a timestamp from the client. */
export async function expireGrowthForAgent(tx: Tx, deps: GrowthDeps, agentId: string, through?: string) {
  await retire(tx, deps, agentId, "expiry", through);
  const cutoff = through ? sql`${through}::timestamptz` : sql`now()`;
  await tx.delete(e).where(and(eq(e.agentId, agentId), sql`${e.expiresAt}<=${cutoff}`));
}

/** A background tick obtains only ids. Every mutation is made through the same owner transaction as
 * review and consent. The service never takes a clock or a subject from a browser. */
export async function growthRetention(deps: GrowthDeps) {
  type Due = { organization_id: string; owner_user_id: string; agent_id: string };
  const { rows } = await deps.core.db.pool.query<Due>("select * from app.memory_growth_expired(100)");
  for (const { organization_id: organizationId, owner_user_id: ownerUserId, agent_id: agentId } of rows) {
    await deps.core.db.withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
      await tx
        .select({ id: prefs.agentId })
        .from(prefs)
        .where(and(eq(prefs.ownerUserId, ownerUserId), eq(prefs.agentId, agentId)))
        .for("update");
      await expireGrowthForAgent(tx, deps, agentId);
    });
  }
}
