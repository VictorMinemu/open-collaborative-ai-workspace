import {
  type AiBackend,
  type AiUsage,
  declaredPrice,
  estimateCostMicros,
  estimateTokens,
  type ModelProviderKind,
  type ModelRef,
} from "@ocw/contracts";
import { aiUsageDaily, aiUsageRecords, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { NoticeWriter } from "../../lib/notices";
import { utcDay } from "../bot-capabilities";
import { loadAiChatPolicy } from "../model-gateway";
import { modelFactsOf } from "../provider-models";
import type { GenerationRow } from "./dto";
import { usageDto } from "./dto";
import { capsOf } from "./limits";
import { recordBudgetCrossings } from "./usage-thresholds";

/**
 * D-06, AICHAT-07: exactly one immutable usage record per generation and kind (append-only table, unique
 * `(generation_id, kind)`), whatever the outcome (completed, stopped, interrupted, failed; chat or title).
 * Provider-reported counts when present (AI SDK 7: `inputTokens` is the total input, cache reads included and
 * reported apart as `cachedInputTokens`); otherwise an estimate (`estimated: true`, ceil(chars / 4)) from the prompt
 * and the text produced. Cost from the sourced price table: null on a member's plan (it costs the organization
 * nothing) and for unpriced models, 0 on the mock. In the SAME transaction, today's counters of the requester
 * (`ai_usage_daily`, one row per member, UTC day and backend class) gain the tokens and cost; the generation counter
 * itself is consumed at send time (limits.ts). A retried finalize adds nothing.
 */

/** The daily-counter class of a backend: the mock counts as an organization model (with no cost). */
export function backendClassOf(backend: AiBackend): "org_key" | "chatgpt_plan" {
  return backend === "chatgpt_plan" ? "chatgpt_plan" : "org_key";
}
export interface ReportedUsage {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  cachedInputTokens: number | undefined;
  reasoningTokens: number | undefined;
}

export async function recordUsage(
  tx: Tx,
  input: {
    generation: GenerationRow;
    kind: "chat" | "title";
    /** The model that ran, when it is not the generation's own (a title on the backend's small model, 05-10). */
    model?: ModelRef;
    reported: ReportedUsage | null;
    /** Text sent and received, for the estimate when the provider reported nothing. */
    promptText: string;
    outputText: string;
  },
): Promise<AiUsage> {
  const g = input.generation;
  const m = input.model ?? { backend: g.backend, provider: g.provider, modelId: g.modelId };
  const measured = await measure(tx, m, input);
  const [row] = await tx
    .insert(aiUsageRecords)
    .values({
      organizationId: tenantOf(tx).organizationId,
      generationId: g.id,
      kind: input.kind,
      requesterUserId: g.requesterUserId,
      conversationId: g.conversationId,
      messageId: g.assistantMessageId,
      ...measured,
    })
    .onConflictDoNothing({ target: [aiUsageRecords.generationId, aiUsageRecords.kind] })
    .returning();
  if (row) {
    await addToToday(
      tx,
      { userId: g.requesterUserId, at: new Date(g.startedAt), backend: g.backend as AiBackend },
      row,
    );
    return usageDto(row);
  }
  // Already recorded (a retried finalize): the first record stands.
  const [existing] = await tx
    .select()
    .from(aiUsageRecords)
    .where(and(eq(aiUsageRecords.generationId, g.id), eq(aiUsageRecords.kind, input.kind)))
    .limit(1);
  if (!existing) throw new Error("usage record missing after conflict");
  return usageDto(existing);
}

/**
 * Phase 07.6 (D-05, D-06, P-16): the usage record of a model call that is not a chat generation: a digest's summary
 * (`digest`, subject = the automation run) or a Work Zone session's memory summary (`session_summary`, subject = the
 * session; a later summary of new work in the same session uses its own subject id, `summarySubjectId`), or (Phase
 * 07.23, D-04) an agent chat's title and emoji (`agent_chat_title`, subject = the chat's conversation; the usage
 * report counts it with the AI chat titles, `usage-routes.ts`). Same estimate,
 * price table and daily counters as `recordUsage`, billed to `requesterUserId`. Idempotent on (subject_id, kind): a
 * retried job adds nothing, and the first record stands. ADR-0115: a memory growth call on the organization's
 * subscription pool (`pool`) is recorded as `pool_chatgpt` with the account it ran on, no price and no daily counter
 * (the subscription is no person's quota and no organization-key spend), as a pool title is (ADR-0114).
 */
export async function recordStandaloneUsage(
  tx: Tx,
  i: {
    kind: "digest" | "session_summary" | "agent_chat_title" | "memory_review" | "skill_evaluation";
    subjectId: string;
    /** ADR-0115: the pool account the call ran on; `model` is then the plan model the pool chose. */
    pool?: { accountId: string };
    /** A durable token measurement recovered without persisting a prompt. */
    measurementEstimated?: boolean;
    chargedAt?: Date;
    requesterUserId: string;
    model: ModelRef;
    reported: ReportedUsage | null;
    promptText: string;
    outputText: string;
  },
): Promise<AiUsage> {
  const [row] = await tx
    .insert(aiUsageRecords)
    .values({
      organizationId: tenantOf(tx).organizationId,
      generationId: null,
      kind: i.kind,
      requesterUserId: i.requesterUserId,
      conversationId: null,
      messageId: null,
      subjectId: i.subjectId,
      ...(await measure(tx, i.model, i)),
      ...(i.pool ? { backend: "pool_chatgpt", poolAccountId: i.pool.accountId } : {}),
    })
    .onConflictDoNothing({
      target: [aiUsageRecords.subjectId, aiUsageRecords.kind],
      where: sql`subject_id is not null`,
    })
    .returning();
  if (row && i.pool) return usageDto(row);
  if (row) {
    await addToToday(
      tx,
      { userId: i.requesterUserId, at: i.chargedAt ?? new Date(), backend: i.model.backend },
      row,
    );
    return usageDto(row);
  }
  const [existing] = await tx
    .select()
    .from(aiUsageRecords)
    .where(and(eq(aiUsageRecords.subjectId, i.subjectId), eq(aiUsageRecords.kind, i.kind)))
    .limit(1);
  if (!existing) throw new Error("usage record missing after conflict");
  return usageDto(existing);
}

/** Tokens (reported, else estimated from the text) and cost of one model call on `m`. */
async function measure(
  tx: Tx,
  m: { backend: AiBackend; provider: string; modelId: string },
  input: {
    reported: ReportedUsage | null;
    promptText: string;
    outputText: string;
    measurementEstimated?: boolean;
  },
) {
  const r = input.reported;
  const reported = r !== null && typeof r.inputTokens === "number" && typeof r.outputTokens === "number";
  const inputTokens = reported ? (r?.inputTokens ?? 0) : estimateTokens(input.promptText);
  const outputTokens = reported ? (r?.outputTokens ?? 0) : estimateTokens(input.outputText);
  const cachedInputTokens = reported ? (r?.cachedInputTokens ?? null) : null;
  const reasoningTokens = reported ? (r?.reasoningTokens ?? null) : null;
  const cost = estimateCostMicros(
    m.backend,
    m.provider as ModelProviderKind,
    m.modelId,
    { inputTokens, outputTokens, cachedInputTokens },
    m.backend === "org_key" ? declaredPrice(await modelFactsOf(tx, m.provider, m.modelId)) : null,
  );
  return {
    backend: m.backend,
    provider: m.provider,
    modelId: m.modelId,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningTokens,
    estimated: !reported || input.measurementEstimated === true,
    costMicrosUsd: cost.costMicrosUsd,
    priceRef: cost.priceRef,
  };
}

/** Adds one record's tokens and cost to the requester's counters of that UTC day and backend class (one upsert). */
export async function addToToday(
  tx: Tx,
  who: {
    userId: string;
    at: Date;
    backend: AiBackend;
    notices?: NoticeWriter | undefined;
    private?: boolean;
  },
  r: { inputTokens: number; outputTokens: number; costMicrosUsd: number | null },
): Promise<void> {
  const cost = r.costMicrosUsd ?? 0;
  const [updated] = await tx
    .insert(aiUsageDaily)
    .values({
      organizationId: tenantOf(tx).organizationId,
      userId: who.userId,
      day: utcDay(who.at),
      backendClass: backendClassOf(who.backend),
      generations: 0,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costMicrosUsd: cost,
    })
    .onConflictDoUpdate({
      target: [aiUsageDaily.organizationId, aiUsageDaily.userId, aiUsageDaily.day, aiUsageDaily.backendClass],
      set: {
        inputTokens: sql`${aiUsageDaily.inputTokens} + ${r.inputTokens}`,
        outputTokens: sql`${aiUsageDaily.outputTokens} + ${r.outputTokens}`,
        costMicrosUsd: sql`${aiUsageDaily.costMicrosUsd} + ${cost}`,
      },
    })
    .returning({ spend: aiUsageDaily.costMicrosUsd });
  if (updated && who.backend === "org_key" && cost > 0) {
    const policy = await loadAiChatPolicy(tx);
    const { costMicros } = capsOf(policy, "org_key");
    await recordBudgetCrossings(tx, {
      userId: who.userId,
      policyDay: utcDay(who.at),
      budget: "org_key.cost",
      used: updated.spend,
      limit: costMicros,
      enabled: policy.orgKeysEnabled,
      notices: who.notices,
      private: who.private,
    });
  }
}
