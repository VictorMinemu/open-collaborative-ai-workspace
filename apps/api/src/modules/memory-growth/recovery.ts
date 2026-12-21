import { estimateTokens, isGrowthPool, ModelRef } from "@ocw/contracts";
import { memoryGrowthSteps, type Tx } from "@ocw/db";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { type ReportedUsage, recordStandaloneUsage } from "../ai-chat";
import type { Step } from "./claims";
import type { GrowthRun } from "./evidence";
import type { GrowthDeps } from "./index";

type Measurement = NonNullable<Step["usage"]>;
const count = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function measureGrowthReply(out: {
  text: string;
  promptText: string;
  usage: ReportedUsage | null;
}): Measurement {
  const u = out.usage;
  if (!u || !count(u.inputTokens) || !count(u.outputTokens))
    return {
      inputTokens: estimateTokens(out.promptText),
      outputTokens: estimateTokens(out.text),
      estimated: true,
    };
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    estimated: false,
    ...(count(u.cachedInputTokens) ? { cachedInputTokens: u.cachedInputTokens } : {}),
    ...(count(u.reasoningTokens) ? { reasoningTokens: u.reasoningTokens } : {}),
  };
}

/** A measurement can still be settled for a revoked owner. Never re-read credentials
 * or require an enabled preference here. This transaction has no model or prompt. */
export async function accountGrowthStep(tx: Tx, id: string) {
  const t = memoryGrowthSteps;
  const [step] = await tx
    .select()
    .from(t)
    .where(and(eq(t.id, id), isNotNull(t.usage)))
    .for("update");
  if (!step?.usage) return false;
  if (step.state === "accounted" || step.state === "completed") return true;
  if (step.state !== "dispatching" && step.state !== "incomplete") return false;
  const { usage } = step;
  // ADR-0115: a pool step is billed as the plan model the pool chose, on the account that answered (a step's
  // check constraint guarantees both once it has a measurement).
  const pool =
    isGrowthPool(step.model) && step.poolAccountId && step.poolModelId
      ? { accountId: step.poolAccountId, modelId: step.poolModelId }
      : null;
  await recordStandaloneUsage(tx, {
    kind: step.purpose === "baseline" || step.purpose === "candidate" ? "skill_evaluation" : "memory_review",
    subjectId: step.id,
    requesterUserId: step.ownerUserId,
    ...(pool ? { pool: { accountId: pool.accountId } } : {}),
    model: ModelRef.parse(
      pool ? { backend: "chatgpt_plan", provider: "openai", modelId: pool.modelId } : step.model,
    ),
    reported: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      reasoningTokens: usage.reasoningTokens,
    },
    measurementEstimated: usage.estimated,
    chargedAt: new Date(`${step.day}T00:00:00Z`),
    promptText: "",
    outputText: "",
  });
  await tx.update(t).set({ state: "accounted", updatedAt: sql`now()` }).where(eq(t.id, id));
  return true;
}

/** A stale dispatch is ambiguous. Resume only idempotent accounting for known
 * measurements. An undispatched reservation stays reclaimable on its original day. */
export async function reconcileGrowthRun(deps: GrowthDeps, run: GrowthRun) {
  const { organizationId, ownerUserId: userId } = run;
  const ctx = { organizationId, userId };
  const t = memoryGrowthSteps;
  const pending = await deps.core.db.withTenant(ctx, (tx) =>
    tx
      .select({ id: t.id, usage: t.usage })
      .from(t)
      .where(
        and(
          eq(t.runId, run.id),
          eq(t.agentId, run.agentId),
          inArray(t.state, ["dispatching", "accounted", "incomplete"]),
          sql`${t.updatedAt}<now()-interval '2 minutes' and (${t.state}<>'incomplete' or (${t.usage} is not null and not exists(select from app.ai_usage_records u where u.subject_id=${t.id})))`,
        ),
      ),
  );
  for (const step of pending) {
    if (step.usage) await deps.core.db.withTenant(ctx, (tx) => accountGrowthStep(tx, step.id));
    await deps.core.db.withTenant(ctx, (tx) =>
      tx
        .update(t)
        .set({ state: "incomplete", reason: "interrupted", updatedAt: sql`now()` })
        .where(and(eq(t.id, step.id), inArray(t.state, ["dispatching", "accounted"]))),
    );
  }
  return pending.length;
}
