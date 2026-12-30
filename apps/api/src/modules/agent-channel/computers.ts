import {
  AgentChannelComputer,
  AgentChannelComputerResponse,
  BUILTIN_TOOLS,
  COMPUTER_FLAGS,
} from "@ocw/contracts";
import { agents, agentTurns, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { cellOf } from "./auth";
import { auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { offerComputerCard } from "./computer-card";
import { isOneHumanDm } from "./memory-files";

const TOOL = BUILTIN_TOOLS.computer;

/**
 * ADR-0185: `POST /agent-channel/v1/computers` (`ocw_computer`). Decided on the stored turn as its human: a live turn of
 * a personal agent, in its owner's private chat, that was offered the tool. It only shows the person a card, so a turn
 * that read outside content keeps it (as `ocw_ask`), and the next turn starts with the same marks. Ids only in every
 * record: never a computer's or a folder's name.
 */
export function registerComputerRoutes(scope: App, deps: { core: Core; perms: PermissionService }): void {
  const { core, perms } = deps;
  scope.post(
    "/computers",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] as string[] }],
        body: AgentChannelComputer,
        response: { 200: AgentChannelComputerResponse },
      },
    },
    async (req): Promise<AgentChannelComputerResponse> => {
      const { body } = req;
      const cell = cellOf(req);
      const metadata = {
        eventId: body.eventId,
        need: body.need,
        ...(body.deviceId ? { deviceId: body.deviceId } : {}),
      };
      const unknown = () => notFound("No delivered turn of this bot has that id", "unknown_turn");
      const unknownIn = (tx: Tx) =>
        auditUnknownTurn(tx, core, { cell, tool: TOOL, metadata, reason: "unknown_turn" });
      const userId = await core.db.withTenant({ organizationId: cell.organizationId }, async (tx) => {
        const [turn] = await tx
          .select({ userId: agentTurns.userId })
          .from(agentTurns)
          .where(and(eq(agentTurns.eventId, body.eventId), eq(agentTurns.agentId, body.agentId)));
        if (!turn) await unknownIn(tx);
        return turn?.userId;
      });
      if (!userId) throw unknown();
      const answer = await core.db.withTenant(
        { organizationId: cell.organizationId, userId },
        async (tx): Promise<AgentChannelComputerResponse | null> => {
          await tx
            .select({ eventId: agentTurns.eventId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId))
            .for("update");
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.userId !== userId || turn.doneAt || turn.replyMessageId || turn.privateKind) {
            await unknownIn(tx);
            return null;
          }
          const [bot] = await tx.select().from(agents).where(eq(agents.id, body.agentId));
          const owner =
            bot?.ownerUserId === userId &&
            bot.scope === "personal" &&
            !bot.deletedAt &&
            bot.status === "ready" &&
            (await isOneHumanDm(tx, turn.conversationId, userId));
          const reason = !owner ? "not_owner_turn" : turn.tools.includes(TOOL) ? null : "not_in_turn";
          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: COMPUTER_FLAGS,
            sourceKind: "builtin",
            sourceId: null,
            web: false,
            target: null,
            metadata,
            reason,
            // Showing the person a card is asking, not acting: what they then do is their own gesture.
            ...(turn.tainted ? { outsideContent: true } : {}),
            sessionOutputExempt: true,
          });
          if (!claim.allowed) {
            if (claim.reason === "turn_stopped") return null;
            return {
              status: "refused",
              code: reason ?? (claim.reason === "tainted" ? "tainted" : "cap_reached"),
            };
          }
          return offerComputerCard(tx, { core, perms }, turn, body);
        },
      );
      if (!answer) throw unknown();
      return answer;
    },
  );
}
