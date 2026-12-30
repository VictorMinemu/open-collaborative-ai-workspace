import { z } from "zod";

/**
 * ADR-0181: whether a person's own words ask for exactly this Work Zone session, once outside content reached their
 * chat. A model that has no tools and never sees that content answers; the API builds everything it reads, binds the
 * answer to one action and one message, and still proves every fact itself.
 */

/** What the words leave open. */
export const START_CHECK_MISSING = ["request", "project", "device", "order"] as const;
export const StartCheckMissing = z.enum(START_CHECK_MISSING);
export type StartCheckMissing = z.infer<typeof StartCheckMissing>;

/** The model's whole answer. Anything else, a contradiction included, is no answer. */
export const StartCheckVerdict = z
  .strictObject({
    verdict: z.enum(["clear", "unclear"]),
    missing: z.array(StartCheckMissing).max(START_CHECK_MISSING.length),
  })
  .refine((v) => (v.verdict === "clear") === (v.missing.length === 0), "verdict and missing disagree");
export type StartCheckVerdict = z.infer<typeof StartCheckVerdict>;

/** ADR-0202: what the words leave open about one WhatsApp: that they ask now, the chat, and the whole text. */
export const SEND_CHECK_MISSING = ["request", "chat", "text"] as const;
export const SendCheckMissing = z.enum(SEND_CHECK_MISSING);
export type SendCheckMissing = z.infer<typeof SendCheckMissing>;

/** The model's whole answer about a send, with the send's own codes only. */
export const SendCheckVerdict = z
  .strictObject({
    verdict: z.enum(["clear", "unclear"]),
    missing: z.array(SendCheckMissing).max(SEND_CHECK_MISSING.length),
  })
  .refine((v) => (v.verdict === "clear") === (v.missing.length === 0), "verdict and missing disagree");
export type SendCheckVerdict = z.infer<typeof SendCheckVerdict>;

/**
 * Why a start or a send waits for its card: what the words leave open, or `unchecked` when no usable answer came.
 * `request` is shared by both actions. ADR-0202: `repeated` when this message was already checked for this action, or
 * for as many actions as one message may be: asking again never brings a new answer, so only the card decides.
 */
export const START_CHECK_REASONS = [...START_CHECK_MISSING, "chat", "text", "unchecked", "repeated"] as const;
export const StartCheckReason = z.enum(START_CHECK_REASONS);
export type StartCheckReason = z.infer<typeof StartCheckReason>;

export const START_CHECK_LIMITS = {
  /** Resolving the model and its one answer. */
  timeoutMs: 7_000,
  outputTokens: 1_024,
  outputBytes: 2_048,
  /** Different actions one message may be checked against. */
  perMessage: 3,
  /** The person's newest messages in the chat. */
  messages: 6,
  messageChars: 4_000,
  /** What the agent showed in the last two exchanges. */
  shown: 10,
  shownChars: 4_000,
  /** A longer order is never judged: the person reads it on the review. */
  orderChars: 20_000,
  projects: 20,
  /** ADR-0202: a WhatsApp's whole text, never cut (`WHATSAPP_LIMITS.draftMax`). */
  textChars: 4_096,
  /**
   * ADR-0202: the chats the second question lists, the chosen one among them: every chat of the link whose name shares
   * a linking word with the person's newest message or what they were shown just before it. More, and the card decides.
   */
  pickChats: 40,
  /** ADR-0202: a word in more of the link's chat names than this links none of them (measured on the link). */
  linkingNames: 40,
  /** ADR-0202: asks for one message's sends that got no usable answer; past this, only the card. */
  uncheckedPerMessage: 3,
} as const;

const text = (max: number) => z.string().max(max);

const Person = z
  .array(
    z.strictObject({
      /** `picked`: an answer to the agent's question, which may be an option the agent worded. */
      how: z.enum(["wrote", "picked"]),
      text: text(START_CHECK_LIMITS.messageChars),
      /** The message was longer than this. */
      cut: z.literal(true).optional(),
    }),
  )
  .min(1)
  .max(START_CHECK_LIMITS.messages);
/** The card of this action the last message answers: `cut` shows only the start of the order. */
const Card = z.enum(["none", "whole", "cut"]);
const Shown = z
  .array(
    z.strictObject({
      /** How many of `person`'s messages were already written when they read this. */
      after: z.number().int().nonnegative(),
      text: text(START_CHECK_LIMITS.shownChars),
      cut: z.literal(true).optional(),
    }),
  )
  .max(START_CHECK_LIMITS.shown);

/** Everything the model reads about a new session. Only `person` can ask for something; `untrusted` never can. */
export const SessionCheckInput = z.strictObject({
  person: Person,
  card: Card,
  untrusted: z.strictObject({
    shown_to_person: Shown,
    proposed: z.strictObject({
      project: text(200),
      device: text(120),
      runtime: text(60),
      order: text(START_CHECK_LIMITS.orderChars),
    }),
    /** The other places the person could have meant. */
    other_projects: z
      .array(z.strictObject({ project: text(200), device: text(120) }))
      .max(START_CHECK_LIMITS.projects),
  }),
});

/**
 * ADR-0202: everything the model reads about one WhatsApp. The chat's name (a group's members set it) and the text (the
 * agent wrote it) are untrusted data; the text is always whole.
 */
export const SendCheckInput = z.strictObject({
  person: Person,
  card: Card,
  untrusted: z.strictObject({
    shown_to_person: Shown,
    proposed: z.strictObject({
      action: z.literal("send_whatsapp"),
      chat: text(200),
      group: z.boolean(),
      text: z.string().min(1).max(START_CHECK_LIMITS.textChars),
    }),
  }),
});

/**
 * ADR-0202, the second question: which of these chats the person's words mean. The chats are those the words reach,
 * people and groups, the chosen one among them, in an order derived from the action alone; nothing says which one was
 * chosen or what would be sent.
 */
export const PickCheckInput = z.strictObject({
  person: Person,
  untrusted: z.strictObject({
    shown_to_person: Shown,
    chats: z
      .array(
        z.strictObject({
          n: z.number().int().min(1).max(START_CHECK_LIMITS.pickChats),
          name: text(200),
          group: z.boolean(),
        }),
      )
      .min(1)
      .max(START_CHECK_LIMITS.pickChats),
  }),
});
export type PickCheckInput = z.infer<typeof PickCheckInput>;

/** Its whole answer: one number of the list, or unclear. There is no yes to ask for. */
export const PickVerdict = z.strictObject({
  pick: z.union([z.number().int().min(1).max(START_CHECK_LIMITS.pickChats), z.literal("unclear")]),
});
export type PickVerdict = z.infer<typeof PickVerdict>;

/** Everything the model reads: a session (ADR-0181) or a WhatsApp send (ADR-0202). */
export const StartCheckInput = z.union([SessionCheckInput, SendCheckInput]);
export type StartCheckInput = z.infer<typeof StartCheckInput>;
export type SendCheckInput = z.infer<typeof SendCheckInput>;

/** Whether this input is about a WhatsApp send. */
export const isSendCheck = (input: StartCheckInput): input is SendCheckInput =>
  "action" in input.untrusted.proposed && input.untrusted.proposed.action === "send_whatsapp";

const MISSING_WORDS: Record<StartCheckMissing, string> = {
  request: "that you want it started now",
  project: "the project",
  device: "the device",
  order: "the whole order",
};
const SEND_WORDS: Record<SendCheckMissing, string> = {
  request: "that you want it sent now",
  chat: "the chat to send it to",
  text: "the whole text",
};

/** The line on the card, for the person who decides: about a session, or (ADR-0202) a send. */
export function startCheckNotice(
  reasons: readonly StartCheckReason[],
  action: "session" | "send" = "session",
): string | null {
  if (reasons.length === 0) return null;
  const open =
    action === "send"
      ? SEND_CHECK_MISSING.filter((m) => reasons.includes(m)).map((m) => SEND_WORDS[m])
      : START_CHECK_MISSING.filter((m) => reasons.includes(m)).map((m) => MISSING_WORDS[m]);
  const verb = action === "send" ? "send" : "start";
  if (reasons.includes("unchecked") || open.length === 0)
    return `Tandem could not check this against your messages. Read it before you ${verb} it.`;
  const list = open.length === 1 ? open[0] : `${open.slice(0, -1).join(", ")} and ${open.at(-1)}`;
  return `Your messages do not make clear ${list}. Check it before you ${verb}.`;
}
