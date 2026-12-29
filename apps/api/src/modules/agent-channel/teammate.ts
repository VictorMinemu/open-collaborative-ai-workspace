import {
  AgentChannelTeammate,
  BUILTIN_TOOLS,
  TEAMMATE_FLAGS,
  TeammateToolResult,
  type TurnToolFlags,
} from "@ocw/contracts";
import { agents, agentTurns, messages, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { App, Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";

/**
 * ADR-0151: `POST /agent-channel/v1/teammate` (`ocw_teammate`), messages between people through their agents. The body
 * names the turn, the agent and the call; who acts is the stored turn's human, and only while the agent is theirs.
 *
 * tx0, user-less: the turn of this agent in the cell's organization. tx1, as the turn's human: the live turn, the tool
 * on it, the agent's owner, the claim, and the module that owns the requests, all in one transaction. A tainted turn may
 * call it (`outsideContent`, audited): what counts as the person's word is read here from their stored message and
 * checked there, so nothing a colleague wrote can speak for them.
 */

const TOOL = BUILTIN_TOOLS.teammate;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
/** Reading the list brings in colleagues' words and changes nothing. */
const LIST_FLAGS: TurnToolFlags = { untrustedOutput: true, sideEffecting: false };

/**
 * The message the person typed for this turn, or null. An answer to a question card does not count: the agent wrote
 * its options. Neither does a message another program sent in their name.
 */
async function ownMessage(tx: Tx, turn: AgentTurnRow): Promise<string | null> {
  if (turn.originKind !== "mention" && turn.originKind !== "reply_mode") return null;
  const [message] = await tx
    .select({ body: messages.body, clientKind: messages.clientKind })
    .from(messages)
    .where(
      and(
        eq(messages.id, turn.messageId),
        eq(messages.conversationId, turn.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, turn.userId),
        isNull(messages.deletedAt),
      ),
    )
    .limit(1);
  return message && message.clientKind !== "agent" ? message.body : null;
}

export function registerTeammateRoute(scope: App, core: Core): void {
  scope.post(
    "/teammate",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] as string[] }],
        body: AgentChannelTeammate,
        response: { 200: TeammateToolResult },
      },
    },
    async (req): Promise<TeammateToolResult> => {
      const { eventId, agentId, call } = req.body;
      const cell = cellOf(req);
      // Ids and codes only: never a name, a message or an answer.
      const metadata = {
        eventId,
        action: call.action,
        ...(call.action === "reply" ? { requestId: call.requestId, outcome: call.outcome } : {}),
      };
      const unknown = (tx: Tx) =>
        auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
      const userId = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx) => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, eventId));
          if (turn?.agentId === agentId) return turn.userId;
          await unknown(tx);
          return null;
        },
      );
      if (!userId) throw notFound(UNKNOWN_TURN, "unknown_turn");
      const out = await core.db.withTenant({ organizationId: cell.organizationId, userId }, async (tx) => {
        const turn = await liveTurn(tx, core, { eventId, agentId }, "update");
        if (!turn) {
          await unknown(tx);
          return "unknown_turn" as const;
        }
        const [agent] = await tx
          .select({ scope: agents.scope, ownerUserId: agents.ownerUserId, status: agents.status })
          .from(agents)
          .where(and(eq(agents.id, agentId), isNull(agents.deletedAt)))
          .limit(1);
        const owned =
          agent?.scope === "personal" && agent.ownerUserId === turn.userId && agent.status !== "disabled";
        const claim = await claimToolCall(tx, core, {
          cell,
          turn,
          tool: TOOL,
          flags: call.action === "list" ? LIST_FLAGS : TEAMMATE_FLAGS,
          web: false,
          sourceKind: "builtin",
          sourceId: null,
          target: null,
          reason:
            !turn.tools.includes(TOOL) || turn.privateKind || !owned || !core.personRequests
              ? "not_in_turn"
              : null,
          metadata,
          // A run that spent its calls can still give its one answer; the request's own state allows only one.
          ownTurnCap: call.action === "reply",
          ...(turn.tainted ? { outsideContent: true } : {}),
        });
        if (!claim.allowed || !core.personRequests) return claim.reason ?? "not_in_turn";
        return core.personRequests.call(tx, { turn, call, own: await ownMessage(tx, turn) });
      });
      if (out === "unknown_turn" || out === "turn_stopped") throw notFound(UNKNOWN_TURN, "unknown_turn");
      if (typeof out === "string") throw conflict("This tool is not available on this turn.", out);
      return out;
    },
  );
}
