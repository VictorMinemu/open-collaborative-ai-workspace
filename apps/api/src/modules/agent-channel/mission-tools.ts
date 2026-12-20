import {
  AgentChannelMissionProgress,
  AgentChannelMissionProgressResponse,
  AgentChannelMissionPropose,
  AgentChannelMissionProposeResponse,
  BUILTIN_TOOLS as T,
} from "@ocw/contracts";
import { messages } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { App, Core } from "../../core";
import { cellOf } from "./auth";
import { backgroundCommand, refusedBackground } from "./background-command";
import { refreshTaskCard } from "./task-card";
import { taskThreadKey } from "./task-offer";

export function registerMissionTools(scope: App, core: Core) {
  const tags = ["agent-channel"],
    security = [{ cellToken: [] as string[] }],
    config = { authz: "cell" as const };
  scope.post(
    "/missions/propose",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelMissionPropose,
        response: { 200: AgentChannelMissionProposeResponse },
      },
    },
    async (req) =>
      backgroundCommand(
        core,
        cellOf(req),
        T.missionPropose,
        req.body,
        async (tx, { turn, task, repeated }) => {
          if (!core.missionCommands || task || !["mention", "reply_mode"].includes(turn.originKind))
            return refusedBackground("not_in_turn");
          const { messageId, conversationId, agentId, userId } = turn;
          const [source] = await tx
            .select({ root: messages.threadId })
            .from(messages)
            .where(
              and(
                eq(messages.id, messageId),
                eq(messages.conversationId, conversationId),
                eq(messages.authorKind, "user"),
                eq(messages.authorId, userId),
                isNull(messages.deletedAt),
              ),
            )
            .for("share");
          if (!source) return refusedBackground("source_unavailable");
          const rootMessageId = taskThreadKey(turn.conversationKind, source.root ?? messageId);
          const proposed = await core.missionCommands.propose(
            tx,
            { conversationId, rootMessageId },
            req.body,
          );
          if (!repeated)
            await core.chatAgent.postAgentMessageIn(tx, {
              agentId,
              conversationId,
              threadRootId: rootMessageId,
              body: `[Review mission](/agent/${agentId}/missions/${proposed.missionId}) · Waiting for your decision.`,
              onBehalfOfUserId: userId,
              idempotencyKey: `mission:${proposed.missionId}:review`,
            });
          return proposed;
        },
      ),
  );
  scope.post(
    "/missions/progress",
    {
      config,
      schema: {
        tags,
        security,
        body: AgentChannelMissionProgress,
        response: { 200: AgentChannelMissionProgressResponse },
      },
    },
    async (req) =>
      backgroundCommand(core, cellOf(req), T.missionProgress, req.body, async (tx, { task, repeated }) => {
        if (!core.missionCommands || !task?.missionAttached) return refusedBackground("not_in_turn");
        const result = await core.missionCommands.progress(tx, task.id, req.body);
        if (result.ok && !repeated) await refreshTaskCard(tx, core, task);
        return result;
      }),
  );
}
