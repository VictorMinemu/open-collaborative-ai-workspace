import {
  GROWTH_LIMITS,
  GrowthModel,
  type GrowthPurpose,
  type GrowthReason,
  isGrowthPool,
  modelRefKey,
} from "@ocw/contracts";
import { memoryGrowthRuns, memoryGrowthSteps, type Tx, withSavepoint } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { backendClassOf, buildModelMessages, consumeGeneration, type GrowthBuildInput } from "../ai-chat";
import { type GrowthRun, growthDigest, liveGrowthRun, type ReviewPass } from "./evidence";
import type { GrowthDeps } from "./index";

export type Step = typeof memoryGrowthSteps.$inferSelect;
export type CallKind = ReviewPass | "evaluation";
export type Refusal = { ok: false; reason: GrowthReason };
export const refuse = (reason: GrowthReason): Refusal => ({ ok: false, reason });
export type Prepared<T> = { digest: string; data: T; inputs: GrowthBuildInput[] };
/** Production recipes read the owner's authoritative records afresh on every call.
 * A prepared prompt is held only until dispatch and cannot be submitted by a client. */
export interface GrowthRecipe<T> {
  kind: CallKind;
  prepare(tx: Tx, deps: GrowthDeps, run: GrowthRun, lock: boolean): Promise<Prepared<T> | null>;
}
export const dayOf = (now: Date) => now.toISOString().slice(0, 10);
const stages = (kind: CallKind): GrowthPurpose[] =>
  kind === "evaluation" ? ["baseline", "candidate"] : [kind];
export function dailyAdmission(existing: GrowthPurpose[], kind: CallKind, cap: number): GrowthReason | null {
  const wanted = stages(kind);
  if (wanted.some((p) => existing.includes(p)) || existing.length + wanted.length > GROWTH_LIMITS.daily)
    return "deferred";
  return existing.length + wanted.length > cap ? "quota" : null;
}

export async function prepareGrowthCall<T>(
  tx: Tx,
  deps: GrowthDeps,
  identity: GrowthRun,
  recipe: GrowthRecipe<T>,
  lock: boolean,
) {
  const purposes = stages(recipe.kind);
  const live = await liveGrowthRun(tx, deps, identity, purposes[0]!, lock);
  if (!live) return refuse("consent_changed");
  const parsed = GrowthModel.safeParse(live.settings.model);
  if (!parsed.success || !live.settings.model) return refuse("model_unavailable");
  const prepared = await recipe.prepare(tx, deps, live.run, lock);
  if (!prepared) return refuse("no_sources");
  if (prepared.inputs.length !== purposes.length || prepared.inputs.some((b, i) => b.stage !== purposes[i]))
    return refuse("unsafe");
  // Fail before claiming a generation, including either incomplete arm or an oversized manifest.
  try {
    for (const b of prepared.inputs) buildModelMessages(b);
  } catch {
    return refuse("limit");
  }
  const digest = growthDigest([live.policy.policyId, live.run.id, prepared.digest, prepared.inputs]);
  return {
    ok: true as const,
    prepared,
    live,
    purposes,
    digest,
    ref: parsed.data,
    model: live.settings.model,
  };
}

/** An organization key or the mock, resolved in `tx`. The subscription pool is resolved outside any transaction
 * (`dispatchGrowth`), so it never resolves here. */
export async function resolveGrowthModel(tx: Tx, deps: GrowthDeps, ref: GrowthModel, userId: string) {
  if (isGrowthPool(ref) || ref.backend === "chatgpt_plan") return null;
  try {
    const resolved = await deps.modelGateway.resolve(tx, ref, userId);
    return resolved.allowsMaxOutputTokens && modelRefKey(resolved.ref) === modelRefKey(ref) ? resolved : null;
  } catch {
    return null;
  }
}

type Reserved = { ok: true; steps: Step[] };
export async function reserveGrowthCalls<T>(
  tx: Tx,
  deps: GrowthDeps,
  identity: GrowthRun,
  recipe: GrowthRecipe<T>,
  now: Date,
): Promise<Reserved | Refusal> {
  const check = await prepareGrowthCall(tx, deps, identity, recipe, true);
  if (!check.ok) return check;
  const {
    live: { run, policy },
    purposes,
    digest,
    model,
    ref,
  } = check;
  const { ownerUserId, organizationId, agentId } = run;
  const day = dayOf(now);
  const steps = memoryGrowthSteps;
  // The database trigger repeats this exact lock and ceiling for any other writer.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}::text||':'||${ownerUserId}::text||':'||(${day}::date-date '2000-01-01')::text,729))`,
  );
  const previous = await tx
    .select()
    .from(steps)
    .where(and(eq(steps.runId, run.id), inArray(steps.purpose, purposes)))
    .orderBy(steps.purpose)
    .for("update");
  if (previous.length) {
    if (previous.length !== purposes.length || previous.some((s) => s.state !== "reserved"))
      return refuse("interrupted");
    if (previous.some((s) => s.day !== day || s.sourceDigest !== digest)) return refuse("source_changed");
    return { ok: true, steps: previous };
  }
  const levels = await tx
    .select({ purpose: steps.purpose })
    .from(steps)
    .where(and(eq(steps.day, day), eq(steps.ownerUserId, ownerUserId)));
  const denied = dailyAdmission(
    levels.map((s) => s.purpose),
    recipe.kind,
    policy.dailyLimit,
  );
  if (denied) return refuse(denied);
  // ADR-0115: the pool's availability was just decided by the live policy (its account list, read here); its token
  // and model are resolved per call, outside any transaction.
  const pool = isGrowthPool(ref);
  if (!pool && !(await resolveGrowthModel(tx, deps, ref, ownerUserId))) return refuse("model_unavailable");
  return withSavepoint<Reserved | Refusal>(
    tx,
    async (sp) => {
      const admitted: Step[] = [];
      for (const purpose of purposes) {
        // The organization's subscription is no person's quota and no organization-key spend (ADR-0114, ADR-0115):
        // only the growth limits (steps per day) bound it.
        if (!pool) {
          const counted = await consumeGeneration(sp, {
            userId: ownerUserId,
            backendClass: backendClassOf(ref.backend),
            policy: policy.policy,
            now,
          });
          if (!counted.ok) return refuse("quota");
        }
        const [step] = await sp
          .insert(steps)
          .values({
            organizationId,
            agentId,
            ownerUserId,
            day,
            model,
            runId: run.id,
            sourceDigest: digest,
            purpose,
          })
          .returning();
        admitted.push(step!);
      }
      await sp
        .update(memoryGrowthRuns)
        .set({
          state: "running",
          updatedAt: sql`now()`,
          sourceDigest: sql`coalesce(source_digest,${digest})`,
        })
        .where(eq(memoryGrowthRuns.id, run.id));
      await deps.core.audit.record(sp, {
        actorKind: "system",
        actorId: null,
        userId: ownerUserId,
        agentId,
        resourceType: "memory_growth_run",
        resourceId: run.id,
        action: "memory_growth.reserved",
        result: "success",
        metadata: { stepIds: admitted.map((s) => s.id), purposes },
      });
      return { ok: true, steps: admitted };
    },
    (out) => out.ok,
  );
}
