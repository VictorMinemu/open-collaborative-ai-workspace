import { GROWTH_LIMITS, type GrowthReason, isGrowthPool } from "@ocw/contracts";
import { memoryGrowthSteps } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { runOneShot } from "../ai-chat";
import type { ResolvedModel } from "../model-gateway";
import {
  dayOf,
  type GrowthRecipe,
  prepareGrowthCall,
  type Refusal,
  refuse,
  reserveGrowthCalls,
  resolveGrowthModel,
  type Step,
} from "./claims";
import type { GrowthRun } from "./evidence";
import type { GrowthDeps } from "./index";
import { accountGrowthStep, measureGrowthReply } from "./recovery";
import { reviewAnswer } from "./review-request";
import { answersFor } from "./score";

export type Dispatched<T> = { ok: true; digest: string; steps: Step[]; answers: string[]; data: T };
export interface DispatchOptions {
  now?: () => Date;
  signal?: AbortSignal;
}

/** Claim, mark and account in separate short transactions. No open transaction,
 * row lock, or job-held authority travels across the provider call. A pool step (ADR-0115) resolves the
 * organization's subscription pool before its marker transaction, outside any transaction (the token refresh takes
 * its own lock), and keeps the account and model that ran with its measurement. */
export async function dispatchGrowth<T>(
  deps: GrowthDeps,
  run: GrowthRun,
  recipe: GrowthRecipe<T>,
  opts: DispatchOptions = {},
): Promise<Dispatched<T> | Refusal> {
  const now = opts.now ?? (() => new Date());
  const db = deps.core.db;
  const context = { organizationId: run.organizationId, userId: run.ownerUserId };
  const t = memoryGrowthSteps;
  const claim = await db.withTenant(context, (tx) => reserveGrowthCalls(tx, deps, run, recipe, now()));
  if (!claim.ok) return claim;
  const { steps } = claim;
  const ids = steps.map((s) => s.id);
  const answers: string[] = [];
  const fail = async (reason: GrowthReason) => {
    await db.withTenant(context, async (tx) => {
      await tx
        .update(t)
        .set({ state: reason === "interrupted" ? "incomplete" : "refused", reason, updatedAt: sql`now()` })
        .where(and(inArray(t.id, ids), inArray(t.state, ["accounted", "reserved"])));
    });
    return refuse(reason);
  };
  for (const [i, step] of steps.entries()) {
    let pooled: ResolvedModel | null = null;
    if (isGrowthPool(step.model)) {
      if (opts.signal?.aborted) return fail("interrupted");
      // One pool resolution per call; pool-utility's single failover before the first byte is the only retry.
      const found = await deps.modelGateway.resolvePoolUtility(
        run.organizationId,
        opts.signal ? { signal: opts.signal } : {},
      );
      if (!found.ok) {
        deps.core.log.warn(
          { runId: run.id, stepId: step.id, code: found.code },
          "memory growth pool unavailable",
        );
        return fail("model_unavailable");
      }
      pooled = found.resolved;
    }
    const start = await db.withTenant(context, async (tx) => {
      const check = await prepareGrowthCall(tx, deps, run, recipe, true);
      if (!check.ok) return check;
      if (step.sourceDigest !== check.digest || dayOf(now()) !== step.day) return refuse("source_changed");
      if (opts.signal?.aborted) return refuse("interrupted");
      if (isGrowthPool(check.ref) !== !!pooled) return refuse("model_unavailable");
      const model = pooled ?? (await resolveGrowthModel(tx, deps, check.ref, run.ownerUserId));
      if (!model) return refuse("model_unavailable");
      const [marked] = await tx
        .update(t)
        .set({ state: "dispatching", updatedAt: sql`now()` })
        .where(and(eq(t.id, step.id), eq(t.state, "reserved")))
        .returning({ id: t.id });
      if (!marked) return null;
      return { ok: true as const, model, build: check.prepared.inputs[i]! };
    });
    // Another worker won the marker. Its reserved second arm belongs to that worker.
    if (!start) return refuse("interrupted");
    if (!start.ok) return fail(start.reason);
    const out = await runOneShot(start.model, start.build, {
      timeoutMs: GROWTH_LIMITS.timeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const usage = measureGrowthReply(out);
    // The account that answered (after any failover) and the model the pool chose, written with the measurement.
    const pool = start.model.pool
      ? { poolAccountId: start.model.pool.accountId(), poolModelId: start.model.ref.modelId }
      : {};
    await db.withTenant(context, (tx) =>
      tx
        .update(t)
        .set({ usage, ...pool, updatedAt: sql`now()` })
        .where(and(eq(t.id, step.id), inArray(t.state, ["dispatching", "incomplete"]))),
    );
    await db.withTenant(context, (tx) => accountGrowthStep(tx, step.id));
    if (out.incomplete) return fail("interrupted");
    if (start.build.purpose === "memory_review" && !reviewAnswer(start.build, out.text))
      return fail("invalid_output");
    if (
      start.build.purpose === "skill_evaluation" &&
      !answersFor(
        start.build.examples.map((e) => e.id),
        out.text,
      )
    )
      return fail("invalid_output");
    answers.push(out.text);
  }
  const confirmed = await db.withTenant(context, async (tx) => {
    const check = await prepareGrowthCall(tx, deps, run, recipe, true);
    if (!check.ok) return check;
    if (check.digest !== steps[0]!.sourceDigest) return refuse("source_changed");
    const finished = await tx
      .update(t)
      .set({ state: "completed", updatedAt: sql`now()` })
      .where(and(inArray(t.id, ids), eq(t.state, "accounted")))
      .returning();
    if (finished.length !== steps.length) return refuse("interrupted");
    return {
      ok: true as const,
      digest: check.digest,
      steps: finished.sort((a, b) => a.purpose.localeCompare(b.purpose)),
      answers,
      data: check.prepared.data,
    };
  });
  return confirmed.ok ? confirmed : fail(confirmed.reason);
}
