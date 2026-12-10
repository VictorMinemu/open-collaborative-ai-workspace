import {
  AGENT_CARD_NOTICE_MAX,
  AGENT_CARD_TITLE_MAX,
  type AgentCardField,
  type AgentCardNotice,
  type AgentCardStatus,
  type QuestionState,
} from "@ocw/contracts";
import { agentQuestions, messageCards, messages, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { loadDirectory } from "../chat";
import { updatePlatformCardNotified } from "./card-followers";
import type { AgentTurnRow } from "./claim";

/**
 * Phase 07.24 (D-10, D-11, D-12): the platform-owned `question` card of an agent's question (`ocw_ask`), composed by the
 * server from the `agent_questions` row (never by the bot: the agent can never PATCH it, `card_platform_owned`). The card
 * row keeps a plain-text fallback for every reader (the question as title and summary, the options as fields, the pill
 * word and one line saying who answered what, or that it expired); the live view with the buttons travels in
 * `AgentCard.question`, composed per viewer by the `QuestionCards` provider (`questions.ts`). The question and the labels
 * are the bot's own untrusted text: shown as text, never audited.
 */

/** What the card shows of one question. */
export interface QuestionCardFacts {
  question: string;
  options: readonly string[];
  state: QuestionState;
  /** Who answered (an answered question only). */
  answeredByName?: string | null;
  /** The chosen option's label; null for an "Other…" answer. */
  label?: string | null;
}

export interface ComposedQuestionCard {
  title: string;
  summary: string;
  status: AgentCardStatus;
  statusLabel: string;
  fields: AgentCardField[];
  notices: AgentCardNotice[];
}

const clip = (text: string, max: number) => text.trim().slice(0, max).trim();

/** The pill and generic status of each state (UI-SPEC § 5: Waiting / Answered / Expired). */
const STATE_CARD: Record<QuestionState, { status: AgentCardStatus; statusLabel: string }> = {
  pending: { status: "pending", statusLabel: "Waiting" },
  answered: { status: "succeeded", statusLabel: "Answered" },
  expired: { status: "cancelled", statusLabel: "Expired" },
};

/** "No answer — expired" (UI-SPEC § 5.4). */
export const QUESTION_EXPIRED_LINE = "No answer — expired";

/** The line under an answered card: "{name} answered «{label}»", or "{name} answered." for an "Other…" answer. */
function answeredLine(name: string, label: string | null): string {
  if (label === null) return `${clip(name, AGENT_CARD_NOTICE_MAX - 10)} answered.`;
  // The label is at most 60 characters; the name gives way so the sentence is never cut.
  const room = AGENT_CARD_NOTICE_MAX - label.length - " answered «»".length;
  return `${clip(name, room)} answered «${label}»`;
}

/** The card of one question (pure). */
export function composeQuestionCard(q: QuestionCardFacts): ComposedQuestionCard {
  const notices: AgentCardNotice[] =
    q.state === "answered"
      ? [{ tone: "neutral", text: answeredLine(q.answeredByName ?? "Former member", q.label ?? null) }]
      : q.state === "expired"
        ? [{ tone: "neutral", text: QUESTION_EXPIRED_LINE }]
        : [];
  return {
    title: clip(q.question, AGENT_CARD_TITLE_MAX),
    summary: q.question,
    ...STATE_CARD[q.state],
    fields: q.options.map((label, i) => ({ label: `Option ${i + 1}`, value: label })),
    notices,
  };
}

/**
 * Posts the question's card as the bot in the asking turn's place (the task card's rule: the asking message's thread, or
 * the message itself at a channel's root; chat flattens direct conversations), for the asked person (the post is allowed
 * only while they read the conversation), idempotent on `question:<id>`, carrying the turn's origin (07.23 D-07).
 * Returns the card's message id and the thread it landed in (null when flat).
 */
export async function postQuestionCard(
  tx: Tx,
  core: Core,
  q: {
    id: string;
    agentId: string;
    askedUserId: string;
    conversationId: string;
    question: string;
    options: readonly string[];
  },
  turn: Pick<AgentTurnRow, "messageId" | "eventId" | "originKind" | "originRef">,
): Promise<{ messageId: string; threadRootMessageId: string | null }> {
  const [asked] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  const card = composeQuestionCard({ question: q.question, options: q.options, state: "pending" });
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: q.agentId,
    conversationId: q.conversationId,
    threadRootId: asked?.threadId ?? turn.messageId,
    body: card.summary,
    idempotencyKey: `question:${q.id}`,
    onBehalfOfUserId: q.askedUserId,
    cardPlatformOwned: true,
    card: {
      kind: "question",
      title: card.title,
      summary: card.summary,
      status: card.status,
      statusLabel: card.statusLabel,
      fields: card.fields,
      actions: [],
    },
    origin: { kind: turn.originKind, refId: turn.originRef, turnEventId: turn.eventId },
  });
  const [landed] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, posted.messageId))
    .limit(1);
  return { messageId: posted.messageId, threadRootMessageId: landed?.threadId ?? null };
}

/**
 * Brings the question's card in line with its row (answered, expired), in the caller's transaction; its followers hear
 * the status change (`updatePlatformCardNotified`). Nothing when the question has no card or its card is gone; null when
 * the card's message was deleted (a tombstone keeps its card as it was).
 */
export async function updateQuestionCard(
  tx: Tx,
  core: Core,
  questionId: string,
): Promise<{ version: number } | null> {
  const [row] = await tx
    .select({
      cardMessageId: agentQuestions.cardMessageId,
      question: agentQuestions.question,
      options: agentQuestions.options,
      answeredBy: agentQuestions.answeredBy,
      answerOption: agentQuestions.answerOption,
      answered: sql<boolean>`${agentQuestions.answeredAt} is not null`,
      expired: sql<boolean>`${agentQuestions.expiredAt} is not null or ${agentQuestions.expiresAt} <= now()`,
    })
    .from(agentQuestions)
    .where(eq(agentQuestions.id, questionId))
    .limit(1);
  if (!row?.cardMessageId) return null;
  const [present] = await tx
    .select({ messageId: messageCards.messageId })
    .from(messageCards)
    .where(eq(messageCards.messageId, row.cardMessageId))
    .limit(1);
  if (!present) return null;
  const state: QuestionState = row.answered ? "answered" : row.expired ? "expired" : "pending";
  const answeredByName =
    state === "answered" && row.answeredBy
      ? ((await loadDirectory(tx)).users.get(row.answeredBy)?.displayName ?? "Former member")
      : null;
  const card = composeQuestionCard({
    question: row.question,
    options: row.options,
    state,
    answeredByName,
    label: row.answerOption === null ? null : (row.options[row.answerOption] ?? null),
  });
  return updatePlatformCardNotified(tx, core, {
    messageId: row.cardMessageId,
    status: card.status,
    statusLabel: card.statusLabel,
    fields: card.fields,
    notices: card.notices,
  });
}
