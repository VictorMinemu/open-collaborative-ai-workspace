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

/** Why a start waits for its card: what the words leave open, or `unchecked` when no usable answer came. */
export const START_CHECK_REASONS = [...START_CHECK_MISSING, "unchecked"] as const;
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
} as const;

const text = (max: number) => z.string().max(max);

/** Everything the model reads. Only `person` can ask for something; `untrusted` never can. */
export const StartCheckInput = z.strictObject({
  person: z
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
    .max(START_CHECK_LIMITS.messages),
  /** The card of this action the last message answers: `cut` shows only the start of the order. */
  card: z.enum(["none", "whole", "cut"]),
  untrusted: z.strictObject({
    shown_to_person: z
      .array(
        z.strictObject({
          /** How many of `person`'s messages were already written when they read this. */
          after: z.number().int().nonnegative(),
          text: text(START_CHECK_LIMITS.shownChars),
          cut: z.literal(true).optional(),
        }),
      )
      .max(START_CHECK_LIMITS.shown),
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
export type StartCheckInput = z.infer<typeof StartCheckInput>;

const MISSING_WORDS: Record<StartCheckMissing, string> = {
  request: "that you want it started now",
  project: "the project",
  device: "the device",
  order: "the whole order",
};

/** The line on the card, for the person who decides. */
export function startCheckNotice(reasons: readonly StartCheckReason[]): string | null {
  if (reasons.length === 0) return null;
  const open = START_CHECK_MISSING.filter((m) => reasons.includes(m)).map((m) => MISSING_WORDS[m]);
  if (reasons.includes("unchecked") || open.length === 0)
    return "Tandem could not check this against your messages. Read it before you start it.";
  const list = open.length === 1 ? open[0] : `${open.slice(0, -1).join(", ")} and ${open.at(-1)}`;
  return `Your messages do not make clear ${list}. Check it before you start.`;
}
