import {
  AgentChannelAsk,
  AgentChannelAskResponse,
  ASK_FLAGS,
  ASK_LIMITS,
  ASK_SENTENCES,
  type AskRefusal,
  BUILTIN_TOOLS,
  EventTypes,
  type QuestionState,
  type QuestionUpdatedEvent,
  type QuestionView,
} from "@ocw/contracts";
import { agentQuestions, agents, agentTurns, type Tx, withSavepoint } from "@ocw/db";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import type { PendingQuestion, QuestionAnswerClaim, QuestionCards } from "../../lib/chat-agent-bridge";
import { notFound } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { announceCardMessage, convTopic } from "../chat";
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
 *   (`question_open_in_turn`), fewer than `ASK_LIMITS.openPerConversation` open questions in the conversation
 *   (`question_cap`, 07.24-15) → the claim (`ASK_FLAGS`; on a turn that read outside content `outsideContent`, D-31:
 *   asking is not acting) → the question row (`outside_content` = the turn's taint, D-35; expires in 7 days; the
 *   per-turn unique index is the backstop, mapped to `question_open_in_turn`) → the platform card in the turn's place →
 *   the row points at its card → `agent.question.asked` → its `question.expire` job, due at its expiry. One
 *   transaction: no committed question lacks its card or its expiry.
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

/** `agent.question.expired`'s metadata: ids only. */
export function expiredAuditMetadata(p: { questionId: string; agentId: string }): Record<string, unknown> {
  return { agentId: p.agentId, questionId: p.questionId };
}

/** The per-turn backstop index (`question_open_in_turn` raced past the conversation's ask lock). */
const OPEN_PER_TURN_UQ = "agent_questions_open_per_turn_uq";

/** True for the per-turn index's unique violation, direct or wrapped by Drizzle (whose message lists parameters). */
function openPerTurnViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = e?.code ?? e?.cause?.code;
  const constraint = e?.constraint ?? e?.cause?.constraint;
  return code === "23505" && constraint === OPEN_PER_TURN_UQ;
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
  // D-11: a question nobody answered expires after 7 days (ids-only job; registered once, with this scope).
  core.jobs.work("question.expire", (data) => runQuestionExpire(core, data));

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
          // D-31: at most `openPerConversation` open questions in the conversation, of any bot (open = not answered,
          // not marked expired and not past its expiry; the job marks a past one later).
          const [counted] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(agentQuestions)
            .where(
              and(
                eq(agentQuestions.conversationId, turn.conversationId),
                isNull(agentQuestions.answeredAt),
                isNull(agentQuestions.expiredAt),
                gt(agentQuestions.expiresAt, sql`now()`),
              ),
            );
          if ((counted?.n ?? 0) >= ASK_LIMITS.openPerConversation) {
            return refuse(tx, { ...base, code: "question_cap" });
          }

          // D-31, D-35: the turn's taint as it stands, under its row lock (a concurrent call of this turn that read
          // outside content either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const outsideContent = fresh?.tainted === true;
          // The claim and the row in one savepoint: a per-turn unique violation (raced past the lock) undoes both and
          // becomes the per-turn refusal, recorded uncounted like every refusal before the claim.
          let claim: Awaited<ReturnType<typeof claimToolCall>>;
          let row: { id: string; expiresAt: string } | undefined;
          try {
            ({ claim, row } = await withSavepoint(
              tx,
              async (sp) => {
                const claimed = await claimToolCall(sp, core, {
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
                if (!claimed.allowed) return { claim: claimed, row: undefined };
                // Write order (with plan 04's schema): the row without its card, the card, then the row points at it.
                const [inserted] = await sp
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
                  .returning({ id: agentQuestions.id, expiresAt: agentQuestions.expiresAt });
                if (!inserted) throw new Error("agent_questions insert returned no row");
                return { claim: claimed, row: inserted };
              },
              () => true,
            ));
          } catch (err) {
            if (openPerTurnViolation(err)) return refuse(tx, { ...base, code: "question_open_in_turn" });
            throw err;
          }
          if (!claim.allowed || !row) {
            // Stopped after `liveTurn` read it: the turn is gone for every route.
            if (!claim.allowed && claim.reason === "turn_stopped") return UNKNOWN;
            // The per-turn cap or a Work Zone session read: the tool is not for this turn any more.
            return refusal("not_in_turn");
          }
          // Stream lock order of a post (the conversation, then `user:` streams): the card's post may notify people
          // before the asked person hears `question.updated` below.
          await core.realtime.lockStreams(tx, [convTopic(turn.conversationId), `user:${turn.userId}`]);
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
          // D-11: the asked person's Approvals hears the new question (ids and state only).
          await emitQuestionUpdated(tx, core, {
            questionId: row.id,
            askedUserId: turn.userId,
            state: "pending",
          });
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
          // D-11: the question expires after 7 days unless answered first (ids only; the job re-checks under the lock).
          const expiry: JobData<"question.expire"> = {
            organizationId: turn.organizationId,
            questionId: row.id,
          };
          await core.jobs.sendInTx(tx, "question.expire", expiry, {
            startAfter: new Date(row.expiresAt),
            singletonKey: row.id,
          });
          return { ok: true, questionId: row.id, cardMessageId: card.messageId };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}

/** What one expiry attempt found: no such question here, already settled, not due yet, or expired now. */
export type QuestionExpireOutcome =
  | { kind: "missing" }
  | { kind: "settled"; state: Exclude<QuestionState, "pending"> }
  | { kind: "early"; expiresAt: string }
  | { kind: "expired" };

/**
 * Phase 07.24 (D-11; 07.24-15): settles one unanswered question as expired, in the caller's tenant transaction (the job's
 * user-less one, or a reader's for the test route; RLS hides another organization's question = `missing`). Under the
 * question's row lock: an answered or already expired question changes nothing; with `now: false` (the job) a question
 * whose expiry is still ahead changes nothing either (`early`: an early or replayed job). Otherwise `expired_at` is set,
 * the card reads "No answer — expired" for every reader, the asked person's `user:` stream gets `question.updated`
 * (ids and state only) and `agent.question.expired` is audited with ids only.
 */
export async function expireQuestion(
  tx: Tx,
  core: Core,
  questionId: string,
  opts: { now: boolean },
): Promise<QuestionExpireOutcome> {
  const [row] = await tx
    .select({
      id: agentQuestions.id,
      agentId: agentQuestions.agentId,
      askedUserId: agentQuestions.askedUserId,
      conversationId: agentQuestions.conversationId,
      answeredAt: agentQuestions.answeredAt,
      expiredAt: agentQuestions.expiredAt,
      expiresAt: agentQuestions.expiresAt,
      due: sql<boolean>`${agentQuestions.expiresAt} <= now()`,
    })
    .from(agentQuestions)
    .where(eq(agentQuestions.id, questionId))
    .limit(1)
    .for("update");
  if (!row) return { kind: "missing" };
  if (row.answeredAt) return { kind: "settled", state: "answered" };
  if (row.expiredAt) return { kind: "settled", state: "expired" };
  if (!opts.now && !row.due) return { kind: "early", expiresAt: row.expiresAt };
  // Stream lock order of a post: the card's conversation, then the asked person's stream.
  await core.realtime.lockStreams(tx, [convTopic(row.conversationId), `user:${row.askedUserId}`]);
  await tx
    .update(agentQuestions)
    .set({ expiredAt: sql`now()` })
    .where(
      and(eq(agentQuestions.id, row.id), isNull(agentQuestions.answeredAt), isNull(agentQuestions.expiredAt)),
    );
  await updateQuestionCard(tx, core, row.id);
  await emitQuestionUpdated(tx, core, { questionId: row.id, askedUserId: row.askedUserId, state: "expired" });
  await core.audit.record(tx, {
    action: "agent.question.expired",
    actorKind: "system",
    agentId: row.agentId,
    resourceType: "agent_question",
    resourceId: row.id,
    result: "success",
    metadata: expiredAuditMetadata({ questionId: row.id, agentId: row.agentId }),
  });
  return { kind: "expired" };
}

/**
 * The `question.expire` job (D-11): in a user-less tenant transaction of the payload's organization, expires the
 * question if it is still open and due. A job that runs before the question's expiry (a clock step, a replay) changes
 * nothing and queues itself again at the expiry.
 */
export async function runQuestionExpire(core: Core, data: JobData<"question.expire">): Promise<void> {
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    const out = await expireQuestion(tx, core, data.questionId, { now: false });
    if (out.kind === "early") {
      await core.jobs.sendInTx(tx, "question.expire", data, {
        startAfter: new Date(out.expiresAt),
        singletonKey: data.questionId,
      });
    }
  });
}

/** `question.updated` on the asked person's `user:` stream only: ids and state, never a question or an answer. */
async function emitQuestionUpdated(
  tx: Tx,
  core: Core,
  p: { questionId: string; askedUserId: string; state: QuestionState },
): Promise<void> {
  const payload: QuestionUpdatedEvent = { questionId: p.questionId, state: p.state };
  await core.realtime.appendEvent(tx, `user:${p.askedUserId}`, EventTypes.questionUpdated, payload);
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
      // Stream lock order of the answer's post (the conversation, then `user:` streams), taken before the post so the
      // asked person's `question.updated` (recordAnswer) never takes a `user:` stream after the cell's delivery.
      await core.realtime.lockStreams(tx, [convTopic(q.conversationId), `user:${q.askedUserId}`]);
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
          askedUserId: agentQuestions.askedUserId,
          conversationId: agentQuestions.conversationId,
          answeredBy: agentQuestions.answeredBy,
          answerOption: agentQuestions.answerOption,
        })
        .from(agentQuestions)
        .where(eq(agentQuestions.id, questionId))
        .limit(1);
      if (!row) throw new Error("recordAnswer: the question vanished");
      // D-11: every device of the asked person hears the answer (ids and state only).
      await emitQuestionUpdated(tx, core, { questionId, askedUserId: row.askedUserId, state: "answered" });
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

    async expire(tx, questionId) {
      // The test route's path (NODE_ENV=test only): the job's effects now, whatever the expiry says.
      const out = await expireQuestion(tx, core, questionId, { now: true });
      if (out.kind === "missing") return null;
      if (out.kind === "settled") return out.state;
      return "expired";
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
