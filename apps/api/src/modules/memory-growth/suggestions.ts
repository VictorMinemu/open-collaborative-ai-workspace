import type { GrowthAction } from "@ocw/contracts";
import { approvalRequests, memoryGrowthSuggestions, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type GrowthRun, growthDigest, type Observation } from "./evidence";

export type SuggestionRow = typeof memoryGrowthSuggestions.$inferSelect;
export interface SuggestionParams {
  action: GrowthAction;
  scopeId?: string | null;
  skillId?: string;
  baseVersionId?: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
  observations?: number;
  evidence: Observation[];
}

/** The identity of the decision covers the complete audience and every supporting
 * revision, including earlier observations. Bodies of the observations stay at source. */
export async function openGrowthSuggestion(tx: Tx, run: GrowthRun, p: SuggestionParams) {
  const { organizationId, ownerUserId, agentId } = run;
  const { action, payload, dedupeKey } = p;
  const scopeId = p.scopeId ?? null;
  const unique = [...new Map(p.evidence.map((e) => [e.id, e])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  if (
    !unique.length ||
    unique.length > 300 ||
    !unique.some((e) => e.runId === run.id) ||
    unique.some(
      (e) =>
        e.organizationId !== organizationId ||
        e.agentId !== agentId ||
        e.ownerUserId !== ownerUserId ||
        e.scopeId !== scopeId,
    )
  )
    return null;
  const evidenceIds = unique.map((e) => e.id);
  const expiresAt = new Date(Math.min(...unique.map((e) => Date.parse(e.expiresAt)))).toISOString();
  const digest = growthDigest([
    run.id,
    run.revision,
    organizationId,
    ownerUserId,
    agentId,
    action,
    scopeId,
    p.skillId ?? null,
    p.baseVersionId ?? null,
    dedupeKey,
    p.observations ?? 0,
    unique.map((e) => [e.id, e.sourceDigest, e.patternKey]),
    payload,
  ]);
  const [item] = await tx
    .insert(memoryGrowthSuggestions)
    .values({
      organizationId,
      ownerUserId,
      agentId,
      runId: run.id,
      action,
      scopeId,
      skillId: p.skillId ?? null,
      baseVersionId: p.baseVersionId ?? null,
      digest,
      dedupeKey,
      evidenceIds,
      payload,
      observations: p.observations ?? 0,
      expiresAt,
    })
    .onConflictDoNothing()
    .returning();
  return item ?? null;
}

export async function linkGrowthApproval(
  tx: Tx,
  item: SuggestionRow,
  approvalRequestId: string,
  requester = item.ownerUserId,
) {
  if (requester !== item.ownerUserId && (item.action !== "improvement" || !item.scopeId)) return false;
  const t = memoryGrowthSuggestions;
  const [approval] = await tx
    .select({ expiresAt: approvalRequests.expiresAt })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, approvalRequestId),
        eq(approvalRequests.requestedForUserId, requester),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (!approval) return false;
  const [linked] = await tx
    .update(t)
    .set({ approvalRequestId, expiresAt: sql`least(${t.expiresAt},${approval.expiresAt}::timestamptz)` })
    .where(and(eq(t.id, item.id), eq(t.state, "pending"), isNull(t.approvalRequestId)))
    .returning({ id: t.id });
  return Boolean(linked);
}
