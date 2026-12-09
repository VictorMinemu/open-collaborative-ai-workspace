import {
  AGENT_CHAT_OPEN_DAILY_CAP,
  AgentChannelChatOpen,
  AgentChannelChatOpenResponse,
  BUILTIN_TOOLS,
  CHAT_OPEN_FLAGS,
  CHAT_OPEN_SENTENCES,
  type ChatOpenRefusal,
  ORIGIN_DEFAULT_EMOJI,
} from "@ocw/contracts";
import { agentChats, agents, agentTurns, type Tx } from "@ocw/db";
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { createAgentChat } from "../chat";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";

/**
 * Phase 07.23 (D-03, D-12, D-14; AGS-02): `POST /agent-channel/v1/chats/open` (`ocw_chat_open`), the one way a personal
 * agent opens a new chat with its owner for new work. The body names the turn, the agent, the bot's key and the chat's
 * title, emoji and first message (strict: no owner, conversation or person can be expressed); the owner is the stored
 * turn's human, checked against the agent's own `owner_user_id`.
 *
 * Order (the 07.17 conversation-open two-transaction pattern):
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization (RLS hides another organization's;
 *   else 404 `unknown_turn`, recorded by `auditUnknownTurn`).
 * - tx1, AS the turn's human: the live turn (a stopped or unreadable turn is 404, plan 19) → the tool on the turn
 *   (`not_in_turn`) → a personal agent (`not_personal`) → a turn run for its owner (`not_owner_turn`) → an enabled agent
 *   (`agent_off`) → under the agent's chat-open lock: the same key on the same turn answers the chat it opened
 *   (`created: false`, counted once) → today's chats under `AGENT_CHAT_OPEN_DAILY_CAP` (`cap_reached`) → the claim
 *   (`CHAT_OPEN_FLAGS`; on a tainted turn `outsideContent`, D-14: the target is the owner's own private chat) → the chat
 *   (`createAgentChat`, origin = the turn, `tainted` = the turn's taint) → the agent's first message through chat's own
 *   post path, carrying the turn's origin → `agent.chat.opened`. All in one transaction: nothing is half-opened.
 *
 * D-12: no turn is started in the new chat; the owner's reply continues the work there. A refusal before the claim is a
 * denied `agent_tool_calls` row (the turn is not counted) and its `bot.tool_call` audit; every refusal answers 200
 * `{ ok: false, code, sentence }` with the fixed sentence. Ids only in every record and log line: never the title or
 * the message (T-07.23-26-04).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const OPEN = BUILTIN_TOOLS.chatOpen;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Answer = AgentChannelChatOpenResponse | typeof UNKNOWN;

const refusal = (code: ChatOpenRefusal): AgentChannelChatOpenResponse => ({
  ok: false,
  code,
  sentence: CHAT_OPEN_SENTENCES[code],
});

export function registerChatOpenRoute(scope: App, core: Core): void {
  /** A refusal decided before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: { cell: CellPrincipal; turn: AgentTurnRow; metadata: Record<string, unknown>; code: ChatOpenRefusal },
  ): Promise<AgentChannelChatOpenResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: OPEN,
      flags: CHAT_OPEN_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
    });
    return refusal(p.code);
  }

  scope.post(
    "/chats/open",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelChatOpen,
        response: { 200: AgentChannelChatOpenResponse },
      },
    },
    async (req): Promise<AgentChannelChatOpenResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the key, the title or the message.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: OPEN, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<typeof UNKNOWN | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx);
          return { userId: turn.userId };
        },
      );
      if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

      // tx1, as the turn's human (the owner, once checked: `createAgentChat` runs as its owner only).
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(OPEN)) return refuse(tx, { ...base, code: "not_in_turn" });
          const [agent] = await tx
            .select({
              scope: agents.scope,
              ownerUserId: agents.ownerUserId,
              status: agents.status,
              deletedAt: agents.deletedAt,
            })
            .from(agents)
            .where(eq(agents.id, turn.agentId))
            .limit(1);
          if (!agent || agent.deletedAt !== null) return unknownTurn(tx);
          if (agent.scope !== "personal" || agent.ownerUserId === null) {
            return refuse(tx, { ...base, code: "not_personal" });
          }
          // T-07.23-26-01: the chat is always with the agent's owner, so only a turn run for that owner may open one.
          if (turn.userId !== agent.ownerUserId) return refuse(tx, { ...base, code: "not_owner_turn" });
          if (agent.status === "disabled") return refuse(tx, { ...base, code: "agent_off" });

          // One agent's opens serialise here: the idempotent lookup and the daily count below are read under it, so two
          // concurrent calls never both pass the cap (T-07.23-26-02).
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:chat-open:${turn.agentId}`}))`);
          const openKey = `${turn.eventId}:${body.key}`;
          const [existing] = await tx
            .select({ conversationId: agentChats.conversationId })
            .from(agentChats)
            .where(and(eq(agentChats.agentId, turn.agentId), eq(agentChats.openKey, openKey)))
            .limit(1);
          // A retried call (the plugin's content key, or a new dispatch of the same turn) answers the same chat and
          // is not counted again.
          if (existing) return { ok: true, conversationId: existing.conversationId, created: false };

          const [today] = await tx
            .select({ n: count() })
            .from(agentChats)
            .where(
              and(
                eq(agentChats.agentId, turn.agentId),
                eq(agentChats.originKind, "chat_open"),
                gte(agentChats.createdAt, sql`date_trunc('day', now())`),
              ),
            );
          if (Number(today?.n ?? 0) >= AGENT_CHAT_OPEN_DAILY_CAP) {
            return refuse(tx, { ...base, code: "cap_reached" });
          }

          // D-14: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside
          // content either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: OPEN,
            flags: CHAT_OPEN_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // D-14: a tainted turn still opens, in the owner's own private chat only; the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            // Stopped after `liveTurn` read it (plan 19): the turn is gone for every route.
            if (claimed.reason === "turn_stopped") return UNKNOWN;
            // The per-turn cap or a Work Zone session read: the tool is not for this turn any more.
            return refusal("not_in_turn");
          }

          const chat = await createAgentChat(
            tx,
            { audit: core.audit, realtime: core.realtime },
            {
              agentId: turn.agentId,
              ownerUserId: turn.userId,
              title: body.title,
              titleSource: "agent",
              emoji: body.emoji ?? ORIGIN_DEFAULT_EMOJI.chat_open,
              originKind: "chat_open",
              originRef: turn.eventId,
              openKey,
              tainted,
            },
          );
          // The agent's first message, through chat's own checks, events (the owner's `agent_chat.updated`, the
          // notification) and audit; it carries the opening turn's origin and starts no turn (D-12).
          await core.chatAgent.postAgentMessageIn(tx, {
            agentId: turn.agentId,
            conversationId: chat.conversationId,
            threadRootId: null,
            body: body.message,
            idempotencyKey: `chat_open:${openKey}`,
            onBehalfOfUserId: turn.userId,
            origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
          });
          await core.audit.record(tx, {
            ...cellAuditBase(cell),
            action: "agent.chat.opened",
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            resourceType: "conversation",
            resourceId: chat.conversationId,
            result: "success",
            metadata: {
              agentId: turn.agentId,
              conversationId: chat.conversationId,
              eventId: turn.eventId,
              outsideContent: tainted,
            },
          });
          return { ok: true, conversationId: chat.conversationId, created: chat.created };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
