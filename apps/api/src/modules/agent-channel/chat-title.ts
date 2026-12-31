import { AgentChannelChatTitleResult, declaredPrice, estimateCostMicros, Id } from "@ocw/contracts";
import { agents, aiUsageRecords, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { applyCellChatTitle } from "../ai-chat";
import { modelFactsOf } from "../provider-models";
import { cellOf } from "./auth";
import { usageBackend } from "./turn-usage";

const Ok = z.object({ ok: z.literal(true) });

/**
 * ADR-0156: `POST /agent-channel/v1/chat-titles/:requestId/result`, what the bot's own model answered for a chat's name.
 * The model and what it costs are OCW's own record of the bot, like a turn's (`recordTurnUsage`); the cell sends counts.
 */
export function registerChatTitleRoute(scope: App, core: Core): void {
  scope.post(
    "/chat-titles/:requestId/result",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] as string[] }],
        params: z.object({ requestId: Id }),
        body: AgentChannelChatTitleResult,
        response: { 200: Ok },
      },
    },
    async (req) => {
      const { organizationId } = cellOf(req);
      const { requestId } = req.params;
      const applied = await applyCellChatTitle(core, organizationId, requestId, req.body, (tx, chat) =>
        recordTitleUsage(tx, { organizationId, requestId, ...chat }, req.body),
      );
      if (!applied) throw notFound("Unknown chat title request", "unknown_title_request");
      return { ok: true as const };
    },
  );
}

async function recordTitleUsage(
  tx: Tx,
  p: {
    organizationId: string;
    requestId: string;
    conversationId: string;
    agentId: string;
    ownerUserId: string;
  },
  { usage }: AgentChannelChatTitleResult,
): Promise<void> {
  if (!usage) return;
  const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens } = usage;
  if (!inputTokens && !outputTokens) return;
  const [bot] = await tx
    .select({ provider: agents.modelProvider, modelId: agents.modelId })
    .from(agents)
    .where(eq(agents.id, p.agentId));
  if (!bot) return;
  const counts = { inputTokens, outputTokens, cachedInputTokens, reasoningTokens };
  const backend = await usageBackend(tx, bot.provider);
  const price =
    backend === "org_key" || backend === "mock"
      ? estimateCostMicros(
          backend,
          bot.provider,
          bot.modelId,
          counts,
          declaredPrice(await modelFactsOf(tx, bot.provider, bot.modelId)),
        )
      : { costMicrosUsd: null, priceRef: null };
  await tx
    .insert(aiUsageRecords)
    .values({
      organizationId: p.organizationId,
      kind: "agent_chat_title",
      subjectId: p.requestId,
      conversationId: p.conversationId,
      requesterUserId: p.ownerUserId,
      backend,
      provider: bot.provider,
      modelId: bot.modelId,
      ...counts,
      estimated: false,
      ...price,
    })
    .onConflictDoNothing({
      target: [aiUsageRecords.subjectId, aiUsageRecords.kind],
      where: sql`subject_id is not null`,
    });
}
