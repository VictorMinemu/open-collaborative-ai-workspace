import { z } from "zod";
import type { TurnToolFlags } from "./bot-capabilities";
import { Id, IsoDateTime } from "./common";

// ADR-0198: one wake of a Pulse. The agent reads its facts, thinks and answers with one report; the API decides whether
// its message reaches the person. Nothing else that turn writes goes anywhere.

export const PULSE_REPORT_LIMITS = {
  messageMax: 1_200,
  /** A text to send for the person, shown whole so that their yes covers exactly it. */
  draftMax: 4_000,
  aboutMax: 10,
  keyMax: 200,
  stateMax: 80,
  /** Pieces of a draft that only the person can give. */
  gapsMax: 10,
  gapMax: 200,
  /** How much of what somebody else wrote stands beside a fact. */
  wordsMax: 240,
  /** Matters one report may add or change. */
  mattersMax: 10,
  whatMax: 200,
  whyMax: 300,
  /** Everything the wake is told, as UTF-8. */
  factsBytes: 24 * 1024,
  openMatters: 50,
} as const;

/** One line of plain text: what a mail says cannot open a list, a heading or a second item. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform((s) => s.replace(/\s+/gu, " "));

/** What a message is about: the key of a fact as it was given, or the item's own id at its source. */
export const PulseAbout = z.strictObject({
  key: z.string().trim().min(1).max(PULSE_REPORT_LIMITS.keyMax),
  /** How it is now, for what changes over time. The API uses its own answer for what lives in Tandem. */
  state: line(PULSE_REPORT_LIMITS.stateMax).optional(),
});
export type PulseAbout = z.infer<typeof PulseAbout>;

/** Something the agent keeps on its mind: a new one with its words, or an open one by its id. */
export const PulseMatterChange = z
  .strictObject({
    id: Id.optional(),
    what: line(PULSE_REPORT_LIMITS.whatMax).optional(),
    why: line(PULSE_REPORT_LIMITS.whyMax).optional(),
    /** When to think about it again; null = no time of its own. */
    lookAgainAt: IsoDateTime.nullable().optional(),
    done: z.boolean().optional(),
  })
  .refine((m) => m.id !== undefined || (m.what !== undefined && m.done !== true), {
    message: "A new matter needs what it is; an open one needs its id.",
  });
export type PulseMatterChange = z.infer<typeof PulseMatterChange>;

const report = {
  message: z.string().trim().min(1).max(PULSE_REPORT_LIMITS.messageMax).nullable().default(null),
  draft: z.string().trim().min(1).max(PULSE_REPORT_LIMITS.draftMax).nullable().default(null),
  /** What the draft still needs from the person. With one, no yes sends it: it is shown again whole first. */
  gaps: z.array(line(PULSE_REPORT_LIMITS.gapMax)).max(PULSE_REPORT_LIMITS.gapsMax).default([]),
  about: z.array(PulseAbout).max(PULSE_REPORT_LIMITS.aboutMax).default([]),
  matters: z.array(PulseMatterChange).max(PULSE_REPORT_LIMITS.mattersMax).default([]),
  /** Only in the introduction: the profile this person confirmed says that they never want to be written to first. */
  unwanted: z.boolean().default(false),
};
type ReportValue = {
  message: string | null;
  draft: string | null;
  gaps: string[];
  about: PulseAbout[];
  unwanted: boolean;
};
const spoken = (r: ReportValue) => r.message !== null || r.draft === null;
const located = (r: ReportValue) => r.message === null || r.about.length > 0;
const NEEDS_MESSAGE = { path: ["draft"], message: "A draft needs a message." };
const drafted = (r: ReportValue) => r.draft !== null || !r.gaps.length;
const NEEDS_DRAFT = { path: ["gaps"], message: "Only a draft has gaps." };
const quiet = (r: ReportValue) => !r.unwanted || r.message === null;
const NEEDS_SILENCE = { path: ["message"], message: "Who does not want to be written to gets no message." };
/** Without it the API could not tell that this was already said. */
const NEEDS_ABOUT = { path: ["about"], message: "Say what the message is about." };

export const PulseReport = z
  .strictObject(report)
  .refine(spoken, NEEDS_MESSAGE)
  .refine(located, NEEDS_ABOUT)
  .refine(drafted, NEEDS_DRAFT)
  .refine(quiet, NEEDS_SILENCE);
export type PulseReport = z.infer<typeof PulseReport>;

/** `POST /agent-channel/v1/pulse-reports` (`ocw_pulse_report`): once per wake, also when there is nothing to say. */
export const AgentChannelPulseReport = z
  .strictObject({ eventId: Id, agentId: Id, ...report })
  .refine(spoken, NEEDS_MESSAGE)
  .refine(located, NEEDS_ABOUT)
  .refine(drafted, NEEDS_DRAFT)
  .refine(quiet, NEEDS_SILENCE);
export type AgentChannelPulseReport = z.infer<typeof AgentChannelPulseReport>;

/** What a report leaves waiting for the second look. The draft stays whole: a yes covers exactly it. */
export type PulsePending = Pick<PulseReport, "message" | "draft" | "gaps" | "about"> & {
  /** The matters this same report closed. Any other one that closes meanwhile was closed by the person. */
  closed?: string[];
};

export const PulseReportRefusal = z.enum(["not_in_turn", "already_reported", "ended", "secret"]);
export type PulseReportRefusal = z.infer<typeof PulseReportRefusal>;
export const PULSE_REPORT_SENTENCES: Readonly<Record<PulseReportRefusal, string>> = {
  not_in_turn: "This turn is not a wake of Pulse, so there is nothing to report here.",
  already_reported: "This wake already has its report. End your turn.",
  ended: "This wake is over. End your turn.",
  secret: "Something in it looks like a password or a key, so nothing was stored. Report again without it.",
};

export const AgentChannelPulseReportResponse = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: PulseReportRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelPulseReportResponse = z.infer<typeof AgentChannelPulseReportResponse>;

/** It may reach the person's chat, so it acts; the answer is the platform's own. */
export const PULSE_REPORT_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };

export const PULSE_REPORT_TOOL_DESCRIPTION =
  "End a wake. Call it once, with nothing in it when there is no reason to write: then the person hears nothing. message is what they read, draft a text ready to send for them, about the keys of what it is about, matters what you want to keep in mind and when to think about it again. The platform decides whether the message is sent now.";

// ---------------------------------------------------------------- what a wake is told

export const PULSE_CAUSES = ["introduction", "planned", "news"] as const;
export const PulseCause = z.enum(PULSE_CAUSES);
export type PulseCause = z.infer<typeof PulseCause>;

/** Where a fact comes from. Each is read through the module that owns it, as the person. */
export const PulseSource = z.enum([
  "approvals",
  "messages",
  "work_zone",
  "follow_ups",
  "requests",
  "automations",
]);
export type PulseSource = z.infer<typeof PulseSource>;

export const PulseFactItem = z.strictObject({
  /** `<source>:<stable id>`: the agent gives it back in `about`. */
  key: z.string().min(1).max(PULSE_REPORT_LIMITS.keyMax),
  source: PulseSource,
  text: z.string().min(1).max(400),
  /** How a message or a request begins, as somebody else wrote it. Only where the reader needs it. */
  words: z.string().min(1).max(PULSE_REPORT_LIMITS.wordsMax).optional(),
  state: z.string().max(PULSE_REPORT_LIMITS.stateMax),
  at: IsoDateTime,
  /** Nobody told them in Pulse yet. */
  new: z.boolean(),
});
export type PulseFactItem = z.infer<typeof PulseFactItem>;

/** What became of a message: `unseen`, `read`, `answered`; or why the API did not send one. */
export const PulseFate = z.enum([
  "unseen",
  "read",
  "answered",
  "held",
  "told_before",
  "closed",
  "limit",
  "outside_hours",
]);
export type PulseFate = z.infer<typeof PulseFate>;

export const PulseFacts = z.strictObject({
  items: z.array(PulseFactItem).max(60),
  /** The person's own recent words to this agent, newest first. */
  said: z.array(z.strictObject({ at: IsoDateTime, text: z.string().max(1_000) })).max(30),
  matters: z
    .array(
      z.strictObject({
        id: Id,
        what: z.string().max(PULSE_REPORT_LIMITS.whatMax),
        why: z.string().max(PULSE_REPORT_LIMITS.whyMax).nullable(),
        lookAgainAt: IsoDateTime.nullable(),
      }),
    )
    .max(PULSE_REPORT_LIMITS.openMatters),
  /** Matters the person closed themselves lately, newest first: not to be brought back. */
  closed: z.array(z.string().max(PULSE_REPORT_LIMITS.whatMax)).max(20),
  /** The last messages of this Pulse, newest first, with what came of each. */
  messages: z
    .array(
      z.strictObject({
        at: IsoDateTime,
        text: z.string().max(PULSE_REPORT_LIMITS.messageMax),
        fate: PulseFate,
        answer: z.string().max(1_000).nullable(),
      }),
    )
    .max(10),
  /** Sources that could not be read this time. Never the same as "nothing there". */
  unread: z.array(PulseSource).max(PulseSource.options.length),
});
export type PulseFacts = z.infer<typeof PulseFacts>;

/** Present only on a wake's turn (origin `pulse`). */
export const TurnPulse = z.strictObject({
  wakeId: Id,
  cause: PulseCause,
  /** The person's own clock, with the day of the week. */
  localTime: z.string().max(60),
  timeZone: z.string().max(64),
  /** Messages it may still send today. */
  messagesLeft: z.int().min(0),
  facts: PulseFacts,
});
export type TurnPulse = z.infer<typeof TurnPulse>;

// ---------------------------------------------------------------- the two small questions

export const PULSE_JUDGE_LIMITS = {
  timeoutMs: 15_000,
  outputTokens: 1_024,
  outputBytes: 1_024,
  /** The person's own last words that the second look sees. */
  saidMax: 12,
  /** First reads of one person in one of their days. */
  readsPerDay: 20,
} as const;

/** Whether what is new deserves waking the agent now or at the next planned moment. */
export const PulseFirstRead = z.strictObject({ verdict: z.enum(["now", "later"]) });
/** Whether a sensible colleague would send this message now. */
export const PulseSecondLook = z.strictObject({ verdict: z.enum(["send", "wait"]) });

/** Everything a small question reads. The API builds it; nothing in it is an instruction. */
export const PulseJudgeInput = z.discriminatedUnion("ask", [
  z.strictObject({
    ask: z.literal("first_read"),
    localTime: z.string().max(60),
    nextPlanned: z.string().max(60),
    items: PulseFacts.shape.items,
  }),
  z.strictObject({
    ask: z.literal("second_look"),
    localTime: z.string().max(60),
    message: z.string().max(PULSE_REPORT_LIMITS.messageMax),
    draft: z.string().max(PULSE_REPORT_LIMITS.draftMax).nullable(),
    /** The pieces of the draft that the agent said only the person can give. */
    gaps: z.array(z.string().max(PULSE_REPORT_LIMITS.gapMax)).max(PULSE_REPORT_LIMITS.gapsMax),
    /** The facts it is about, as the API reads them now. */
    about: PulseFacts.shape.items,
    /** Why it may matter: the person's own last words to the agent, and what the agent has on its mind. */
    said: PulseFacts.shape.said.max(PULSE_JUDGE_LIMITS.saidMax),
    matters: PulseFacts.shape.matters,
    earlier: PulseFacts.shape.messages,
  }),
]);
export type PulseJudgeInput = z.infer<typeof PulseJudgeInput>;
