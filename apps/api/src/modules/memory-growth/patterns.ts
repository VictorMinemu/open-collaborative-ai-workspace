import { type GrowthPattern, type GrowthSuggestion, normalizeGrowthLiteral } from "@ocw/contracts";
import { memoryGrowthEvidence, memoryGrowthRuns, memoryGrowthSuggestions, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { GrowthOwner } from "./audience";
import {
  type EvidencePack,
  type GrowthRun,
  growthDigest,
  liveGrowthRun,
  type Observation,
  saveEvidence,
  verifyEvidence,
} from "./evidence";
import type { GrowthDeps } from "./index";
import { openGrowthSuggestion } from "./suggestions";

type SourceId = { messageId: string | null; workPromptId: string | null };
export function distinctSources<T extends SourceId>(sources: readonly T[]): T[] {
  const seen = new Set<string>();
  return sources.filter((r) => {
    const id = r.messageId ?? r.workPromptId;
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
export function patternKey(owner: GrowthOwner, action: GrowthPattern["action"], text: string) {
  return growthDigest([
    "pattern",
    owner.organizationId,
    owner.ownerUserId,
    owner.agentId,
    action,
    normalizeGrowthLiteral(text),
  ]);
}

/** A stale member of a batch never contributes. Receipts in other windows must
 * survive the same live checks as the new evidence. Limit the work per request. */
export async function recentObservations(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  key: string,
  after: string | null,
  lock: boolean,
) {
  const e = memoryGrowthEvidence,
    r = memoryGrowthRuns;
  const receipts = await tx
    .select({ receipt: e, source: r })
    .from(e)
    .innerJoin(r, eq(r.id, e.runId))
    .where(
      and(
        eq(e.agentId, run.agentId),
        eq(e.ownerUserId, run.ownerUserId),
        eq(r.revision, run.revision),
        eq(e.patternKey, key),
        sql`${e.expiresAt}>now() and ${e.observedAt}>${after ?? "-infinity"}::timestamptz and ${e.observedAt}>${sql`now() - interval '30 days'`}`,
      ),
    )
    .orderBy(desc(e.observedAt), desc(e.createdAt), desc(e.id))
    .limit(100);
  const current: Observation[] = [];
  for (const records of Map.groupBy(receipts, (x) => x.receipt.runId).values()) {
    const { source, receipt } = records[0]!;
    const batch = records.map((x) => x.receipt);
    if (await verifyEvidence(tx, deps, source, receipt.purpose, batch, lock)) current.push(...batch);
    else
      for (const one of batch)
        if (await verifyEvidence(tx, deps, source, one.purpose, [one], lock)) current.push(one);
  }
  return distinctSources(current);
}

/** Frequencies in a model response have no authority. Persist only the normalized
 * digest and distinct verified observation references, even before the threshold. */
export async function reserveGrowthPattern(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  pack: EvidencePack,
  patterns: GrowthPattern[],
  suggestion?: GrowthSuggestion,
  conversationId?: string,
) {
  if (pack.purpose !== "private" || pack.audience.scopeId !== null || !patterns.length) return null;
  const live = await liveGrowthRun(tx, deps, run, "private", true);
  if (!live?.settings.patterns || !(await verifyEvidence(tx, deps, run, "private", pack.sources, true)))
    return null;
  const keys = new Set<string>();
  for (const pattern of patterns) {
    const key = patternKey(run, pattern.action, pattern.pattern);
    if (keys.has(key) || !normalizeGrowthLiteral(pattern.pattern)) return null;
    const mentions = new Set(pattern.sources);
    const sources = pack.sources.filter((s) => s.messageId && mentions.has(s.id));
    if (
      !sources.length ||
      sources.length !== pattern.sources.length ||
      distinctSources(sources).length !== sources.length
    )
      return null;
    await saveEvidence(tx, run, "private", sources, key);
    keys.add(key);
  }
  if (!suggestion || suggestion.action === "improvement") return null;
  const action = suggestion.action;
  const key = patternKey(run, action, suggestion.pattern);
  if (!keys.has(key) || !(await live.policy.can(action === "skill" ? "skill.create" : "automation.create")))
    return null;
  const g = memoryGrowthSuggestions;
  const relation = and(
    eq(g.agentId, run.agentId),
    eq(g.ownerUserId, run.ownerUserId),
    eq(g.action, action),
    isNull(g.scopeId),
    eq(g.dedupeKey, key),
  );
  const [pending] = await tx
    .select({ id: g.id })
    .from(g)
    .where(and(relation, eq(g.state, "pending")))
    .limit(1);
  if (pending) return null;
  const [decided] = await tx
    .select({ at: g.decidedAt })
    .from(g)
    .where(and(relation, inArray(g.state, ["applied", "declined"])))
    .orderBy(desc(g.decidedAt))
    .limit(1);
  const evidence = await recentObservations(tx, deps, run, key, decided?.at ?? null, true);
  if (evidence.length < 3 || !evidence.some((e) => e.runId === run.id)) return null;
  const context = await saveEvidence(tx, run, "private", pack.sources);
  const used = new Set(evidence.map((r) => r.sourceDigest));
  return openGrowthSuggestion(tx, run, {
    action,
    dedupeKey: key,
    observations: evidence.length,
    payload: { draft: suggestion.draft, ...(conversationId ? { conversationId } : {}) },
    evidence: [...evidence, ...context.filter((r) => !used.has(r.sourceDigest))],
  });
}
