import {
  type AgentAggregateUsage,
  declaredPrice,
  estimateCostMicros,
  isSubscriptionProvider,
  ModelProviderKind,
} from "@ocw/contracts";
import { agents, aiUsageRecords, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { claudePoolServesBots } from "../agent";
import { modelFactsOf } from "../provider-models";
import type { AgentTurnRow } from "./claim";

/** OCW's model ids are authoritative. Cell aliases and model hints cannot select a price or a backend. */
export async function turnModel(tx: Tx, turn: AgentTurnRow) {
  if (turn.modelRef) {
    const slash = turn.modelRef.indexOf("/");
    return {
      provider: ModelProviderKind.parse(turn.modelRef.slice(0, slash)),
      modelId: turn.modelRef.slice(slash + 1),
    };
  }
  // Turns already in progress when the migration ran have no snapshot.
  const [bot] = await tx
    .select({ provider: agents.modelProvider, modelId: agents.modelId })
    .from(agents)
    .where(eq(agents.id, turn.agentId));
  return bot;
}

export async function usageBackend(tx: Tx, provider: ModelProviderKind) {
  if (provider === "mock") return "mock";
  if (isSubscriptionProvider(provider)) return "pool_chatgpt";
  if (provider === "anthropic" && (await claudePoolServesBots(tx))) return "pool_claude";
  return "org_key";
}

/** One sum per event id. Only the four bounded counts come from the cell. */
export async function recordTurnUsage(tx: Tx, turn: AgentTurnRow, usage: AgentAggregateUsage) {
  const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens } = usage;
  if (!inputTokens && !outputTokens && !cachedInputTokens && !reasoningTokens) return;
  const model = await turnModel(tx, turn);
  if (!model) return;
  const { provider, modelId } = model;
  const counts = { inputTokens, outputTokens, cachedInputTokens, reasoningTokens };
  const backend = await usageBackend(tx, provider);
  const price =
    backend === "org_key" || backend === "mock"
      ? estimateCostMicros(
          backend,
          provider,
          modelId,
          counts,
          declaredPrice(await modelFactsOf(tx, provider, modelId)),
        )
      : { costMicrosUsd: null, priceRef: null };
  await tx
    .insert(aiUsageRecords)
    .values({
      organizationId: tenantOf(tx).organizationId,
      kind: "agent_turn",
      subjectId: turn.eventId,
      conversationId: turn.conversationId,
      requesterUserId: turn.userId,
      backend,
      provider,
      modelId,
      ...counts,
      estimated: false,
      ...price,
    })
    .onConflictDoNothing({
      target: [aiUsageRecords.subjectId, aiUsageRecords.kind],
      where: sql`subject_id is not null`,
    });
}
