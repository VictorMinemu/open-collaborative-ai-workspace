import { z } from "zod";
import type { HrToolName } from "./bot-capabilities";
import { Id } from "./common";
import { HrAbsenceCreate } from "./hr/absence";
import { DecimalString, HrCurrency, QuantityString } from "./hr/money";
import { HrProfileValues } from "./hr/profile";
import { HrPersonStatus, HrTermsBasis, IsoDate, Period } from "./hr/schemas";
import { HrCorrectionCreate } from "./hr/time";

/**
 * The HR agent's tools on the Agent Channel API (Phase 07.19, D-30, D-35, D-36, PD-18, PD-19; ADR-0054; 07.20 D-32;
 * 07.21 D-27). The fourteen `ocw_hr_*` tools (`HR_TOOL_NAMES` in `bot-capabilities.ts`) each post one strict body to
 * `POST /agent-channel/v1/hr/<verb>`; the API re-decides the turn, the agent (only the organization's HR agent), the
 * asker and the audience (personal data only in a 1:1 DM with its owner or a manager, D-36), and answers
 * server-rendered text the plugin relays verbatim, or one fixed refusal sentence. The agent never computes an amount:
 * every figure comes from the engine through these answers.
 *
 * The bodies name the delivered turn and the bot, plus the tool's own arguments; never the asker, a conversation or an
 * audience (the API reads those from the stored turn). Arguments are model-written and untrusted: bounded, strict,
 * and parsed again by the API. `ocw_hr_propose.change` is a bounded opaque object here (PD-18): the API parses it as
 * `HrChange`, so the plugin mirror stays small.
 *
 * Apache-2.0 contracts. Imports `zod`, `./common`, `./hr/*` and the `HrToolName` type of `./bot-capabilities`.
 */

// ---------------------------------------------------------------- limits (PD-19)

/**
 * `callsPerTurn`: HR calls one turn may make (refusals counted), the API's own bound, apart from the cap of 8.
 * `askPerTurn`: `ocw_hr_ask` calls one turn may make. Characters are UTF-16 code units; `changeMaxBytes` is the UTF-8
 * size of `JSON.stringify(change)`.
 */
export const HR_TOOL_LIMITS = {
  callsPerTurn: 16,
  askPerTurn: 2,
  questionMaxChars: 500,
  noteMaxChars: 500,
  textMaxChars: 4000,
  changeMaxBytes: 8192,
} as const;

/** `ocw_hr_people.query` and `ocw_hr_history.months` bounds. */
const QUERY_MAX_CHARS = 80;
const HISTORY_MONTHS_MAX = 12;
/** 07.20 `ocw_hr_absences.year` bounds (a balance year, labelled by the calendar year it starts in). */
const ABSENCE_YEAR_MIN = 2000;
const ABSENCE_YEAR_MAX = 2100;

// ---------------------------------------------------------------- bodies (D-30)

const turn = { eventId: Id, agentId: Id } as const;

/** `ocw_hr_me`: the asker's own HR record (terms, last payments). */
export const HrMeBody = z.strictObject({ ...turn });
export type HrMeBody = z.infer<typeof HrMeBody>;

/** `ocw_hr_people`: the directory (managers), or counts by group outside a 1:1 DM. */
export const HrPeopleBody = z.strictObject({
  ...turn,
  query: z.string().trim().max(QUERY_MAX_CHARS).optional(),
  groupId: Id.optional(),
  status: HrPersonStatus.optional(),
});
export type HrPeopleBody = z.infer<typeof HrPeopleBody>;

/** `ocw_hr_person`: one person's profile and current terms. */
export const HrPersonBody = z.strictObject({ ...turn, personId: Id });
export type HrPersonBody = z.infer<typeof HrPersonBody>;

/** `ocw_hr_month`: a month's state and totals (the current one when `period` is absent). */
export const HrMonthBody = z.strictObject({ ...turn, period: Period.optional() });
export type HrMonthBody = z.infer<typeof HrMonthBody>;

/** `ocw_hr_history`: the last `months` (1 … 12) of payments of a person (the asker when absent). */
export const HrHistoryBody = z.strictObject({
  ...turn,
  personId: Id.optional(),
  months: z.number().int().min(1).max(HISTORY_MONTHS_MAX).optional(),
});
export type HrHistoryBody = z.infer<typeof HrHistoryBody>;

/** `ocw_hr_calc`: the engine's result for a person and month, with its breakdown. */
export const HrCalcBody = z.strictObject({ ...turn, personId: Id, period: Period.optional() });
export type HrCalcBody = z.infer<typeof HrCalcBody>;

/** What-if terms for `ocw_hr_simulate`: an amount as a decimal string in the currency's major unit. */
export const HrSimulateTerms = z.strictObject({
  basis: HrTermsBasis,
  amount: DecimalString,
  currency: HrCurrency,
  effectiveFrom: IsoDate.optional(),
});
export type HrSimulateTerms = z.infer<typeof HrSimulateTerms>;

/** What-if monthly counts for `ocw_hr_simulate`. */
export const HrSimulateInputs = z.strictObject({
  days: QuantityString.optional(),
  hours: QuantityString.optional(),
  units: QuantityString.optional(),
  missedDays: QuantityString.optional(),
});
export type HrSimulateInputs = z.infer<typeof HrSimulateInputs>;

/** `ocw_hr_simulate`: the engine run on hypothetical terms or inputs; nothing is stored. */
export const HrSimulateBody = z.strictObject({
  ...turn,
  personId: Id,
  period: Period.optional(),
  terms: HrSimulateTerms.optional(),
  inputs: HrSimulateInputs.optional(),
});
export type HrSimulateBody = z.infer<typeof HrSimulateBody>;

/** `ocw_hr_convert`: an amount converted with the month's frozen rate (or today's when no period). */
export const HrConvertBody = z.strictObject({
  ...turn,
  amount: DecimalString,
  from: HrCurrency,
  to: HrCurrency,
  period: Period.optional(),
});
export type HrConvertBody = z.infer<typeof HrConvertBody>;

/** `ocw_hr_fx_rate`: the current rate for a pair; `refresh` asks the API to fetch a fresh one. */
export const HrFxRateBody = z.strictObject({
  ...turn,
  from: HrCurrency,
  to: HrCurrency,
  refresh: z.boolean().optional(),
});
export type HrFxRateBody = z.infer<typeof HrFxRateBody>;

/** UTF-8 size of a JSON value, or `Infinity` when it cannot be serialised. */
function jsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * PD-18: an opaque object with a non-empty string `kind`, at most `changeMaxBytes` of JSON. The API parses it as
 * `HrChange`; anything else is refused `invalid` there.
 */
export const HrProposeChange = z
  .record(z.string(), z.unknown())
  .refine((change) => typeof change.kind === "string" && change.kind.length > 0, {
    message: "a change names its kind",
  })
  .refine((change) => jsonBytes(change) <= HR_TOOL_LIMITS.changeMaxBytes, {
    message: `at most ${HR_TOOL_LIMITS.changeMaxBytes} bytes`,
  });
export type HrProposeChange = z.infer<typeof HrProposeChange>;

/** `ocw_hr_propose`: one `hr.change` proposal a manager confirms on its card. */
export const HrProposeBody = z.strictObject({
  ...turn,
  change: HrProposeChange,
  note: z.string().trim().max(HR_TOOL_LIMITS.noteMaxChars).optional(),
});
export type HrProposeBody = z.infer<typeof HrProposeBody>;

/**
 * Re-checks a proposal's fields (without its `kind`) against the panel's own DTO, so the cross-field rules (a
 * correction changes something; an absence's range and half days) are stated once, in `hr/time` and `hr/absence`.
 */
function asTheDto(dto: z.ZodType) {
  return (proposal: { kind: string }, ctx: z.RefinementCtx): void => {
    const { kind: _kind, ...fields } = proposal;
    const parsed = dto.safeParse(fields);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
    }
  };
}

const { personId: _personId, ...absenceFields } = HrAbsenceCreate.shape;

/**
 * 07.20 (D-32, RD-08, PD-10, PD-11): the time and absence kinds of `ocw_hr_propose.change`. The API parses this before
 * `HrChange`; the wire body stays the opaque `HrProposeChange` (07.19 PD-18), so the plugin mirror never parses it.
 * - `time.correct`: `HrCorrectionCreate` (local wall times `HH:MM` on `date`, `nextDay` past midnight, a reason of
 *   1-300 characters); without `personId` the asker's own day (the person confirms the card), with it a manager's.
 * - `absence.request`: `HrAbsenceCreate` without `personId`: only the asker's own time off (they confirm the card).
 * - `absence.decide`: a manager's card on a pending request; the card carries the decision, not the proposal.
 * Any other `kind` fails here and falls through to the 07.19 `HrChange` path.
 */
export const HrTimeProposal = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("time.correct"), ...HrCorrectionCreate.shape })
    .superRefine(asTheDto(HrCorrectionCreate)),
  z
    .strictObject({ kind: z.literal("absence.request"), ...absenceFields })
    .superRefine(asTheDto(HrAbsenceCreate)),
  z.strictObject({ kind: z.literal("absence.decide"), absenceId: Id }),
]);
export type HrTimeProposal = z.infer<typeof HrTimeProposal>;

/** `ocw_hr_ask`: one question to a person (in the HR agent's DM with them). */
export const HrAskBody = z.strictObject({
  ...turn,
  personId: Id,
  question: z.string().trim().min(1).max(HR_TOOL_LIMITS.questionMaxChars),
});
export type HrAskBody = z.infer<typeof HrAskBody>;

/**
 * 07.20 (D-32) `ocw_hr_time`: hours for one day (`date`), the week holding `weekOf`, or a month (`period`); at most one
 * of the three (none = today and this week). `personId` absent = the asker; naming anyone else is a manager's.
 */
export const HrTimeBody = z
  .strictObject({
    ...turn,
    personId: Id.optional(),
    date: IsoDate.optional(),
    weekOf: IsoDate.optional(),
    period: Period.optional(),
  })
  .refine((b) => [b.date, b.weekOf, b.period].filter((v) => v !== undefined).length <= 1, {
    message: "name at most one of date, weekOf and period",
  });
export type HrTimeBody = z.infer<typeof HrTimeBody>;

/**
 * 07.20 (D-32) `ocw_hr_absences`: time-off balances (server-computed) and requests of one balance year (the current one
 * when `year` is absent). `personId` absent = the asker; naming anyone else is a manager's.
 */
export const HrAbsencesBody = z.strictObject({
  ...turn,
  personId: Id.optional(),
  year: z.number().int().min(ABSENCE_YEAR_MIN).max(ABSENCE_YEAR_MAX).optional(),
});
export type HrAbsencesBody = z.infer<typeof HrAbsencesBody>;

/**
 * 07.21 (D-22, D-27) `ocw_hr_profile`: a person's profile (`personId` absent = the asker; naming anyone else is a
 * manager's). `propose` (≤ 20 values by field key, each ≤ 1000 characters) asks the API to open a profile card the
 * person confirms; the API checks the values against the organization's fields (`profile_invalid`, `profile_no_fields`).
 */
export const HrProfileBody = z.strictObject({
  ...turn,
  personId: Id.optional(),
  propose: HrProfileValues.optional(),
});
export type HrProfileBody = z.infer<typeof HrProfileBody>;

/** The body schema of each tool, in `HR_TOOL_NAMES` order. */
export const HrToolBody = {
  ocw_hr_me: HrMeBody,
  ocw_hr_people: HrPeopleBody,
  ocw_hr_person: HrPersonBody,
  ocw_hr_month: HrMonthBody,
  ocw_hr_history: HrHistoryBody,
  ocw_hr_calc: HrCalcBody,
  ocw_hr_simulate: HrSimulateBody,
  ocw_hr_convert: HrConvertBody,
  ocw_hr_fx_rate: HrFxRateBody,
  ocw_hr_propose: HrProposeBody,
  ocw_hr_ask: HrAskBody,
  ocw_hr_time: HrTimeBody,
  ocw_hr_absences: HrAbsencesBody,
  ocw_hr_profile: HrProfileBody,
} as const satisfies { readonly [K in HrToolName]: z.ZodType };
export type HrToolBody<K extends HrToolName = HrToolName> = z.infer<(typeof HrToolBody)[K]>;

// ---------------------------------------------------------------- refusals and answers (D-36)

/**
 * Why an HR call was refused. `unknown_turn` / `not_in_turn`: the turn is gone or did not offer the tool;
 * `not_hr_agent`: not the organization's HR agent; `not_set_up`: HR is not set up; `not_found`: no such row, or one the
 * asker cannot see (never a hint which); `manager_only`; `personal_dm_only` (D-36); `no_terms`; `fx_unavailable`;
 * `tainted` (`ocw_hr_ask` after outside content); `limit_reached` (per-turn bounds); `invalid` (a change that is not an
 * `HrChange`, or a bad argument); `no_account` (the person has no member to ask); `month_closed`. 07.20 (PD-10, PD-11):
 * `correction_invalid` (the corrected day would derive `invalid`); `future_time` (a proposed time after now);
 * `absence_overlap` (the person already has time off on those days); `not_pending` (a request already decided or
 * cancelled). 07.21 (D-22, D-27): `profile_invalid` (`ocw_hr_profile.propose` values that fail the organization's
 * fields); `profile_no_fields` (the organization has no profile fields to propose).
 */
export const HrToolRefusal = z.enum([
  "unknown_turn",
  "not_in_turn",
  "not_hr_agent",
  "not_set_up",
  "not_found",
  "manager_only",
  "personal_dm_only",
  "no_terms",
  "fx_unavailable",
  "tainted",
  "limit_reached",
  "invalid",
  "no_account",
  "month_closed",
  "correction_invalid",
  "future_time",
  "absence_overlap",
  "not_pending",
  "profile_invalid",
  "profile_no_fields",
]);
export type HrToolRefusal = z.infer<typeof HrToolRefusal>;

/** D-36: the one sentence an HR tool answers when personal data is asked for outside a 1:1 DM. */
export const HR_PERSONAL_DM_SENTENCE = "Personal HR data is only shared in a private chat with the HR agent.";

/** The one fixed sentence per refusal the model reads; never interpolated (T-07.19-05-03). */
export const HR_TOOL_SENTENCES: Readonly<Record<HrToolRefusal, string>> = {
  unknown_turn: "This turn is no longer active. Answer the person without HR tools.",
  not_in_turn: "HR tools are not available on this turn.",
  not_hr_agent: "Only the organization's HR agent can use HR tools.",
  not_set_up: "HR is not set up in this organization yet. An HR manager can set it up in the HR panel.",
  not_found: "I could not find that, or it is not visible to the person asking.",
  manager_only: "Only an HR manager can see that.",
  personal_dm_only: HR_PERSONAL_DM_SENTENCE,
  no_terms: "There are no pay terms for that person and month, so there is nothing to calculate.",
  fx_unavailable: "I could not get that exchange rate. Ask the payer for it, or enter it in the HR panel.",
  tainted: "I can't send messages after reading outside content in this turn.",
  limit_reached: "That is the limit of HR tool calls for this turn. Answer with what you have.",
  invalid: "That request is not valid. Check the arguments and try again.",
  no_account: "That person has no account in this workspace, so I cannot message them.",
  month_closed: "That month is closed and cannot change. Propose an adjustment in a later month instead.",
  correction_invalid: "That change would leave the day out of order. Check the times with the person.",
  future_time: "That time is in the future. Ask the person when they really finished.",
  absence_overlap: "The person already has time off on some of those days.",
  not_pending: "That request was already decided or cancelled.",
  profile_invalid: "Some answers are not in the right format. Ask again for the fields the tool named.",
  profile_no_fields: "Your organization has not set up any profile fields yet. Ask an HR manager.",
};

/** An answered call: server-rendered text, whether it carries personal data, and the approval a proposal opened. */
export const HrToolAnswered = z.strictObject({
  ok: z.literal(true),
  text: z.string().min(1).max(HR_TOOL_LIMITS.textMaxChars),
  personal: z.boolean(),
  approvalId: Id.optional(),
});
export type HrToolAnswered = z.infer<typeof HrToolAnswered>;

/** A refused call: its code and that code's fixed sentence. */
export const HrToolRefused = z.strictObject({
  ok: z.literal(false),
  code: HrToolRefusal,
  sentence: z.string().min(1).max(300),
});
export type HrToolRefused = z.infer<typeof HrToolRefused>;

/** Every HR route's answer. */
export const HrToolAnswer = z.discriminatedUnion("ok", [HrToolAnswered, HrToolRefused]);
export type HrToolAnswer = z.infer<typeof HrToolAnswer>;
