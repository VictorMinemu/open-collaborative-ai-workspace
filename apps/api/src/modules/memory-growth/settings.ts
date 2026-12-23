import {
  GrowthModel,
  type GrowthRunSummary,
  type GrowthSettingsUpdate,
  MemoryGrowthSettings,
} from "@ocw/contracts";
import { memoryGrowthRuns, memoryGrowthSettings, memoryGrowthSteps, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { conflict, forbidden, notFound } from "../../lib/errors";
import type { GrowthDeps } from "./index";
import { type GrowthPolicy, growthPolicy, growthReason, preferenceKey } from "./policy";
import { reviewDefaults as defaults, invalidateGrowth } from "./retention";
import { firstReviewAt } from "./windows";
export async function ownerPolicy(tx: Tx, deps: GrowthDeps, agentId: string) {
  const ownerUserId = tenantOf(tx).userId;
  if (!ownerUserId) throw notFound();
  const policy = await growthPolicy(tx, deps, ownerUserId, agentId);
  if (!policy) throw notFound();
  return { policy, ownerUserId };
}
export type GrowthRun = typeof memoryGrowthRuns.$inferSelect;
export async function runSummary(tx: Tx, run: GrowthRun): Promise<GrowthRunSummary> {
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(memoryGrowthSteps)
    .where(
      and(
        eq(memoryGrowthSteps.runId, run.id),
        or(
          isNotNull(memoryGrowthSteps.usage),
          inArray(memoryGrowthSteps.state, ["dispatching", "accounted", "completed", "incomplete"]),
        ),
      ),
    );
  return {
    id: run.id,
    trigger: run.trigger,
    state: run.state,
    reason: run.reason,
    createdAt: new Date(run.createdAt).toISOString(),
    window:
      run.windowStart && run.windowEnd
        ? { start: new Date(run.windowStart).toISOString(), end: new Date(run.windowEnd).toISOString() }
        : null,
    calls: count?.n ?? 0,
    skippedWindows: run.skippedWindows,
  };
}
export async function readSettings(
  tx: Tx,
  deps: GrowthDeps,
  agentId: string,
  known?: { policy: GrowthPolicy; ownerUserId: string },
): Promise<MemoryGrowthSettings> {
  const { policy, ownerUserId } = known ?? (await ownerPolicy(tx, deps, agentId));
  const [stored] = await tx.select().from(memoryGrowthSettings).where(preferenceKey(agentId, ownerUserId));
  const [last] = await tx
    .select()
    .from(memoryGrowthRuns)
    .where(and(eq(memoryGrowthRuns.agentId, agentId), isNull(memoryGrowthRuns.clearedAt)))
    .orderBy(desc(memoryGrowthRuns.createdAt), desc(memoryGrowthRuns.id))
    .limit(1);
  const pref = stored ?? defaults;
  const latest = last ? await runSummary(tx, last) : null;
  const reason = !policy.available
    ? "access_lost"
    : stored?.enabled
      ? await growthReason(tx, policy, stored)
      : (stored?.reason ?? null);
  const enabled = pref.enabled && !reason;
  const model = GrowthModel.safeParse(pref.model);
  const shared = policy.teams.some((t) => t.scopeId === pref.sharedScopeId);
  return MemoryGrowthSettings.parse({
    agentName: policy.bot.name,
    agentId,
    revision: stored?.revision ?? 0,
    enabled,
    memory: pref.memory,
    style: pref.style,
    patterns: pref.patterns,
    skills: pref.skills,
    completions: pref.completions,
    timeZone: pref.timeZone,
    sharedScopeId: shared ? pref.sharedScopeId : null,
    model: model.success ? model.data : null,
    models: policy.models,
    allowMetered: enabled && pref.allowMetered,
    payer: policy.payer,
    policyId: policy.policyId,
    dailyLimit: policy.dailyLimit,
    costLimitMicros: policy.costLimitMicros,
    teams: policy.teams,
    state: reason
      ? "unavailable"
      : enabled
        ? (latest?.state ?? "queued")
        : stored?.enrolledAt
          ? "paused"
          : "disabled",
    reason,
    enrolledAt: stored?.enrolledAt ? new Date(stored.enrolledAt).toISOString() : null,
    nextRun: enabled && stored?.nextRun ? new Date(stored.nextRun).toISOString() : null,
    latest,
  });
}

export async function saveSettings(
  tx: Tx,
  deps: GrowthDeps,
  agentId: string,
  input: GrowthSettingsUpdate | { clear: true; expectedVersion: number },
  now = new Date(),
) {
  const { organizationId } = tenantOf(tx);
  // A concurrent member removal either runs first or invalidates the revision written below.
  const active = await tx.execute(
    sql`select user_id from app.org_members where user_id=${tenantOf(tx).userId} and deactivated_at is null for share`,
  );
  if (!active.rows.length) throw notFound();
  const known = await ownerPolicy(tx, deps, agentId);
  const { ownerUserId, policy } = known;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`memory-growth:settings:${agentId}`},0))`,
  );
  const [prior] = await tx
    .select()
    .from(memoryGrowthSettings)
    .where(preferenceKey(agentId, ownerUserId))
    .for("update");
  if ((prior?.revision ?? 0) !== input.expectedVersion)
    throw conflict("Memory review settings have changed.");
  const clear = "clear" in input;
  const next = clear ? defaults : input;
  if (!clear && input.enabled) {
    const reason = await growthReason(tx, policy, input);
    if (reason === "policy_changed") throw conflict("Review the current payer and limits before saving.");
    if (reason) throw forbidden("This review is unavailable.");
  }
  const model = next.model;
  // Never a member's own plan (the subscription pool is its own explicit choice, ADR-0115).
  if (model?.backend === "chatgpt_plan") throw forbidden();
  if (
    !clear &&
    !next.enabled &&
    next.sharedScopeId &&
    !policy.teams.some((t) => t.scopeId === next.sharedScopeId)
  )
    throw forbidden();
  const values = {
    enabled: next.enabled,
    memory: next.memory,
    style: next.style,
    patterns: next.patterns,
    skills: next.skills,
    completions: next.completions,
    sharedScopeId: next.sharedScopeId,
    timeZone: next.timeZone,
    model: model ? { backend: model.backend, provider: model.provider, modelId: model.modelId } : null,
    allowMetered: next.enabled && model?.backend === "org_key" && next.allowMetered,
    revision: input.expectedVersion + 1,
    reason: null,
    enrolledAt: next.enabled ? now.toISOString() : clear ? null : (prior?.enrolledAt ?? null),
    nextRun: next.enabled ? firstReviewAt(now, next.timeZone).toISOString() : null,
    updatedAt: now.toISOString(),
  };
  if (prior) await tx.update(memoryGrowthSettings).set(values).where(preferenceKey(agentId, ownerUserId));
  else await tx.insert(memoryGrowthSettings).values({ ...values, organizationId, ownerUserId, agentId });
  await invalidateGrowth(tx, deps, agentId, clear);
  await deps.core.audit.record(tx, {
    agentId,
    action: clear
      ? "memory_growth.cleared"
      : next.enabled
        ? "memory_growth.enrolled"
        : "memory_growth.paused",
    resourceType: "agent",
    resourceId: agentId,
    metadata: { revision: values.revision, policyId: policy.policyId },
  });
  return readSettings(tx, deps, agentId, known);
}
