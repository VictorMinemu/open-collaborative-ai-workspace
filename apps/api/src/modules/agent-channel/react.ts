import { AgentChannelReact, AgentChannelReactResponse, BUILTIN_TOOLS } from "@ocw/contracts";
import { agents, agentTurns } from "@ocw/db";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { prepareAgentReaction } from "../chat";
import { createPermissionService } from "../organization";
import { cellOf } from "./auth";
import { auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";

/** A reaction is a chat action on the turn's human message. It has no recipient field, outside-content
 * exemption, arbitrary text or ability to create a turn. The same chat lock serializes all reactors. */
export function registerReactionTool(scope: App, core: Core): void {
  const perms = createPermissionService(core);
  const tool = BUILTIN_TOOLS.react;
  const unknown = () => notFound("No live turn of this bot has that id", "unknown_turn");
  scope.post(
    "/reactions",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] as string[] }],
        body: AgentChannelReact,
        response: { 200: AgentChannelReactResponse },
      },
    },
    async (req): Promise<AgentChannelReactResponse> => {
      const cell = cellOf(req);
      const { eventId, agentId, emoji } = req.body;
      const metadata = { eventId };
      const organizationId = cell.organizationId;
      const userId = await core.db.withTenant({ organizationId }, async (tx) => {
        const [row] = await tx
          .select({ userId: agentTurns.userId })
          .from(agentTurns)
          .where(and(eq(agentTurns.agentId, agentId), eq(agentTurns.eventId, eventId)))
          .limit(1);
        if (!row) await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata });
        return row?.userId;
      });
      if (!userId) throw unknown();
      const result = await core.db.withTenant(
        { organizationId, userId },
        async (tx): Promise<AgentChannelReactResponse | null> => {
          const turn = await liveTurn(tx, core, req.body);
          if (!turn || turn.userId !== userId || turn.doneAt) {
            await auditUnknownTurn(tx, core, { cell, tool, reason: "unknown_turn", metadata });
            return null;
          }
          const [active] = await tx
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.id, agentId), isNull(agents.deletedAt), ne(agents.status, "disabled")))
            .limit(1);
          const offered = turn.tools.includes(tool);
          const add = active && offered ? await prepareAgentReaction(tx, core, perms, turn, emoji) : null;
          const reason = !offered ? "not_in_turn" : !add ? "not_allowed" : null;
          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool,
            flags: { untrustedOutput: false, sideEffecting: true },
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason,
            metadata,
          });
          if (!claim.allowed || !add)
            return {
              ok: false,
              code:
                reason ??
                (claim.reason === "tainted"
                  ? "tainted"
                  : claim.reason === "cap_reached"
                    ? "cap_reached"
                    : "not_allowed"),
            };
          await add();
          await finishToolCall(tx, core, {
            cell,
            callId: claim.callId,
            status: "ok",
            durationMs: 0,
            metadata,
          });
          return { ok: true };
        },
      );
      if (!result) throw unknown();
      return result;
    },
  );
}
