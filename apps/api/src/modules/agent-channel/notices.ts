import {
  AgentChannelNotice,
  AgentChannelNoticeResponse,
  BUILTIN_TOOLS,
  composeNoticeTitle,
  NOTICE_FLAGS,
  NOTICE_LIMITS,
  NOTICE_SENTENCES,
  type NoticeRefusal,
} from "@ocw/contracts";
import { agents, agentTurns, notices, type Tx } from "@ocw/db";
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";

/**
 * Phase 07.24 (D-05, D-06, D-09, D-25, D-29, D-31; AGS2-02): `POST /agent-channel/v1/notices` (`ocw_notice`), the one
 * way a personal agent tells its owner something that needs no reply, as an `agent.notice` in the owner's notices. The
 * body names the turn, the agent and the text (strict: no person, title or kind can be expressed); the recipient is
 * always the stored turn's human, checked against the agent's own `owner_user_id`.
 *
 * Order (the 07.23 chat-open two-transaction pattern):
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization (RLS hides another organization's;
 *   else 404 `unknown_turn`, recorded by `auditUnknownTurn`).
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → the tool on the turn (`not_in_turn`) → a
 *   personal agent (`not_personal`) → a turn run for its owner (`not_owner_turn`) → an enabled agent (`agent_off`) →
 *   under the agent's notice lock, today's written notices under `NOTICE_LIMITS.perBotPerDay` (`notice_cap`) → the
 *   claim (`NOTICE_FLAGS`; on a turn that read outside content `outsideContent`, D-31: a note to one's own owner is not
 *   acting on the outside world) → the notice through the one writer (`core.notices`, lib/notices.ts; title
 *   "Note from {Agent}", the text as its plain-text body, the turn as its source, linked to the turn's conversation) →
 *   `agent.notice.sent`. One transaction.
 *
 * When the writer writes nothing (the owner muted agent notes, or is no longer a member) the call still succeeds:
 * `{ ok: true, noticeId: null, delivered: false }`, no event, and the audit says `noticeId: null`. A refusal before the
 * claim is a denied `agent_tool_calls` row (the turn is not counted) and its `bot.tool_call` audit; every refusal answers
 * 200 `{ ok: false, code, sentence }` with the fixed sentence. Ids and flags only in every record and log line: never
 * the text or the title (T-0724-14-I2).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.notice;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Answer = AgentChannelNoticeResponse | typeof UNKNOWN;

const refusal = (code: NoticeRefusal): AgentChannelNoticeResponse => ({
  ok: false,
  code,
  sentence: NOTICE_SENTENCES[code],
});

export function registerNoticeRoutes(scope: App, core: Core): void {
  // The seam set in app.ts; a hand-built core (tests) gets the same writer.
  const writer = core.notices ?? createNoticeWriter(core);

  /** A refusal decided before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: { cell: CellPrincipal; turn: AgentTurnRow; metadata: Record<string, unknown>; code: NoticeRefusal },
  ): Promise<AgentChannelNoticeResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: NOTICE_FLAGS,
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
    "/notices",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelNotice,
        response: { 200: AgentChannelNoticeResponse },
      },
    },
    async (req): Promise<AgentChannelNoticeResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the text.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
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

      // tx1, as the turn's human (the owner, once checked: the notice is theirs).
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "not_in_turn" });
          const [agent] = await tx
            .select({
              name: agents.name,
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
          // T-0724-14-E: the notice always goes to the agent's owner, so only a turn run for that owner may send one.
          if (turn.userId !== agent.ownerUserId) return refuse(tx, { ...base, code: "not_owner_turn" });
          if (agent.status === "disabled") return refuse(tx, { ...base, code: "agent_off" });

          // T-0724-14-D: one agent's notices serialise here, so the daily count below is read under it and two
          // concurrent calls never both pass the cap. Only notices actually written count (a muted call does not).
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:notice:${turn.agentId}`}))`);
          const [today] = await tx
            .select({ n: count() })
            .from(notices)
            .where(
              and(
                eq(notices.userId, turn.userId),
                eq(notices.agentId, turn.agentId),
                eq(notices.kind, "agent.notice"),
                gte(notices.createdAt, sql`date_trunc('day', now())`),
              ),
            );
          if (Number(today?.n ?? 0) >= NOTICE_LIMITS.perBotPerDay) {
            return refuse(tx, { ...base, code: "notice_cap" });
          }

          // D-31: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside
          // content either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const outsideContent = fresh?.tainted === true;
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: NOTICE_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // D-31: a note to the agent's own owner is allowed after outside content; the audit says so.
            ...(outsideContent ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            // Stopped after `liveTurn` read it: the turn is gone for every route.
            if (claimed.reason === "turn_stopped") return UNKNOWN;
            // The per-turn cap or a Work Zone session read: the tool is not for this turn any more.
            return refusal("not_in_turn");
          }

          // D-25: the title is a fixed sentence plus the agent's name; the text is the body, plain text, as given.
          const written = await writer.write(tx, {
            userId: turn.userId,
            kind: "agent.notice",
            agentId: turn.agentId,
            sourceRef: { type: "agent_turn", id: turn.eventId },
            title: composeNoticeTitle("agent.notice", { agent: agent.name }),
            body: body.text,
            link: { kind: "conversation", conversationId: turn.conversationId },
          });
          const noticeId = written?.id ?? null;
          await core.audit.record(tx, {
            ...cellAuditBase(cell),
            action: "agent.notice.sent",
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            resourceType: "notice",
            resourceId: noticeId,
            result: "success",
            metadata: { agentId: turn.agentId, noticeId, eventId: turn.eventId, outsideContent },
          });
          return { ok: true, noticeId, delivered: noticeId !== null };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
