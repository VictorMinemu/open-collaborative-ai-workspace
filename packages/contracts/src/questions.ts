import { z } from "zod";
import { Id, IsoDateTime } from "./common";

// Phase 07.24 (D-10, D-11, D-12, D-31, D-35): the question card. An agent asks with buttons through `ocw_ask`; the
// person asked is always the turn's human (decided by the server, never by the model); the first answer wins on every
// device and goes back to the agent as that person's own turn.

export const ASK_LIMITS = {
  optionsMin: 2,
  optionsMax: 6,
  questionMax: 500,
  optionMax: 60,
  /** The "Other…" free text. */
  otherMax: 2000,
  /** Open (unanswered, unexpired) questions per conversation; one per turn on top (D-31). */
  openPerConversation: 5,
  /** A question expires this many days after its card was posted (D-11). */
  expiryDays: 7,
} as const;

export const QuestionText = z.string().trim().min(1).max(ASK_LIMITS.questionMax);
export const QuestionOptionLabel = z.string().trim().min(1).max(ASK_LIMITS.optionMax);

/** Two labels are the same option when they match ignoring case and Unicode compatibility forms. */
const optionKey = (label: string) => label.normalize("NFKC").toLowerCase();

/** 2–6 trimmed labels, unique ignoring case. */
export const QuestionOptions = z
  .array(QuestionOptionLabel)
  .min(ASK_LIMITS.optionsMin)
  .max(ASK_LIMITS.optionsMax)
  .superRefine((options, ctx) => {
    const seen = new Set<string>();
    options.forEach((label, i) => {
      const key = optionKey(label);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [i], message: "options must be unique" });
      seen.add(key);
    });
  });

/**
 * `POST /agent-channel/v1/questions` (`ocw_ask`). The asked person is not part of the body: it is the turn's human.
 * `allowOther` adds an "Other…" free-text answer.
 */
export const AgentChannelAsk = z.strictObject({
  eventId: Id,
  agentId: Id,
  question: QuestionText,
  options: QuestionOptions,
  allowOther: z.boolean().optional(),
});
export type AgentChannelAsk = z.infer<typeof AgentChannelAsk>;

export const AskRefusal = z.enum([
  "not_in_turn",
  "no_human",
  "agent_off",
  "question_open_in_turn",
  "question_cap",
]);
export type AskRefusal = z.infer<typeof AskRefusal>;

/** The one fixed sentence per refusal the model reads (never the API's own text): no placeholders, no ids. */
export const ASK_SENTENCES: Readonly<Record<AskRefusal, string>> = {
  not_in_turn: "Asking with buttons is not available on this turn.",
  no_human: "No person is waiting on this turn, so there is nobody to ask. Continue without asking.",
  agent_off: "This agent is turned off, so it can't ask a question now.",
  question_open_in_turn:
    "You already asked a question on this turn. Wait for the answer before asking another one.",
  question_cap: `This conversation already has ${ASK_LIMITS.openPerConversation} unanswered questions. Wait for an answer before asking another one.`,
};

export const AgentChannelAskResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), questionId: Id, cardMessageId: Id }),
  z.object({ ok: z.literal(false), code: AskRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelAskResponse = z.infer<typeof AgentChannelAskResponse>;

export const QuestionState = z.enum(["pending", "answered", "expired"]);
export type QuestionState = z.infer<typeof QuestionState>;

/**
 * How a question was answered: an option (its index and label), or "Other…" (`option` and `label` null), whose text is
 * the answer message itself (`messageId`, the person's own message in the card's conversation, D-12).
 */
export const QuestionAnswer = z
  .strictObject({
    option: z
      .number()
      .int()
      .min(0)
      .max(ASK_LIMITS.optionsMax - 1)
      .nullable(),
    label: QuestionOptionLabel.nullable(),
    messageId: Id,
  })
  .refine((a) => (a.option === null) === (a.label === null), {
    path: ["label"],
    message: "an option answer carries its label; an Other answer carries neither",
  });
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

/** A question as one viewer sees it: `canAnswer` only for the asked person while it is pending (decided per viewer). */
export const QuestionView = z
  .strictObject({
    id: Id,
    agentId: Id,
    askedUserId: Id,
    question: QuestionText,
    options: QuestionOptions,
    allowOther: z.boolean(),
    state: QuestionState,
    answer: QuestionAnswer.nullable(),
    answeredBy: Id.nullable(),
    answeredAt: IsoDateTime.nullable(),
    expiresAt: IsoDateTime,
    canAnswer: z.boolean(),
  })
  .superRefine((q, ctx) => {
    const answered = q.state === "answered";
    if (
      answered !== (q.answer !== null) ||
      answered !== (q.answeredBy !== null) ||
      answered !== (q.answeredAt !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["answer"],
        message: "an answer is present exactly when answered",
      });
    }
    if (q.answer?.option != null && q.answer.option >= q.options.length) {
      ctx.addIssue({ code: "custom", path: ["answer", "option"], message: "not one of the options" });
    }
    if (q.canAnswer && q.state !== "pending") {
      ctx.addIssue({
        code: "custom",
        path: ["canAnswer"],
        message: "only a pending question can be answered",
      });
    }
  });
export type QuestionView = z.infer<typeof QuestionView>;

/** `POST /cards/:messageId/answer`: exactly one of an option index or the "Other…" text. */
export const QuestionAnswerRequest = z.union([
  z.strictObject({
    option: z
      .number()
      .int()
      .min(0)
      .max(ASK_LIMITS.optionsMax - 1),
  }),
  z.strictObject({ other: z.string().trim().min(1).max(ASK_LIMITS.otherMax) }),
]);
export type QuestionAnswerRequest = z.infer<typeof QuestionAnswerRequest>;

/** The answered question and the answer message posted as the person (D-12). */
export const QuestionAnswerResponse = z.object({ question: QuestionView, messageId: Id });
export type QuestionAnswerResponse = z.infer<typeof QuestionAnswerResponse>;

/** Durable `question.updated` on `user:<asked person>` only: ids and state (no question, label or answer text). */
export const QuestionUpdatedEvent = z.strictObject({ questionId: Id, state: QuestionState });
export type QuestionUpdatedEvent = z.infer<typeof QuestionUpdatedEvent>;
