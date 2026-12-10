import {
  AgentChannelAsk,
  AgentChannelAskResponse,
  ASK_FLAGS,
  ASK_LIMITS,
  ASK_SENTENCES,
  type AskRefusal,
  BUILTIN_TOOLS,
  type QuestionState,
  type QuestionView,
} from "@ocw/contracts";
import { agentQuestions, agents, agentTurns, type Tx } from "@ocw/db";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import type { PendingQuestion, QuestionAnswerClaim, QuestionCards } from "../../lib/chat-agent-bridge";
import { notFound } from "../../lib/errors";
import { announceCardMessage } from "../chat";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";
import { postQuestionCard, updateQuestionCard } from "./question-card";

/**
 * Phase 07.24 (D-10, D-11, D-12, D-31, D-35; AGS2-03): `POST /agent-channel/v1/questions` (`ocw_ask`), the one way a bot
 * asks the person of its turn one structured question (2–6 options, optionally "Other…"), and the `QuestionCards`
 * provider behind every read and answer of the `question` card it posts. The body names the turn, the agent and the
 * question (strict: no person, conversation or card can be expressed); the asked person is always the stored turn's
 * human, for personal and team bots alike (D-31).
 *
 * Order (the 07.23 chat-open two-transaction pattern):
 * - tx0, user-less: the delivered turn of THIS agent in the cell's organization (RLS hides another organization's;
 *   else 404 `unknown_turn`, recorded by `auditUnknownTurn`); a turn with nobody to ask is `no_human`.
 * - tx1, AS the turn's human: the live turn (stopped or unreadable = 404) → the tool on the turn (`not_in_turn`) → an
 *   enabled agent (`agent_off`) → under the conversation's ask lock: no open question of this agent on this turn
 *   (`question_open_in_turn`) → the claim (`ASK_FLAGS`; on a turn that read outside content `outsideContent`, D-31:
 *   asking is not acting) → the question row (`outside_content` = the turn's taint, D-35; expires in 7 days) → the
 *   platform card in the turn's place → the row points at its card → `agent.question.asked`. One transaction: no
 *   committed question lacks its card.
 *
 * A refusal before the claim is a denied `agent_tool_calls` row (the turn is not counted) and its `bot.tool_call` audit;
 * every refusal answers 200 `{ ok: false, code, sentence }` with the fixed sentence. Ids and codes only in every record
 * and log line: never the question, an option label or an answer (T-0724-08-I).
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const ASK = BUILTIN_TOOLS.ask;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Answer = AgentChannelAskResponse | typeof UNKNOWN;

const refusal = (code: AskRefusal): AgentChannelAskResponse => ({
  ok: false,
  code,
  sentence: ASK_SENTENCES[code],
});

/** `agent.question.asked`'s metadata: ids, a count and a flag only (never the question or a label). */
export function askedAuditMetadata(p: {
  questionId: string;
  agentId: string;
  conversationId: string;
  cardMessageId: string;
  eventId: string;
  optionCount: number;
  outsideContent: boolean;
}): Record<string, unknown> {
  return {
    questionId: p.questionId,
    agentId: p.agentId,
    conversationId: p.conversationId,
    cardMessageId: p.cardMessageId,
    eventId: p.eventId,
    optionCount: p.optionCount,
    outsideContent: p.outsideContent,
  };
}

/** `agent.question.answer`'s metadata: ids and how it was answered only (never the label or the "Other…" text). */
export function answerAuditMetadata(p: {
  questionId: string;
  agentId: string;
  conversationId: string;
  messageId: string;
  answer: "option" | "other";
}): Record<string, unknown> {
  return {
    questionId: p.questionId,
    agentId: p.agentId,
    conversationId: p.conversationId,
    messageId: p.messageId,
    answer: p.answer,
  };
}

export function registerQuestionRoutes(scope: App, core: Core): void {
  core.chatAgent.registerQuestionCards(createQuestionCards(core));

  /** A refusal decided before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: { cell: CellPrincipal; turn: AgentTurnRow; metadata: Record<string, unknown>; code: AskRefusal },
  ): Promise<AgentChannelAskResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: ASK,
      flags: ASK_FLAGS,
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
    "/questions",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelAsk,
        response: { 200: AgentChannelAskResponse },
      },
    },
    async (req): Promise<AgentChannelAskResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids only: never the question or the options.
      const metadata: Record<string, unknown> = { eventId: body.eventId };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: ASK, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };

      // tx0 (no user): the turn of this agent and its human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<typeof UNKNOWN | AgentChannelAskResponse | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx);
          // D-10: the asked person is the turn's human; a turn run for nobody has nobody to ask.
          if (!turn.userId) {
            await auditUnknownTurn(tx, core, { cell, tool: ASK, reason: "no_human", metadata });
            return refusal("no_human");
          }
          return { userId: turn.userId };
        },
      );
      if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      if ("ok" in found) return found;

      // tx1, as the turn's human (the person asked: the card is posted for them, in their conversation).
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(ASK)) return refuse(tx, { ...base, code: "not_in_turn" });
          const [agent] = await tx
            .select({ status: agents.status, deletedAt: agents.deletedAt })
            .from(agents)
            .where(eq(agents.id, turn.agentId))
            .limit(1);
          if (!agent || agent.deletedAt !== null) return unknownTurn(tx);
          if (agent.status === "disabled") return refuse(tx, { ...base, code: "agent_off" });

          // The conversation's asks serialise here, so the open-question checks below are read under it.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:ask:${turn.conversationId}`}))`);
          const [open] = await tx
            .select({ id: agentQuestions.id })
            .from(agentQuestions)
            .where(
              and(
                eq(agentQuestions.agentId, turn.agentId),
                eq(agentQuestions.eventId, turn.eventId),
                isNull(agentQuestions.answeredAt),
                isNull(agentQuestions.expiredAt),
              ),
            )
            .limit(1);
          if (open) return refuse(tx, { ...base, code: "question_open_in_turn" });

          // D-31, D-35: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read
          // outside content either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const outsideContent = fresh?.tainted === true;
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: ASK,
            flags: ASK_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // D-31: asking is allowed after outside content (the asked person decides); the audit says so.
            ...(outsideContent ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            // Stopped after `liveTurn` read it: the turn is gone for every route.
            if (claimed.reason === "turn_stopped") return UNKNOWN;
            // The per-turn cap or a Work Zone session read: the tool is not for this turn any more.
            return refusal("not_in_turn");
          }

          // Write order (with plan 04's schema): the row without its card, the card, then the row points at it.
          const [row] = await tx
            .insert(agentQuestions)
            .values({
              organizationId: turn.organizationId,
              agentId: turn.agentId,
              askedUserId: turn.userId,
              conversationId: turn.conversationId,
              eventId: turn.eventId,
              question: body.question,
              options: body.options,
              allowOther: body.allowOther === true,
              outsideContent,
              expiresAt: sql`now() + make_interval(days => ${ASK_LIMITS.expiryDays})`,
            })
            .returning({ id: agentQuestions.id });
          if (!row) throw new Error("agent_questions insert returned no row");
          const card = await postQuestionCard(
            tx,
            core,
            {
              id: row.id,
              agentId: turn.agentId,
              askedUserId: turn.userId,
              conversationId: turn.conversationId,
              question: body.question,
              options: body.options,
            },
            turn,
          );
          await tx
            .update(agentQuestions)
            .set({ cardMessageId: card.messageId, threadRootMessageId: card.threadRootMessageId })
            .where(eq(agentQuestions.id, row.id));
          // The `message.created` frame was built before the row pointed at the card: live readers get the question.
          await announceCardMessage(tx, core, card.messageId);
          await core.audit.record(tx, {
            ...cellAuditBase(cell),
            action: "agent.question.asked",
            actorKind: "agent",
            actorId: turn.agentId,
            agentId: turn.agentId,
            userId: turn.userId,
            resourceType: "agent_question",
            resourceId: row.id,
            result: "success",
            metadata: askedAuditMetadata({
              questionId: row.id,
              agentId: turn.agentId,
              conversationId: turn.conversationId,
              cardMessageId: card.messageId,
              eventId: turn.eventId,
              optionCount: body.options.length,
              outsideContent,
            }),
          });
          return { ok: true, questionId: row.id, cardMessageId: card.messageId };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}

type QuestionRow = typeof agentQuestions.$inferSelect;

const iso = (v: string) => new Date(v).toISOString();

/** The question's state: answered, expired (marked, or past its expiry not swept yet) or pending. */
function stateOf(row: QuestionRow, now: number): QuestionState {
  if (row.answeredAt) return "answered";
  if (row.expiredAt || new Date(row.expiresAt).getTime() <= now) return "expired";
  return "pending";
}

/**
 * One question as `viewerId` sees it (pure). Null while an answer is claimed but its message is not linked yet (the
 * answer transaction itself; no reader sees that state).
 */
export function questionViewOf(row: QuestionRow, viewerId: string | null, now: number): QuestionView | null {
  const state = stateOf(row, now);
  let answer: QuestionView["answer"] = null;
  if (state === "answered") {
    if (!row.answerMessageId) return null;
    const option = row.answerOption;
    answer = {
      option,
      label: option === null ? null : (row.options[option] ?? null),
      messageId: row.answerMessageId,
    };
  }
  return {
    id: row.id,
    agentId: row.agentId,
    askedUserId: row.askedUserId,
    question: row.question,
    options: row.options,
    allowOther: row.allowOther,
    state,
    answer,
    answeredBy: state === "answered" ? row.answeredBy : null,
    answeredAt: state === "answered" && row.answeredAt ? iso(row.answeredAt) : null,
    expiresAt: iso(row.expiresAt),
    canAnswer: state === "pending" && viewerId !== null && viewerId === row.askedUserId,
  };
}

const refused = (status: 400 | 403 | 404 | 409, code: string): QuestionAnswerClaim => ({
  ok: false,
  status,
  code,
});

/**
 * Phase 07.24 (D-10, D-11, D-12): the provider behind every read and answer of a `question` card, registered on the
 * chat-agent bridge by `registerQuestionRoutes`. Every read runs in the reader's tenant transaction (RLS hides another
 * organization's questions); the answer claim locks the question row and records exactly one answer by exactly the
 * asked person.
 */
export function createQuestionCards(core: Core): QuestionCards {
  return {
    async linkOf(tx, messageIds, viewerId) {
      const out = new Map<string, QuestionView>();
      if (messageIds.length === 0) return out;
      const rows = await tx
        .select()
        .from(agentQuestions)
        .where(inArray(agentQuestions.cardMessageId, [...messageIds]));
      const now = Date.now();
      for (const row of rows) {
        const view = row.cardMessageId ? questionViewOf(row, viewerId, now) : null;
        if (row.cardMessageId && view) out.set(row.cardMessageId, view);
      }
      return out;
    },

    async answer(tx, { cardMessageId, viewerId, request }) {
      // The row lock: a concurrent answer waits here and then reads the answer this one recorded.
      const [row] = await tx
        .select({
          q: agentQuestions,
          due: sql<boolean>`${agentQuestions.expiresAt} <= now()`,
        })
        .from(agentQuestions)
        .where(eq(agentQuestions.cardMessageId, cardMessageId))
        .limit(1)
        .for("update");
      if (!row) return refused(404, "question_not_found");
      const q = row.q;
      // D-11: only the asked person (the asking turn's human) answers; every other reader sees the card read-only.
      if (q.askedUserId !== viewerId) return refused(403, "not_asked");
      if (q.answeredAt) return refused(409, "question_already_answered");
      if (q.expiredAt || row.due) return refused(409, "question_expired");
      let option: number | null = null;
      if ("option" in request) {
        if (request.option >= q.options.length) return refused(400, "option_out_of_range");
        option = request.option;
      } else if (!q.allowOther) {
        return refused(400, "other_not_allowed");
      }
      // The one claim (D-11): conditional, so a second answer can never be recorded, whatever raced it.
      const [claimed] = await tx
        .update(agentQuestions)
        .set({ answeredAt: sql`now()`, answeredBy: viewerId, answerOption: option })
        .where(
          and(
            eq(agentQuestions.id, q.id),
            isNull(agentQuestions.answeredAt),
            isNull(agentQuestions.expiredAt),
            gt(agentQuestions.expiresAt, sql`now()`),
          ),
        )
        .returning({ id: agentQuestions.id });
      if (!claimed) return refused(409, "question_already_answered");
      return {
        ok: true,
        questionId: q.id,
        agentId: q.agentId,
        conversationId: q.conversationId,
        threadRootMessageId: q.threadRootMessageId,
        question: q.question,
        label: option === null ? null : (q.options[option] ?? null),
        outsideContent: q.outsideContent,
      };
    },

    async recordAnswer(tx, { questionId, messageId }) {
      const [linked] = await tx
        .update(agentQuestions)
        .set({ answerMessageId: messageId })
        .where(
          and(
            eq(agentQuestions.id, questionId),
            isNotNull(agentQuestions.answeredAt),
            isNull(agentQuestions.answerMessageId),
          ),
        )
        .returning({ id: agentQuestions.id });
      if (!linked) throw new Error("recordAnswer: the question has no claimed answer to link");
      await updateQuestionCard(tx, core, questionId);
      const [row] = await tx
        .select({
          agentId: agentQuestions.agentId,
          conversationId: agentQuestions.conversationId,
          answeredBy: agentQuestions.answeredBy,
          answerOption: agentQuestions.answerOption,
        })
        .from(agentQuestions)
        .where(eq(agentQuestions.id, questionId))
        .limit(1);
      if (!row) throw new Error("recordAnswer: the question vanished");
      // D-12: ids and how it was answered only, never the label or the person's words.
      await core.audit.record(tx, {
        action: "agent.question.answer",
        actorKind: "user",
        actorId: row.answeredBy,
        userId: row.answeredBy,
        agentId: row.agentId,
        resourceType: "agent_question",
        resourceId: questionId,
        result: "success",
        metadata: answerAuditMetadata({
          questionId,
          agentId: row.agentId,
          conversationId: row.conversationId,
          messageId,
          answer: row.answerOption === null ? "other" : "option",
        }),
      });
    },

    async pendingFor(tx, viewerId, { limit }): Promise<PendingQuestion[]> {
      const rows = await tx
        .select()
        .from(agentQuestions)
        .where(
          and(
            eq(agentQuestions.askedUserId, viewerId),
            isNull(agentQuestions.answeredAt),
            isNull(agentQuestions.expiredAt),
            gt(agentQuestions.expiresAt, sql`now()`),
            isNotNull(agentQuestions.cardMessageId),
          ),
        )
        .orderBy(asc(agentQuestions.expiresAt), asc(agentQuestions.id))
        .limit(limit);
      const now = Date.now();
      const out: PendingQuestion[] = [];
      for (const row of rows) {
        const view = questionViewOf(row, viewerId, now);
        if (view && row.cardMessageId) {
          out.push({ view, conversationId: row.conversationId, cardMessageId: row.cardMessageId });
        }
      }
      return out;
    },
  };
}
