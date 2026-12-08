import { z } from "zod";
import { ActionHash, ApprovalRequestStatus } from "../approvals";
import { AutomationTimeZone } from "../automations";
import { ChannelSlug } from "../chat";
import { Id, IsoDateTime } from "../common";
import { Email } from "../identity";
import {
  AmountMinor,
  DecimalString,
  HrCurrency,
  HrFxSource,
  PercentString,
  parseRational,
  QuantityString,
  Totals,
} from "./money";
import { HrProfileFields, HrProfileState } from "./profile";
import { HrBreakType, HrDailyMinutes, HrTimeRules, HrWeeklyMinutes, HrWorkDays } from "./time";

/**
 * Phase 07.19 (D-02 … D-08, D-20, D-22, D-24, D-26, D-27, D-39, D-40; ADR-0054): the HR vocabulary every tier shares
 * (engine, database, API, agent tools, web). Every request is a strict object: unknown keys are refused, strings are
 * trimmed and bounded, amounts are safe integers in minor units, rates/quantities/percents are decimal strings. Dates
 * are `YYYY-MM-DD` strings in the organization's calendar, instants are ISO date-times. No BigInt ever crosses JSON.
 */

// ── Enums ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const HrPersonStatus = z.enum(["onboarding", "active", "left"]);
export type HrPersonStatus = z.infer<typeof HrPersonStatus>;

/** D-05: `direct` (the payer pays each person), `via_intermediary` (one aggregate funding), `invoice` (no calculation). */
export const HrRouteKind = z.enum(["direct", "via_intermediary", "invoice"]);
export type HrRouteKind = z.infer<typeof HrRouteKind>;

export const HrTermsBasis = z.enum(["monthly", "daily", "hourly", "per_unit", "invoice"]);
export type HrTermsBasis = z.infer<typeof HrTermsBasis>;

/** D-04: `monitor` never changes pay (anomalies only); `deduct` turns missed days into a deduction. */
export const HrTimePolicy = z.enum(["monitor", "deduct"]);
export type HrTimePolicy = z.infer<typeof HrTimePolicy>;

/** PD-04: `after_months` and `on_date` set an absolute amount; `every_months` adds a delta. */
export const HrRaiseKind = z.enum(["after_months", "every_months", "on_date"]);
export type HrRaiseKind = z.infer<typeof HrRaiseKind>;

/** D-27: `draft → proposed → confirmed → paying → closed`. */
export const HrMonthStatus = z.enum(["draft", "proposed", "confirmed", "paying", "closed"]);
export type HrMonthStatus = z.infer<typeof HrMonthStatus>;

export const HrLineKind = z.enum([
  "base",
  "adjustment",
  "bonus",
  "deduction",
  "invoice",
  "counter_value",
  "commission",
]);
export type HrLineKind = z.infer<typeof HrLineKind>;

/**
 * Where an engine line comes from; `time` (07.20, D-25) is a line derived from clock facts; `import` (07.21, D-25,
 * PD-12) is a ledger line of a past month brought in from Excel (never produced by the engine).
 */
export const HrLineSource = z.enum([
  "terms",
  "input",
  "invoice",
  "adjustment",
  "raise",
  "fx",
  "commission",
  "time",
  "import",
]);
export type HrLineSource = z.infer<typeof HrLineSource>;

/** PD-07: the ledger holds `agreed` (adjustments) and `confirmed` lines; funded/paid/received are columns elsewhere. */
export const HrLedgerStage = z.enum(["agreed", "confirmed"]);
export type HrLedgerStage = z.infer<typeof HrLedgerStage>;

export const HrAbsenceKind = z.enum(["vacation", "holiday", "sick", "personal", "unpaid"]);
export type HrAbsenceKind = z.infer<typeof HrAbsenceKind>;

/** 07.19's codes, then 07.20's time codes appended in `HrTimeAnomalyCode`'s order (D-24). */
export const HrAnomalyCode = z.enum([
  "no_terms",
  "no_route",
  "route_no_payer",
  "route_no_intermediary",
  "fx_missing",
  "fx_deviation",
  "input_missing",
  "invoice_missing",
  "currency_mismatch",
  "raise_currency_mismatch",
  "hours_span_rate_change",
  "raise_due",
  "no_entry",
  "unclosed_day",
  "long_day",
  "long_break",
  "hours_over",
  "hours_under",
  "invalid_sequence",
]);
export type HrAnomalyCode = z.infer<typeof HrAnomalyCode>;

/** PD-16: a funding without a frozen rate at Confirm waits for one (`awaiting_rate`). */
export const HrFundingStatus = z.enum(["awaiting_rate", "pending", "sent", "received", "problem", "void"]);
export type HrFundingStatus = z.infer<typeof HrFundingStatus>;

export const HrPayoutStatus = z.enum(["pending", "paid", "problem", "void"]);
export type HrPayoutStatus = z.infer<typeof HrPayoutStatus>;

export const HrAdjustmentKind = z.enum(["adjustment", "bonus", "deduction"]);
export type HrAdjustmentKind = z.infer<typeof HrAdjustmentKind>;

/**
 * 07.21 (D-20, D-45, PD-06): where a person's invitation stands, kept apart from `HrPersonStatus`. `none` = never
 * invited (externals, imported people), `unavailable` = the invite step could not create one (see `HrInviteIssue`).
 */
export const HrInvitationState = z.enum(["none", "pending", "expired", "accepted", "unavailable"]);
export type HrInvitationState = z.infer<typeof HrInvitationState>;

/** 07.21 (D-43, PD-03): why no invitation exists; the managers see it and may Invite again. */
export const HrInviteIssue = z.enum(["not_allowed", "already_member", "account_exists", "failed"]);
export type HrInviteIssue = z.infer<typeof HrInviteIssue>;

/** 07.21 (D-24, PD-10): what the recipient answered about a paid payout; `problem` may later become `received`. */
export const HrReceiptStatus = z.enum(["received", "problem"]);
export type HrReceiptStatus = z.infer<typeof HrReceiptStatus>;

// ── Scalars ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A pay period `YYYY-MM`. */
export const Period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "must be a period like 2031-01");
export type Period = z.infer<typeof Period>;

/** A calendar day `YYYY-MM-DD` (a real date: no month 13, no 30 February). */
export const IsoDate = z.iso.date();
export type IsoDate = z.infer<typeof IsoDate>;

/** A wall-clock time `HH:MM` (24 h). */
export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be a time like 09:00");
export type TimeOfDay = z.infer<typeof TimeOfDay>;

const Name = (max: number) => z.string().trim().min(1).max(max);
const Text = (max: number) => z.string().trim().max(max);
const NonNegativeMinor = AmountMinor.nonnegative();
const PositiveMinor = AmountMinor.positive();
const DayOfPayMonth = z.number().int().min(1).max(28);
const DayOfMonth = z.number().int().min(1).max(31);

function nonEmpty(value: object): boolean {
  return Object.keys(value).length > 0;
}

const NON_EMPTY = { message: "change at least one field" };

function datesInOrder(value: { startDate?: string | null; endDate?: string | null }): boolean {
  return !value.startDate || !value.endDate || value.endDate >= value.startDate;
}

const DATES_IN_ORDER = { message: "endDate must not precede startDate", path: ["endDate"] };

// ── Settings ───────────────────────────────────────────────────────────────────────────────────────────────────────

const settingsFields = {
  timeZone: AutomationTimeZone,
  calcDay: DayOfPayMonth,
  calcTime: TimeOfDay,
  chaseDay: DayOfMonth,
  chaseTime: TimeOfDay,
  /** PD-22: how far a fresh rate may move from the last stored one before the payer is asked (default "5"). */
  fxDeviationPercent: PercentString,
  managersConversationId: Id.nullable(),
};

/**
 * 07.20 (D-24, D-26, D-27, D-30, PD-30, PD-31): the time settings. Optional on `HrSettings` so 07.19 fixtures and
 * stored rows parse (PD-28); the API fills them.
 */
const timeSettingsFields = {
  /** D-26: the person-local morning time the unclosed-day follow-up runs. */
  timeCheckTime: TimeOfDay,
  /** PD-30: 1-6 labels, unique regardless of case. */
  breakTypes: z
    .array(HrBreakType)
    .min(1)
    .max(6)
    .refine((list) => new Set(list.map((b) => b.toLowerCase())).size === list.length, {
      message: "break types must be unique",
    }),
  ...HrTimeRules.shape,
  /** PD-17: the organization's holiday calendar when a group sets none. */
  calendarId: Id.nullable(),
  /** D-27, PD-22: the workers channel where the only post is the fixed presence sentence. */
  workersConversationId: Id.nullable(),
  /** PD-31: clock data counts for pay and notices only from this day (null = not started). */
  clockFrom: IsoDate.nullable(),
};

/** 07.21 (D-41, PD-11): a gated raise step becomes a proposal this many days before the calc day (≥ day 1). */
export const HR_RAISE_LEAD_DAYS_DEFAULT = 3;

/**
 * 07.21 (D-21, D-41, PD-07, PD-11): the agenda and profile settings. Optional on `HrSettings` so 07.20 fixtures and
 * stored rows parse (07.20 PD-28); the API fills them.
 */
const agendaSettingsFields = {
  /** D-41: days before the calc day the raise pass starts proposing due gated steps (default 3). */
  raiseLeadDays: z.number().int().min(0).max(27),
  /** D-21: what HR collects about each person (preset A by default; an empty list collects nothing). */
  profileFields: HrProfileFields,
};

/** One row per organization (D-24, D-28). `agentId` is null only if the HR agent was removed after setup. */
export const HrSettings = z.strictObject({
  agentId: Id.nullable(),
  ...settingsFields,
  ...z.strictObject(timeSettingsFields).partial().shape,
  ...z.strictObject(agendaSettingsFields).partial().shape,
  preset: z.literal("A").nullable(),
  nextRunAt: IsoDateTime.nullable(),
});
export type HrSettings = z.infer<typeof HrSettings>;

export const HrSettingsPatch = z
  .strictObject({ ...settingsFields, ...timeSettingsFields, ...agendaSettingsFields })
  .partial()
  .refine(nonEmpty, NON_EMPTY);
export type HrSettingsPatch = z.infer<typeof HrSettingsPatch>;

/**
 * `POST /hr/workers-channel` (07.20 D-05, D-27, PD-22): a new public channel named like `POST /channels` names one
 * (lowercase letters, digits, - and _), with the HR agent in it, stored as the workers channel.
 */
export const HrWorkersChannelCreate = z.strictObject({ name: ChannelSlug });
export type HrWorkersChannelCreate = z.infer<typeof HrWorkersChannelCreate>;

export const HrWorkersChannelCreated = z.strictObject({ conversationId: Id });
export type HrWorkersChannelCreated = z.infer<typeof HrWorkersChannelCreated>;

/** `POST /hr/setup` (D-29): creates the HR agent and applies preset A when asked. */
export const HrSetupRequest = z.strictObject({ preset: z.literal("A").optional() });
export type HrSetupRequest = z.infer<typeof HrSetupRequest>;

// ── Groups ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A ladder level (D-32): a name; the top step of preset A requires approval. */
export const HrLadderLevel = z.strictObject({ name: Name(40), requiresApproval: z.boolean() });
export type HrLadderLevel = z.infer<typeof HrLadderLevel>;

const HrLadder = z
  .array(HrLadderLevel)
  .max(10)
  .refine((levels) => new Set(levels.map((l) => l.name.toLowerCase())).size === levels.length, {
    message: "ladder level names must be unique",
  });

/**
 * 07.20 (D-23, PD-16, PD-17): a group's schedule and holiday calendar. Optional so 07.19 fixtures and stored rows
 * parse (PD-28); the API fills them (the database defaults Mon–Fri, 480).
 */
const groupTimeFields = {
  workDays: HrWorkDays.optional(),
  dailyMinutes: HrDailyMinutes.optional(),
  calendarId: Id.nullable().optional(),
};

/** D-04: groups drive behaviour (default route, time policy, currency, ladder; 07.20: schedule, calendar). */
export const HrGroup = z.strictObject({
  id: Id,
  name: Name(80),
  defaultRouteId: Id.nullable(),
  timePolicy: HrTimePolicy,
  currency: HrCurrency,
  ladder: HrLadder,
  archivedAt: IsoDateTime.nullable(),
  ...groupTimeFields,
});
export type HrGroup = z.infer<typeof HrGroup>;

export const HrGroupCreate = z.strictObject({
  name: Name(80),
  defaultRouteId: Id.nullable().default(null),
  timePolicy: HrTimePolicy,
  currency: HrCurrency,
  ladder: HrLadder.default([]),
  ...groupTimeFields,
});
export type HrGroupCreate = z.infer<typeof HrGroupCreate>;

export const HrGroupPatch = z
  .strictObject({
    name: Name(80),
    defaultRouteId: Id.nullable(),
    timePolicy: HrTimePolicy,
    currency: HrCurrency,
    ladder: HrLadder,
    archived: z.boolean(),
    ...groupTimeFields,
  })
  .partial()
  .refine(nonEmpty, NON_EMPTY);
export type HrGroupPatch = z.infer<typeof HrGroupPatch>;

// ── Pay routes ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * 07.21 (D-41, PD-11): the route's chase day overrides the organization's, clamped to the month's last day; null = the
 * organization's. Optional (no default) so a 07.20 row or request parses to the same object.
 */
const RouteChaseDay = DayOfMonth.nullable();

/** A pay route (D-05, D-07). Commission (D-08) is a percent of the counter-value plus an optional fixed part. */
export const HrPayRoute = z.strictObject({
  id: Id,
  name: Name(80),
  kind: HrRouteKind,
  payerUserId: Id.nullable(),
  intermediaryUserId: Id.nullable(),
  payCurrency: HrCurrency,
  fundingCurrency: HrCurrency.nullable(),
  fxSource: HrFxSource.nullable(),
  commissionPercent: PercentString,
  commissionFixedMinor: NonNegativeMinor,
  payByDay: DayOfPayMonth,
  archivedAt: IsoDateTime.nullable(),
  chaseDay: RouteChaseDay.optional(),
});
export type HrPayRoute = z.infer<typeof HrPayRoute>;

type PayRouteShape = {
  kind: HrRouteKind;
  intermediaryUserId: string | null;
  payCurrency: HrCurrency;
  fundingCurrency: HrCurrency | null;
  fxSource: HrFxSource | null;
};

/**
 * Route coherence: a via-intermediary route has a funding currency; a funding currency other than the pay currency
 * needs an FX source; an invoice route has no FX; only a via-intermediary route names an intermediary. The API applies
 * the same check to a patched route merged with its stored row (parse the merge with `HrPayRouteCreate`).
 */
function checkPayRoute(route: PayRouteShape, ctx: z.RefinementCtx): void {
  if (route.kind === "via_intermediary" && route.fundingCurrency === null) {
    ctx.addIssue({
      code: "custom",
      message: "a via-intermediary route needs a funding currency",
      path: ["fundingCurrency"],
    });
  }
  if (
    route.fundingCurrency !== null &&
    route.fundingCurrency !== route.payCurrency &&
    route.fxSource === null
  ) {
    ctx.addIssue({
      code: "custom",
      message: "a funding currency other than the pay currency needs an FX source",
      path: ["fxSource"],
    });
  }
  if (route.kind === "invoice" && (route.fxSource !== null || route.fundingCurrency !== null)) {
    ctx.addIssue({ code: "custom", message: "an invoice route has no FX", path: ["fxSource"] });
  }
  if (route.kind !== "via_intermediary" && route.intermediaryUserId !== null) {
    ctx.addIssue({
      code: "custom",
      message: "only a via-intermediary route has an intermediary",
      path: ["intermediaryUserId"],
    });
  }
}

export const HrPayRouteCreate = z
  .strictObject({
    name: Name(80),
    kind: HrRouteKind,
    payerUserId: Id.nullable().default(null),
    intermediaryUserId: Id.nullable().default(null),
    payCurrency: HrCurrency,
    fundingCurrency: HrCurrency.nullable().default(null),
    fxSource: HrFxSource.nullable().default(null),
    commissionPercent: PercentString.default("0"),
    commissionFixedMinor: NonNegativeMinor.default(0),
    payByDay: DayOfPayMonth,
    chaseDay: RouteChaseDay.optional(),
  })
  .superRefine(checkPayRoute);
export type HrPayRouteCreate = z.infer<typeof HrPayRouteCreate>;

/** The kind never changes after creation (create a new route instead); `archived` hides the route from new months. */
export const HrPayRoutePatch = z
  .strictObject({
    name: Name(80),
    payerUserId: Id.nullable(),
    intermediaryUserId: Id.nullable(),
    payCurrency: HrCurrency,
    fundingCurrency: HrCurrency.nullable(),
    fxSource: HrFxSource.nullable(),
    commissionPercent: PercentString,
    commissionFixedMinor: NonNegativeMinor,
    payByDay: DayOfPayMonth,
    archived: z.boolean(),
    chaseDay: RouteChaseDay,
  })
  .partial()
  .refine(nonEmpty, NON_EMPTY);
export type HrPayRoutePatch = z.infer<typeof HrPayRoutePatch>;

// ── People ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * 07.20 (D-22): the person's own time zone (null = the organization's HR zone). Optional so 07.19 fixtures and stored
 * rows parse (PD-28); the API fills it.
 */
const personTimeZone = AutomationTimeZone.nullable().optional();

/**
 * 07.21 (D-45, PD-06): a person's onboarding progress, apart from `status`: the invitation, whether an account is
 * linked, the profile's completeness. Filled for managers only (plan 12); optional so 07.20 rows parse.
 */
export const HrOnboardingSummary = z.strictObject({
  invitation: HrInvitationState,
  linked: z.boolean(),
  profile: HrProfileState,
  /** 07.21-12: why no invitation exists (`invitation: unavailable`), so the directory can say it in words. */
  issue: HrInviteIssue.nullable().optional(),
  /** 07.21-12: how many required fields are still empty (the directory's "N missing"), never which values. */
  missingCount: z.number().int().min(0).max(20).optional(),
});
export type HrOnboardingSummary = z.infer<typeof HrOnboardingSummary>;

/** A person the company pays, with or without a workspace account (D-02: `userId` is nullable). */
export const HrPerson = z.strictObject({
  id: Id,
  userId: Id.nullable(),
  displayName: Name(120),
  status: HrPersonStatus,
  startDate: IsoDate.nullable(),
  endDate: IsoDate.nullable(),
  groupIds: z.array(Id).max(20),
  notes: Text(2000),
  createdAt: IsoDateTime,
  timeZone: personTimeZone,
  onboarding: HrOnboardingSummary.optional(),
});
export type HrPerson = z.infer<typeof HrPerson>;

export const HrPersonCreate = z
  .strictObject({
    userId: Id.nullable().default(null),
    displayName: Name(120),
    status: HrPersonStatus.default("active"),
    startDate: IsoDate.nullable().default(null),
    endDate: IsoDate.nullable().default(null),
    groupIds: z.array(Id).max(20).default([]),
    notes: Text(2000).default(""),
    timeZone: personTimeZone,
  })
  .refine(datesInOrder, DATES_IN_ORDER);
export type HrPersonCreate = z.infer<typeof HrPersonCreate>;

/** Groups are set with `PUT /hr/people/:id/groups`, not here. */
export const HrPersonPatch = z
  .strictObject({
    userId: Id.nullable(),
    displayName: Name(120),
    status: HrPersonStatus,
    startDate: IsoDate.nullable(),
    endDate: IsoDate.nullable(),
    notes: Text(2000),
    timeZone: AutomationTimeZone.nullable(),
  })
  .partial()
  .refine(nonEmpty, NON_EMPTY)
  .refine(datesInOrder, DATES_IN_ORDER);
export type HrPersonPatch = z.infer<typeof HrPersonPatch>;

/** `PUT /hr/people/:id/groups` (D-04): the person's whole set of groups; it replaces the previous set. */
export const HrPersonGroupsPut = z.strictObject({
  groupIds: z
    .array(Id)
    .max(20)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: "group ids must be unique",
    }),
});
export type HrPersonGroupsPut = z.infer<typeof HrPersonGroupsPut>;

// ── Terms (D-03: optional; append-only, effective-dated) ──────────────────────────────────────────────────────────

/** One effective-dated row of a person's terms. `amountMinor` is null for the invoice basis (D-06). */
export const HrTerms = z.strictObject({
  id: Id,
  personId: Id,
  effectiveFrom: IsoDate,
  basis: HrTermsBasis,
  amountMinor: NonNegativeMinor.nullable(),
  currency: HrCurrency,
  perKmMinor: NonNegativeMinor.nullable(),
  routeId: Id.nullable(),
  paidVacations: z.boolean(),
  paidHolidays: z.boolean(),
  /** Overrides the group's time policy when set. */
  timePolicy: HrTimePolicy.nullable(),
  reason: Text(300),
  /** The row this one corrects (append-only correction). */
  corrects: Id.nullable(),
  /** PD-04: set when the row was appended by approving a gated raise step. */
  fromRaiseRuleId: Id.nullable(),
  raiseStepOn: IsoDate.nullable(),
  createdBy: Id.nullable(),
  createdByAgentId: Id.nullable(),
  createdAt: IsoDateTime,
  /**
   * 07.20 (D-23, PD-16): weekly minutes overriding the schedule's daily minutes. Optional forever: `HrTerms` is part of
   * stored engine snapshots (PD-02), so the API emits it only when set.
   */
  weeklyMinutes: HrWeeklyMinutes.nullable().optional(),
});
export type HrTerms = z.infer<typeof HrTerms>;

/**
 * One row of `GET /hr/people` (managers, 07.19-18): the person with the terms in force today and the next scheduled
 * row (both by the engine's rule, corrected rows left out), so the directory needs no request per person.
 */
export const HrPersonListItem = HrPerson.extend({
  currentTerms: HrTerms.nullable(),
  nextTerms: HrTerms.nullable(),
});
export type HrPersonListItem = z.infer<typeof HrPersonListItem>;

export const HrTermsCreate = z
  .strictObject({
    effectiveFrom: IsoDate,
    basis: HrTermsBasis,
    amountMinor: NonNegativeMinor.nullable().default(null),
    currency: HrCurrency,
    perKmMinor: NonNegativeMinor.nullable().default(null),
    routeId: Id.nullable().default(null),
    paidVacations: z.boolean().default(false),
    paidHolidays: z.boolean().default(false),
    timePolicy: HrTimePolicy.nullable().default(null),
    reason: Text(300).default(""),
    corrects: Id.nullable().default(null),
    /** 07.20 (PD-16, PD-28): optional, no default, so a 07.19 request parses to the same object. */
    weeklyMinutes: HrWeeklyMinutes.nullable().optional(),
  })
  .superRefine((terms, ctx) => {
    if (terms.basis === "invoice" && terms.amountMinor !== null) {
      ctx.addIssue({ code: "custom", message: "invoice terms carry no amount", path: ["amountMinor"] });
    }
    if (terms.basis !== "invoice" && terms.amountMinor === null) {
      ctx.addIssue({ code: "custom", message: `${terms.basis} terms need an amount`, path: ["amountMinor"] });
    }
    if (terms.basis !== "per_unit" && terms.perKmMinor !== null) {
      ctx.addIssue({
        code: "custom",
        message: "a per-km rate belongs to per-unit terms",
        path: ["perKmMinor"],
      });
    }
  });
export type HrTermsCreate = z.infer<typeof HrTermsCreate>;

// ── Hire (07.21: D-01, D-06, D-20, D-45, PD-02) ───────────────────────────────────────────────────────────────────

/** A new hire: always `active` from its start date (never `onboarding`, which the month build skips). */
export const HrHire = z.strictObject({
  displayName: Name(120),
  startDate: IsoDate,
  groupIds: z
    .array(Id)
    .max(20)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: "group ids must be unique",
    })
    .default([]),
  timeZone: AutomationTimeZone.nullable().optional(),
  notes: Text(2000).optional(),
});
export type HrHire = z.infer<typeof HrHire>;

/**
 * The `person.hire` change (a member of `HrChange`, which also refuses `invite` without an email): the person, the
 * optional first terms and, with `invite` and an email, an invitation sent after a manager confirms. Without an email,
 * or with `invite: false` (externals), nothing is ever sent.
 */
export const HrHireChange = z.strictObject({
  person: HrHire,
  /** Kept only in the proposal payload and identity's invitation (PD-02); never in `hr_people`, audit or logs. */
  email: Email.nullable().default(null),
  invite: z.boolean().default(true),
  terms: HrTermsCreate.nullable().default(null),
});
export type HrHireChange = z.infer<typeof HrHireChange>;

// ── Raise rules (PD-04) ────────────────────────────────────────────────────────────────────────────────────────────

/** A raise rule on a person xor a group. Gated steps (`requiresApproval`) are never applied by the engine. */
export const HrRaiseRule = z.strictObject({
  id: Id,
  personId: Id.nullable(),
  groupId: Id.nullable(),
  kind: HrRaiseKind,
  months: z.number().int().min(1).max(600).nullable(),
  onDate: IsoDate.nullable(),
  amountMinor: NonNegativeMinor.nullable(),
  deltaMinor: PositiveMinor.nullable(),
  currency: HrCurrency,
  levelName: Name(40).nullable(),
  requiresApproval: z.boolean(),
  supersedes: Id.nullable(),
  disabled: z.boolean(),
  createdAt: IsoDateTime,
});
export type HrRaiseRule = z.infer<typeof HrRaiseRule>;

const RAISE_FIELDS: Record<HrRaiseKind, { need: string[]; forbid: string[] }> = {
  after_months: { need: ["months", "amountMinor"], forbid: ["onDate", "deltaMinor"] },
  every_months: { need: ["months", "deltaMinor"], forbid: ["onDate", "amountMinor"] },
  on_date: { need: ["onDate", "amountMinor"], forbid: ["months", "deltaMinor"] },
};

export const HrRaiseRuleCreate = z
  .strictObject({
    personId: Id.nullable().default(null),
    groupId: Id.nullable().default(null),
    kind: HrRaiseKind,
    months: z.number().int().min(1).max(600).nullable().default(null),
    onDate: IsoDate.nullable().default(null),
    amountMinor: NonNegativeMinor.nullable().default(null),
    deltaMinor: PositiveMinor.nullable().default(null),
    currency: HrCurrency,
    levelName: Name(40).nullable().default(null),
    requiresApproval: z.boolean().default(false),
    supersedes: Id.nullable().default(null),
  })
  .superRefine((rule, ctx) => {
    if ((rule.personId === null) === (rule.groupId === null)) {
      ctx.addIssue({
        code: "custom",
        message: "a raise rule belongs to exactly one person or group",
        path: ["personId"],
      });
    }
    const fields = rule as Record<string, unknown>;
    const { need, forbid } = RAISE_FIELDS[rule.kind];
    for (const key of need) {
      if (fields[key] === null)
        ctx.addIssue({ code: "custom", message: `${rule.kind} needs ${key}`, path: [key] });
    }
    for (const key of forbid) {
      if (fields[key] !== null)
        ctx.addIssue({ code: "custom", message: `${rule.kind} takes no ${key}`, path: [key] });
    }
  });
export type HrRaiseRuleCreate = z.infer<typeof HrRaiseRuleCreate>;

// ── Monthly inputs (D-22, PD-06) ───────────────────────────────────────────────────────────────────────────────────

/** A quantity over a date range, so the rate in force on those days applies. `km` only for per-unit terms. */
export const HrQuantityEntry = z
  .strictObject({ from: IsoDate, to: IsoDate, quantity: QuantityString, km: QuantityString.optional() })
  .refine((entry) => entry.to >= entry.from, { message: "to must not precede from", path: ["to"] });
export type HrQuantityEntry = z.infer<typeof HrQuantityEntry>;

/**
 * A manual absence day of the monthly inputs (07.19). Named apart from 07.20's absence record (`HrAbsence` in
 * `absence.ts`), which is a requested and approved date range.
 */
export const HrInputAbsence = z.strictObject({ date: IsoDate, kind: HrAbsenceKind });
export type HrInputAbsence = z.infer<typeof HrInputAbsence>;

/** D-06: an invoice external's month line is the invoice amount, entered by a manager or proposed by the agent. */
export const HrInvoiceInput = z.strictObject({
  amountMinor: PositiveMinor,
  currency: HrCurrency,
  attachmentId: Id.nullable().default(null),
  note: Text(300).default(""),
});
export type HrInvoiceInput = z.infer<typeof HrInvoiceInput>;

/** `PUT /hr/people/:id/inputs/:period`: the person and period come from the path; the API checks dates fall in it. */
export const HrInputsPut = z.strictObject({
  days: z.array(HrQuantityEntry).max(31).default([]),
  hours: z.array(HrQuantityEntry).max(62).default([]),
  units: z.array(HrQuantityEntry).max(62).default([]),
  absences: z
    .array(HrInputAbsence)
    .max(31)
    .refine((list) => new Set(list.map((a) => a.date)).size === list.length, {
      message: "one absence per day",
    })
    .default([]),
  /** `deduct` on a monthly basis turns missed days into a deduction line (PD-06). */
  missedDays: QuantityString.nullable().default(null),
  invoice: HrInvoiceInput.nullable().default(null),
});
export type HrInputsPut = z.infer<typeof HrInputsPut>;

export const HrMonthlyInputs = HrInputsPut.extend({ personId: Id, period: Period });
export type HrMonthlyInputs = z.infer<typeof HrMonthlyInputs>;

// ── Adjustments (D-08: extras are compensated the next month; D-27: closed months never change) ──────────────────

/** Signed as it affects pay: a bonus is positive, a deduction negative, an adjustment any non-zero amount. */
export const HrAdjustment = z.strictObject({
  id: Id,
  personId: Id,
  period: Period,
  kind: HrAdjustmentKind,
  amountMinor: AmountMinor,
  currency: HrCurrency,
  reason: Name(120),
  correctsMonthId: Id.nullable(),
});
export type HrAdjustment = z.infer<typeof HrAdjustment>;

export const HrAdjustmentCreate = z
  .strictObject({
    period: Period,
    kind: HrAdjustmentKind,
    amountMinor: AmountMinor,
    currency: HrCurrency,
    reason: Name(120),
    correctsMonthId: Id.nullable().default(null),
  })
  .superRefine((adj, ctx) => {
    const ok =
      adj.kind === "bonus"
        ? adj.amountMinor > 0
        : adj.kind === "deduction"
          ? adj.amountMinor < 0
          : adj.amountMinor !== 0;
    if (!ok) {
      ctx.addIssue({
        code: "custom",
        message: "a bonus is positive, a deduction negative, an adjustment not zero",
        path: ["amountMinor"],
      });
    }
  });
export type HrAdjustmentCreate = z.infer<typeof HrAdjustmentCreate>;

// ── FX manual rate and build ───────────────────────────────────────────────────────────────────────────────────────

/**
 * A manager's manual rate (D-07): 1 base = rate quote, with an https evidence link. An agent's is a proposal (PD-26).
 * With `routeId` and `period` (both or neither, 07.19-11) it is that route's rate for that month: it supersedes the
 * fetched one, answers the payer's open question and rebuilds the month while it is open.
 */
export const HrManualRateCreate = z
  .strictObject({
    base: HrCurrency,
    quote: HrCurrency,
    rate: DecimalString,
    rateAt: IsoDateTime,
    evidenceUrl: z.url({ protocol: /^https$/ }).max(500),
    routeId: Id.optional(),
    period: Period.optional(),
  })
  .refine((r) => r.base !== r.quote, { message: "base and quote must differ", path: ["quote"] })
  .refine((r) => parseRational(r.rate).num > 0n, { message: "rate must be positive", path: ["rate"] })
  .refine((r) => (r.routeId === undefined) === (r.period === undefined), {
    message: "a route's rate names its month (routeId and period together)",
    path: ["period"],
  });
export type HrManualRateCreate = z.infer<typeof HrManualRateCreate>;

/** A stored FX rate (D-12): what a source answered or a manager entered; never its raw payload. */
export const HrFxRate = z.strictObject({
  id: Id,
  base: HrCurrency,
  quote: HrCurrency,
  rate: DecimalString,
  source: HrFxSource,
  rateAt: IsoDateTime,
  fetchedAt: IsoDateTime,
  evidenceUrl: z.string().max(500).nullable(),
  enteredBy: Id.nullable(),
  routeId: Id.nullable(),
  monthId: Id.nullable(),
});
export type HrFxRate = z.infer<typeof HrFxRate>;

/** `GET /hr/fx/latest?base&quote`: the latest rate of the pair a month used or a person entered. */
export const HrFxLatestQuery = z
  .strictObject({ base: HrCurrency, quote: HrCurrency })
  .refine((q) => q.base !== q.quote, { message: "base and quote must differ", path: ["quote"] });
export type HrFxLatestQuery = z.infer<typeof HrFxLatestQuery>;

/** `POST /hr/fx/manual` → the stored rate and whether its month was queued for a rebuild. */
export const HrManualRateResult = z.strictObject({ rate: HrFxRate, rebuildQueued: z.boolean() });
export type HrManualRateResult = z.infer<typeof HrManualRateResult>;

/** `POST /hr/fx/refresh`: read the route's source now (stored, never frozen into a month). */
export const HrFxRefreshRequest = z.strictObject({ routeId: Id });
export type HrFxRefreshRequest = z.infer<typeof HrFxRefreshRequest>;

/** The fresh rate and whether it jumped past the deviation limit from the last rate in use. */
export const HrFxRefreshResult = z.strictObject({ rate: HrFxRate, deviation: z.boolean() });
export type HrFxRefreshResult = z.infer<typeof HrFxRefreshResult>;

/** `POST /hr/months/build` (PD-11): the period defaults to the current one in the organization's time zone. */
export const HrBuildRequest = z.strictObject({ period: Period.optional() });
export type HrBuildRequest = z.infer<typeof HrBuildRequest>;

/** `202` of `POST /hr/months/build`: the month the `hr.month_build` job will (re)build. */
export const HrBuildAccepted = z.strictObject({ monthId: Id, period: Period });
export type HrBuildAccepted = z.infer<typeof HrBuildAccepted>;

// ── HrChange: the one proposal shape (D-26 `hr.change`, PD-18, PD-26) ─────────────────────────────────────────────

const change = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  z.strictObject({ kind: z.literal(kind), ...shape });

/** A change the agent proposes and a manager confirms; each kind carries the matching request schema. */
export const HrChange = z.discriminatedUnion("kind", [
  change("person.create", { person: HrPersonCreate }),
  change("person.update", { personId: Id, patch: HrPersonPatch }),
  change("group.create", { group: HrGroupCreate }),
  change("group.update", { groupId: Id, patch: HrGroupPatch }),
  change("route.create", { route: HrPayRouteCreate }),
  change("route.update", { routeId: Id, patch: HrPayRoutePatch }),
  change("terms.add", { personId: Id, terms: HrTermsCreate }),
  change("raise_rule.add", { rule: HrRaiseRuleCreate }),
  change("raise_step.approve", { personId: Id, ruleId: Id, effectiveOn: IsoDate }),
  change("inputs.set", { personId: Id, period: Period, inputs: HrInputsPut }),
  change("invoice.set", {
    personId: Id,
    period: Period,
    amountMinor: PositiveMinor,
    currency: HrCurrency,
    attachmentId: Id.nullable(),
  }),
  change("adjustment.add", { personId: Id, adjustment: HrAdjustmentCreate }),
  change("fx_rate.manual", { rate: HrManualRateCreate }),
  // 07.21-03 (D-01, D-06, D-45, PD-02): a hire. `invite` (true by default) needs an email; an external without an
  // account is `invite: false` and is never sent anything.
  change("person.hire", HrHireChange.shape).refine((c) => !c.invite || c.email !== null, {
    message: "invite_needs_email",
    path: ["email"],
  }),
]);
export type HrChange = z.infer<typeof HrChange>;
export type HrChangeKind = HrChange["kind"];

// ── Engine shapes (D-22) ───────────────────────────────────────────────────────────────────────────────────────────

/** One computed line; `breakdown` is rendered from the same numbers (hub "Engine" strings). */
export const HrLine = z.strictObject({
  personId: Id.nullable(),
  routeId: Id.nullable(),
  kind: HrLineKind,
  amountMinor: AmountMinor,
  currency: HrCurrency,
  breakdown: z.string().max(500),
  source: HrLineSource,
});
export type HrLine = z.infer<typeof HrLine>;

export const HrAnomaly = z.strictObject({
  code: HrAnomalyCode,
  personId: Id.nullable(),
  routeId: Id.nullable(),
});
export type HrAnomaly = z.infer<typeof HrAnomaly>;

/** A raise step falling due; `applied` is false for gated steps waiting for approval (PD-04). */
export const HrDueStep = z.strictObject({
  personId: Id,
  ruleId: Id,
  effectiveOn: IsoDate,
  levelName: Name(40).nullable(),
  amountMinor: AmountMinor,
  currency: HrCurrency,
  requiresApproval: z.boolean(),
  applied: z.boolean(),
});
export type HrDueStep = z.infer<typeof HrDueStep>;

/** The aggregate funding of a route (D-05, D-08): counter-value plus commission, in the funding currency. */
export const HrRouteFunding = z.strictObject({
  currency: HrCurrency,
  counterValueMinor: AmountMinor,
  commissionMinor: AmountMinor,
  totalMinor: AmountMinor,
  quoteId: Id.nullable(),
  breakdown: z.array(z.string().max(500)).max(4),
});
export type HrRouteFunding = z.infer<typeof HrRouteFunding>;

export const HrRouteFundingStatus = z.enum(["none", "ok", "rate_missing"]);
export type HrRouteFundingStatus = z.infer<typeof HrRouteFundingStatus>;

/** Totals per route, per currency (never summed across currencies). */
export const HrRouteTotals = z.strictObject({
  routeId: Id,
  kind: HrRouteKind,
  headcount: z.number().int().nonnegative(),
  pay: Totals,
  funding: HrRouteFunding.nullable(),
  fundingStatus: HrRouteFundingStatus,
});
export type HrRouteTotals = z.infer<typeof HrRouteTotals>;

// ── Views ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `GET /hr/access`: what the caller may see in the HR area. */
export const HrAccess = z.strictObject({
  setUp: z.boolean(),
  manager: z.boolean(),
  operator: z.boolean(),
  hasRecord: z.boolean(),
  agentId: Id.nullable(),
  canManageManagers: z.boolean(),
});
export type HrAccess = z.infer<typeof HrAccess>;

/** 07.21 (D-24, PD-10): the recipient's answer on a paid payout; optional so 07.20 answers parse. */
const receiptFields = {
  receiptStatus: HrReceiptStatus.nullable().optional(),
  receivedAt: IsoDateTime.nullable().optional(),
};

/** One of the caller's own payouts (My HR). */
export const HrMyPayment = z.strictObject({
  payoutId: Id,
  monthId: Id,
  period: Period,
  routeName: Name(80),
  amountMinor: AmountMinor,
  currency: HrCurrency,
  status: HrPayoutStatus,
  paidAt: IsoDateTime.nullable(),
  ...receiptFields,
  /** 07.21 (PD-10): the caller may answer this payout's receipt request now. */
  canAnswer: z.boolean().optional(),
});
export type HrMyPayment = z.infer<typeof HrMyPayment>;

/** `GET /hr/me`: the caller's own record, current terms and last payments. */
export const HrMe = z.strictObject({
  person: HrPerson.nullable(),
  currentTerms: HrTerms.nullable(),
  payments: z.array(HrMyPayment).max(24),
});
export type HrMe = z.infer<typeof HrMe>;

/** `GET /hr/raise-rules`: a person's or a group's effective rules (neither = every effective rule, managers only). */
export const HrRaiseRuleQuery = z
  .strictObject({ personId: Id.optional(), groupId: Id.optional() })
  .refine((q) => q.personId === undefined || q.groupId === undefined, {
    message: "filter by a person or a group, not both",
  });
export type HrRaiseRuleQuery = z.infer<typeof HrRaiseRuleQuery>;

/** `GET|PUT /hr/people/:id/inputs/:period`. */
export const HrInputsParams = z.strictObject({ id: Id, period: Period });
export type HrInputsParams = z.infer<typeof HrInputsParams>;

/** One confirmed month of a person (the latest confirmation's lines) and the payouts made from it. */
export const HrHistoryPeriod = z.strictObject({
  period: Period,
  monthId: Id,
  confirmationSeq: z.number().int().positive(),
  lines: z.array(HrLine).max(50),
  payouts: z.array(HrMyPayment).max(20),
});
export type HrHistoryPeriod = z.infer<typeof HrHistoryPeriod>;

/** `GET /hr/people/:id/history` (manager or the person): confirmed months, newest first. */
export const HrHistory = z.strictObject({
  personId: Id,
  periods: z.array(HrHistoryPeriod).max(60),
});
export type HrHistory = z.infer<typeof HrHistory>;

export const HrLogKind = z.enum(["terms", "raise_rule", "inputs", "adjustment", "payout"]);
export type HrLogKind = z.infer<typeof HrLogKind>;

/**
 * One event of a person's HR log (managers only), read from the HR tables themselves (never the audit log): `refId` is
 * the row, `summary` a short line rendered from its numbers.
 */
export const HrLogEntry = z.strictObject({
  at: IsoDateTime,
  kind: HrLogKind,
  refId: Id,
  period: Period.nullable(),
  byUserId: Id.nullable(),
  byAgentId: Id.nullable(),
  summary: z.string().max(300),
});
export type HrLogEntry = z.infer<typeof HrLogEntry>;

/** `GET /hr/people/:id/log`: newest first. */
export const HrLog = z.array(HrLogEntry).max(200);
export type HrLog = z.infer<typeof HrLog>;

/**
 * One HR manager (D-25, D-37): an admin by role (`via: "role"`, never removable here) or a member an admin added with a
 * user allow rule for `hr.manage` (`via: "rule"`, removable).
 */
export const HrManager = z.strictObject({
  userId: Id,
  displayName: z.string().max(200),
  via: z.enum(["role", "rule"]),
  removable: z.boolean(),
});
export type HrManager = z.infer<typeof HrManager>;

/** `GET|PUT|DELETE /hr/managers…`: every HR manager, by name. */
export const HrManagers = z.array(HrManager).max(400);
export type HrManagers = z.infer<typeof HrManagers>;

/** One person's row in the month: lines, totals per currency and last month's totals (for the Δ). */
export const HrMonthPersonRow = z.strictObject({
  personId: Id,
  displayName: Name(120),
  lines: z.array(HrLine).max(50),
  totals: Totals,
  previous: Totals.nullable(),
});
export type HrMonthPersonRow = z.infer<typeof HrMonthPersonRow>;

export const HrMonthRoute = HrRouteTotals.extend({
  name: Name(80),
  payByDay: DayOfPayMonth,
  people: z.array(HrMonthPersonRow).max(1000),
});
export type HrMonthRoute = z.infer<typeof HrMonthRoute>;

/** The month as the panel shows it (per-person lines; never posted outside the panel or a 1:1 DM, PD-17). */
export const HrMonthView = z.strictObject({
  id: Id,
  period: Period,
  status: HrMonthStatus,
  buildSeq: z.number().int().nonnegative(),
  confirmationSeq: z.number().int().nonnegative(),
  builtAt: IsoDateTime.nullable(),
  confirmedAt: IsoDateTime.nullable(),
  closedAt: IsoDateTime.nullable(),
  headcount: z.number().int().nonnegative(),
  routes: z.array(HrMonthRoute).max(100),
  unrouted: z.array(HrMonthPersonRow).max(1000),
  anomalies: z.array(HrAnomaly).max(2000),
  dueSteps: z.array(HrDueStep).max(1000),
  withoutTerms: z.array(z.strictObject({ personId: Id, displayName: Name(120) })).max(1000),
  approval: z.strictObject({ id: Id, actionHash: ActionHash, status: ApprovalRequestStatus }).nullable(),
  snapshotHash: ActionHash.nullable(),
  /** 07.21 (D-25): a past month brought in from Excel: closed, no snapshot, never rebuilt (PD-12). */
  imported: z.boolean().optional(),
});
export type HrMonthView = z.infer<typeof HrMonthView>;

/** One row of `GET /hr/months` (newest first): status and pay totals per currency, no person (PD-17). */
export const HrMonthSummary = z.strictObject({
  id: Id,
  period: Period,
  status: HrMonthStatus,
  buildSeq: z.number().int().nonnegative(),
  confirmationSeq: z.number().int().nonnegative(),
  builtAt: IsoDateTime.nullable(),
  confirmedAt: IsoDateTime.nullable(),
  headcount: z.number().int().nonnegative(),
  totals: Totals,
  /** 07.21 (D-25): a past month brought in from Excel: closed, no snapshot, never rebuilt (PD-12). */
  imported: z.boolean().optional(),
});
export type HrMonthSummary = z.infer<typeof HrMonthSummary>;

/**
 * A route's funding (D-05): payer → intermediary, one aggregate amount in the funding currency. The amounts are null
 * while it waits for a rate (`awaiting_rate`, 07.19-14). `problemNote` is the operator's last "There is a problem" note.
 */
export const HrFundingProgress = z.strictObject({
  id: Id,
  status: HrFundingStatus,
  currency: HrCurrency,
  counterValueMinor: AmountMinor.nullable(),
  commissionMinor: AmountMinor.nullable(),
  totalMinor: AmountMinor.nullable(),
  sentAt: IsoDateTime.nullable(),
  receivedAt: IsoDateTime.nullable(),
  problemNote: z.string().max(500).nullable().optional(),
});
export type HrFundingProgress = z.infer<typeof HrFundingProgress>;

export const HrPayoutProgress = z.strictObject({
  id: Id,
  payeeLabel: Name(160),
  amountMinor: AmountMinor,
  currency: HrCurrency,
  status: HrPayoutStatus,
  paidAt: IsoDateTime.nullable(),
  problemNote: z.string().max(500).nullable().optional(),
  ...receiptFields,
  /** 07.21 (PD-10): the person has a workspace account, so a receipt can be asked. */
  hasAccount: z.boolean().optional(),
  /** 07.21 (PD-10): the recipient attached an image to a problem (read through the HR route, never copied). */
  hasReceiptImage: z.boolean().optional(),
  /** 07.21 (D-24): the recipient's problem note, for the managers and the payout's operator only (never My HR). */
  receiptNote: z.string().max(500).nullable().optional(),
});
export type HrPayoutProgress = z.infer<typeof HrPayoutProgress>;

const progressCounts = { done: z.number().int().nonnegative(), total: z.number().int().nonnegative() };

/** Funding and payouts per route (D-05: the funding and the payouts are always shown apart). */
export const HrMonthProgress = z.strictObject({
  monthId: Id,
  period: Period,
  status: HrMonthStatus,
  routes: z
    .array(
      z.strictObject({
        routeId: Id,
        name: Name(80),
        kind: HrRouteKind,
        funding: HrFundingProgress.nullable(),
        payouts: z.array(HrPayoutProgress).max(1000),
        ...progressCounts,
        /** 07.21 (D-24): payouts the recipients confirmed received, of the paid ones that can be asked. */
        received: z.strictObject(progressCounts).optional(),
      }),
    )
    .max(100),
});
export type HrMonthProgress = z.infer<typeof HrMonthProgress>;

/** A pending mark the viewer may decide (D-39, PD-14): decided through `POST /api/v1/approvals/:id/decision`. */
export const HrMarkRef = z.strictObject({
  kind: z.enum(["funding_send", "funding_receive", "payout"]),
  id: Id,
  approvalId: Id,
  actionHash: ActionHash,
});
export type HrMarkRef = z.infer<typeof HrMarkRef>;

/** `GET /hr/payouts/mine`: the route steps where the caller is the payer or the intermediary. */
export const HrMyPayouts = z.strictObject({
  steps: z
    .array(
      z.strictObject({
        monthId: Id,
        period: Period,
        routeId: Id,
        routeName: Name(80),
        role: z.enum(["payer", "intermediary"]),
        /**
         * 07.19-19 (D-05): the other side of the funding, the intermediary for its payer and the payer for its
         * intermediary ("Send 7,357.69 EUR to <name>"); null without a funding. Optional: absent on older answers.
         */
        counterpartLabel: Name(160).nullable().optional(),
        funding: HrFundingProgress.nullable(),
        payouts: z.array(HrPayoutProgress).max(1000),
        approvals: z.array(HrMarkRef).max(1001),
      }),
    )
    .max(200),
});
export type HrMyPayouts = z.infer<typeof HrMyPayouts>;

/** `POST /hr/payouts/:id/problem` and `/hr/fundings/:id/problem` (D-05, 07.19-14): what went wrong, for the managers. */
export const HrMarkProblem = z.strictObject({ note: z.string().trim().min(1).max(500) });
export type HrMarkProblem = z.infer<typeof HrMarkProblem>;

/** `200` of a problem report: the row is `problem` and a fresh mark request is pending for its operator. */
export const HrMarkProblemResult = z.strictObject({
  id: Id,
  status: z.literal("problem"),
  approvalId: Id,
  actionHash: ActionHash,
});
export type HrMarkProblemResult = z.infer<typeof HrMarkProblemResult>;

/** `200` of `POST /hr/months/:id/reopen` (D-38): the month is back to draft and its rebuild is queued. */
export const HrMonthReopened = z.strictObject({
  monthId: Id,
  period: Period,
  status: z.literal("draft"),
  voided: z.strictObject({
    fundings: z.number().int().nonnegative(),
    payouts: z.number().int().nonnegative(),
  }),
});
export type HrMonthReopened = z.infer<typeof HrMonthReopened>;

// ── Onboarding and receipts (07.21) ─────────────────────────────────────────────────────────────────────────────

/** An invitation link as identity builds it (http allowed for self-hosted local servers). */
const InvitationLink = z.url({ protocol: /^https?$/ }).max(2048);

/**
 * `GET /hr/people/:id/onboarding` (managers, D-20, D-43, D-45, PD-05, PD-06): the invitation (with its link, shown in
 * the panel only, never in a chat message), whether an account is linked and the profile's completeness.
 */
export const HrOnboardingView = z.strictObject({
  personId: Id,
  invitation: z.strictObject({
    state: HrInvitationState,
    issue: HrInviteIssue.nullable(),
    invitedAt: IsoDateTime.nullable(),
    expiresAt: IsoDateTime.nullable(),
    link: InvitationLink.nullable(),
  }),
  linked: z.boolean(),
  profile: z.strictObject({ state: HrProfileState, missing: z.array(z.string().max(60)).max(20) }),
  canInvite: z.boolean(),
  mailerAvailable: z.boolean(),
});
export type HrOnboardingView = z.infer<typeof HrOnboardingView>;

/** `POST /hr/people/:id/invite` (D-43, PD-03): invite, or resend to the stored address when no email is given. */
export const HrInviteRequest = z.strictObject({ email: Email.optional() });
export type HrInviteRequest = z.infer<typeof HrInviteRequest>;

/**
 * `POST /hr/payouts/:id/receipt` (D-24, PD-10): the recipient's answer. `received` carries nothing else; `problem` may
 * carry a note and an image (the panel only).
 */
export const HrReceiptAnswer = z
  .strictObject({
    outcome: HrReceiptStatus,
    note: z.string().trim().max(500).optional(),
    attachmentId: Id.optional(),
  })
  .superRefine((answer, ctx) => {
    if (answer.outcome === "received" && answer.note !== undefined) {
      ctx.addIssue({ code: "custom", message: "only a problem carries a note", path: ["note"] });
    }
    if (answer.outcome === "received" && answer.attachmentId !== undefined) {
      ctx.addIssue({ code: "custom", message: "only a problem carries an image", path: ["attachmentId"] });
    }
  });
export type HrReceiptAnswer = z.infer<typeof HrReceiptAnswer>;
