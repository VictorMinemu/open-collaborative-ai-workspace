import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { addDays, addMonthsClamped, assertIsoDate, isoWeekday } from "./dates";
import { IsoDate, Period } from "./schemas";

/**
 * Phase 07.20 (D-28, D-29, ADR-0055): absences, their types and policies, and balances. Units are half days: one
 * function counts them for the API, the engine, the agent and the panel, so a request's working days and the balance
 * it leaves are computed one way everywhere. Dates are `YYYY-MM-DD` in the organization's calendar; all date math is
 * integer arithmetic through `dates.ts` (no `Date`). An unset allowance (D-41) stays unset: the balance says so and no
 * number is invented.
 */

const Name = (max: number) => z.string().trim().min(1).max(max);
const Text = (max: number) => z.string().trim().max(max);

/** The longest absence one request may cover, in calendar days (inclusive). */
export const HR_ABSENCE_MAX_SPAN_DAYS = 366;

/** An allowance or a cap in half days (0 … 365 days). */
const AllowanceHalves = z.number().int().min(0).max(730);
/** Half days of one request (at most 366 working days). */
const RequestHalves = z
  .number()
  .int()
  .min(0)
  .max(2 * HR_ABSENCE_MAX_SPAN_DAYS);
/** Half days in a balance: approved or recorded absences may exceed the entitlement, so remainders can go negative. */
const BalanceHalves = z.number().int().min(-10_000).max(10_000);
const Year = z.number().int().min(1970).max(9998);

// ── Types and policies (PD-12, PD-13) ──────────────────────────────────────────────────────────────────────────────

/** An absence type key: built-ins are `vacation`, `sick`, `personal`, `unpaid`; organizations add their own slugs. */
export const HrAbsenceTypeKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,31}$/, "must be 2-32 lowercase letters, digits or _ starting with a letter");
export type HrAbsenceTypeKey = z.infer<typeof HrAbsenceTypeKey>;

/** PD-12: whether a type is paid; `"terms"` follows the terms' `paidVacations` (vacation only). */
export const HrAbsencePaid = z.union([z.boolean(), z.literal("terms")]);
export type HrAbsencePaid = z.infer<typeof HrAbsencePaid>;

/** PD-12: the four built-in types, constants in contracts (organization types are rows). */
export const HR_BUILTIN_ABSENCE_TYPES: readonly Readonly<{
  key: string;
  label: string;
  paid: HrAbsencePaid;
}>[] = Object.freeze(
  [
    { key: "vacation", label: "Vacation", paid: "terms" as const },
    { key: "sick", label: "Sick leave", paid: true },
    { key: "personal", label: "Personal", paid: true },
    { key: "unpaid", label: "Unpaid leave", paid: false },
  ].map((type) => Object.freeze(type)),
);

const BUILTIN_KEYS: ReadonlySet<string> = new Set(HR_BUILTIN_ABSENCE_TYPES.map((type) => type.key));

/** Whether `key` names one of the four built-in types. */
export function isBuiltinAbsenceType(key: string): boolean {
  return BUILTIN_KEYS.has(key);
}

export const HrAbsenceType = z.strictObject({
  key: HrAbsenceTypeKey,
  label: Name(40),
  paid: HrAbsencePaid,
  builtIn: z.boolean(),
  archivedAt: IsoDateTime.nullable(),
});
export type HrAbsenceType = z.infer<typeof HrAbsenceType>;

/** `POST /hr/absence-types`: a custom type never reuses a built-in key and is paid or not (never "terms"). */
export const HrAbsenceTypeCreate = z
  .strictObject({ key: HrAbsenceTypeKey, label: Name(40), paid: z.boolean() })
  .refine((value) => !isBuiltinAbsenceType(value.key), {
    message: "that key is a built-in type",
    path: ["key"],
  });
export type HrAbsenceTypeCreate = z.infer<typeof HrAbsenceTypeCreate>;

/** `PATCH /hr/absence-types/:key`. */
export const HrAbsenceTypePatch = z
  .strictObject({
    label: Name(40).optional(),
    paid: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "change at least one field" });
export type HrAbsenceTypePatch = z.infer<typeof HrAbsenceTypePatch>;

/** PD-14: `upfront` grants the year at once; `monthly` accrues per completed month. */
export const HrAbsenceAccrual = z.enum(["upfront", "monthly"]);
export type HrAbsenceAccrual = z.infer<typeof HrAbsenceAccrual>;

const YearStartMonth = z.number().int().min(1).max(12);

/**
 * D-41, PD-13: one policy per type × group (group null = the organization's fallback). `daysPerYearHalves = null` is
 * "Not set"; `carryOverCapHalves = null` is no cap. `reducesMonthly` (D-44) only matters for unpaid absences on a
 * fixed monthly basis.
 */
export const HrAbsencePolicy = z.strictObject({
  id: Id,
  typeKey: HrAbsenceTypeKey,
  groupId: Id.nullable(),
  daysPerYearHalves: AllowanceHalves.nullable(),
  accrual: HrAbsenceAccrual,
  carryOverCapHalves: AllowanceHalves.nullable(),
  yearStartMonth: YearStartMonth,
  reducesMonthly: z.boolean(),
});
export type HrAbsencePolicy = z.infer<typeof HrAbsencePolicy>;

/** `PUT /hr/absence-policies`: one row per (type, group), replaced as a whole. */
export const HrAbsencePolicyPut = z.strictObject({
  typeKey: HrAbsenceTypeKey,
  groupId: Id.nullable().default(null),
  daysPerYearHalves: AllowanceHalves.nullable(),
  accrual: HrAbsenceAccrual.default("upfront"),
  carryOverCapHalves: AllowanceHalves.nullable().default(null),
  yearStartMonth: YearStartMonth.default(1),
  reducesMonthly: z.boolean().default(true),
});
export type HrAbsencePolicyPut = z.infer<typeof HrAbsencePolicyPut>;

// ── Absences (D-28, PD-11) ─────────────────────────────────────────────────────────────────────────────────────────

/** PD-11: `proposed` (an agent request awaiting the person's card) → `requested` → `approved | rejected`; `cancelled`. */
export const HrAbsenceStatus = z.enum(["proposed", "requested", "approved", "rejected", "cancelled"]);
export type HrAbsenceStatus = z.infer<typeof HrAbsenceStatus>;

export const HrAbsenceVia = z.enum(["panel", "agent", "manager"]);
export type HrAbsenceVia = z.infer<typeof HrAbsenceVia>;

/** Calendar days from 1970-01-01 (Hinnant's days-from-civil; integer math, no `Date`). */
function dayNumber(date: string): number {
  assertIsoDate(date);
  let y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  if (m <= 2) y -= 1;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** Calendar days from `from` to `to`, both included (0 or less when `to` precedes `from`). */
export function spanDays(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from) + 1;
}

const ABSENCE_RANGE_RULES = (
  value: { from: string; to: string; halfStart: boolean; halfEnd: boolean },
  ctx: z.RefinementCtx,
) => {
  if (value.to < value.from) {
    ctx.addIssue({ code: "custom", message: "to must not precede from", path: ["to"] });
    return;
  }
  if (spanDays(value.from, value.to) > HR_ABSENCE_MAX_SPAN_DAYS) {
    ctx.addIssue({ code: "custom", message: "an absence covers at most 366 days", path: ["to"] });
  }
  if (value.from === value.to && value.halfStart && value.halfEnd) {
    ctx.addIssue({ code: "custom", message: "a single day is either whole or one half", path: ["halfEnd"] });
  }
};

/** `POST /hr/absences` (and the agent's `absence.request`): `personId` omitted = the caller's own. */
export const HrAbsenceCreate = z
  .strictObject({
    personId: Id.optional(),
    typeKey: HrAbsenceTypeKey,
    from: IsoDate,
    to: IsoDate,
    halfStart: z.boolean().default(false),
    halfEnd: z.boolean().default(false),
    note: Text(300).default(""),
  })
  .superRefine(ABSENCE_RANGE_RULES);
export type HrAbsenceCreate = z.infer<typeof HrAbsenceCreate>;

/** One absence row (content frozen; PD-11 moves only the status and the decision). */
export const HrAbsence = z.strictObject({
  id: Id,
  personId: Id,
  typeKey: HrAbsenceTypeKey,
  from: IsoDate,
  to: IsoDate,
  halfStart: z.boolean(),
  halfEnd: z.boolean(),
  note: Text(300),
  status: HrAbsenceStatus,
  via: HrAbsenceVia,
  tainted: z.boolean(),
  requestedBy: z.strictObject({ userId: Id.nullable(), agentId: Id.nullable(), label: Name(120) }),
  decidedBy: z.strictObject({ userId: Id, label: Name(120) }).nullable(),
  decidedAt: IsoDateTime.nullable(),
  workingHalves: RequestHalves,
  approvalId: Id.nullable(),
  createdAt: IsoDateTime,
});
export type HrAbsence = z.infer<typeof HrAbsence>;

// ── Balances (D-29, PD-14) ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * A type's balance for one balance year, in half days. `set: false` (D-41) carries the real approved and requested
 * counts and null wherever a number would have to be invented; the caller shows "Not set".
 */
export const HrBalance = z.discriminatedUnion("set", [
  z.strictObject({
    typeKey: HrAbsenceTypeKey,
    year: Year,
    set: z.literal(true),
    entitlementHalves: AllowanceHalves,
    carryHalves: AllowanceHalves,
    approvedHalves: BalanceHalves,
    requestedHalves: BalanceHalves,
    remainingHalves: BalanceHalves,
    afterRequestedHalves: BalanceHalves,
  }),
  z.strictObject({
    typeKey: HrAbsenceTypeKey,
    year: Year,
    set: z.literal(false),
    entitlementHalves: z.null(),
    carryHalves: z.null(),
    approvedHalves: BalanceHalves,
    requestedHalves: BalanceHalves,
    remainingHalves: z.null(),
    afterRequestedHalves: z.null(),
  }),
]);
export type HrBalance = z.infer<typeof HrBalance>;

/** An own absence a request would overlap (PD-11 refuses it with 409 `absence_overlap`). */
export const HrAbsenceOverlap = z.strictObject({
  absenceId: Id,
  typeKey: HrAbsenceTypeKey,
  from: IsoDate,
  to: IsoDate,
  status: HrAbsenceStatus,
});
export type HrAbsenceOverlap = z.infer<typeof HrAbsenceOverlap>;

/** `POST /hr/absences/preview`: the request's working halves and the balance before → after (null when untracked). */
export const HrAbsencePreview = z.strictObject({
  workingHalves: RequestHalves,
  balance: HrBalance.nullable(),
  after: HrBalance.nullable(),
  overlaps: z.array(HrAbsenceOverlap).max(10),
});
export type HrAbsencePreview = z.infer<typeof HrAbsencePreview>;

// ── Views (D-33) ───────────────────────────────────────────────────────────────────────────────────────────────────

/** `GET /hr/absences/mine?year`: the caller's types, balances (server-computed) and absences of a balance year. */
export const HrMyAbsences = z.strictObject({
  year: Year,
  types: z.array(HrAbsenceType).max(50),
  balances: z.array(HrBalance).max(12),
  absences: z.array(HrAbsence).max(100),
});
export type HrMyAbsences = z.infer<typeof HrMyAbsences>;

/** A teammate away on some of the same days (managers only, PD-27). */
export const HrAbsenceTeamOverlap = z.strictObject({
  personId: Id,
  displayName: Name(120),
  from: IsoDate,
  to: IsoDate,
  status: HrAbsenceStatus,
});
export type HrAbsenceTeamOverlap = z.infer<typeof HrAbsenceTeamOverlap>;

/** `GET /hr/absences`: a request with whose it is, the balance it would leave and who else is away then. */
export const HrAbsenceListItem = HrAbsence.extend({
  displayName: Name(120),
  balanceAfter: HrBalance.nullable(),
  teamOverlap: z.array(HrAbsenceTeamOverlap).max(10),
});
export type HrAbsenceListItem = z.infer<typeof HrAbsenceListItem>;

/** One absence on the team calendar (the range as stored; the view clips it to the month). */
export const HrAbsenceCalendarEntry = z.strictObject({
  absenceId: Id,
  typeKey: HrAbsenceTypeKey,
  from: IsoDate,
  to: IsoDate,
  halfStart: z.boolean(),
  halfEnd: z.boolean(),
  status: HrAbsenceStatus,
});
export type HrAbsenceCalendarEntry = z.infer<typeof HrAbsenceCalendarEntry>;

/** `GET /hr/absences/calendar?month&groupId`: people × absences of a month, with each person's calendar holidays. */
export const HrAbsenceCalendar = z.strictObject({
  month: Period,
  days: z.array(IsoDate).min(28).max(31),
  people: z
    .array(
      z.strictObject({
        personId: Id,
        displayName: Name(120),
        calendarId: Id.nullable(),
        entries: z.array(HrAbsenceCalendarEntry).max(31),
      }),
    )
    .max(500),
  holidays: z.array(z.strictObject({ calendarId: Id, date: IsoDate, name: Name(80) })).max(200),
});
export type HrAbsenceCalendar = z.infer<typeof HrAbsenceCalendar>;

// ── Requests (07.20-09) ────────────────────────────────────────────────────────────────────────────────────────────

/** `GET /hr/absences/mine?year`: a balance year (default: the current one). */
export const HrMyAbsencesQuery = z.strictObject({
  year: z.coerce.number().int().min(1970).max(9998).optional(),
});
export type HrMyAbsencesQuery = z.infer<typeof HrMyAbsencesQuery>;

/** `GET /hr/absences` (managers): requests by status, person and the days they touch. */
export const HrAbsenceListQuery = z.strictObject({
  status: HrAbsenceStatus.optional(),
  personId: Id.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type HrAbsenceListQuery = z.infer<typeof HrAbsenceListQuery>;

/** The most rows `GET /hr/absences` answers. */
export const HR_ABSENCE_LIST_MAX = 200;
export const HrAbsenceList = z.array(HrAbsenceListItem).max(HR_ABSENCE_LIST_MAX);
export type HrAbsenceList = z.infer<typeof HrAbsenceList>;

/** `GET /hr/absences/calendar?month&groupId` (managers). */
export const HrAbsenceCalendarQuery = z.strictObject({ month: Period, groupId: Id.optional() });
export type HrAbsenceCalendarQuery = z.infer<typeof HrAbsenceCalendarQuery>;

/** `PATCH /hr/absence-types/:key`. */
export const HrAbsenceTypeParams = z.strictObject({ key: HrAbsenceTypeKey });
export type HrAbsenceTypeParams = z.infer<typeof HrAbsenceTypeParams>;

export const HrAbsenceTypeList = z.array(HrAbsenceType).max(50);
export const HrAbsencePolicyList = z.array(HrAbsencePolicy).max(1000);

// ── Pure functions ─────────────────────────────────────────────────────────────────────────────────────────────────

type ScheduleLike = { readonly workDays: readonly number[] };

/** A range of days to count: the person's schedule and their calendar's holidays (PD-15, PD-16, PD-17). */
export interface HrAbsenceRange {
  from: string;
  to: string;
  halfStart: boolean;
  halfEnd: boolean;
  schedule: ScheduleLike;
  holidays: ReadonlySet<string>;
}

/**
 * PD-15: the working days an absence covers, in order, with the halves taken on each (1 or 2). Working days are the
 * schedule's weekdays minus the calendar's holidays; a half flag removes one half on its boundary day when that day is
 * a working day (on a single day either flag makes it a half day). Throws `RangeError` for a backwards range or one
 * longer than 366 days, so the count is always bounded.
 */
export function absenceWorkingDays(range: HrAbsenceRange): { date: string; halves: 1 | 2 }[] {
  const span = spanDays(range.from, range.to);
  if (span < 1) throw new RangeError("invalid_range");
  if (span > HR_ABSENCE_MAX_SPAN_DAYS) throw new RangeError("range_too_long");
  const out: { date: string; halves: 1 | 2 }[] = [];
  let date = range.from;
  for (let i = 0; i < span; i += 1) {
    if (range.schedule.workDays.includes(isoWeekday(date)) && !range.holidays.has(date)) {
      const half = (range.halfStart && date === range.from) || (range.halfEnd && date === range.to);
      out.push({ date, halves: half ? 1 : 2 });
    }
    date = addDays(date, 1);
  }
  return out;
}

/** PD-15: the half days an absence takes (the sum of `absenceWorkingDays`). */
export function absenceUnits(range: HrAbsenceRange): number {
  return absenceWorkingDays(range).reduce((sum, day) => sum + day.halves, 0);
}

/** The policy fields a balance needs. */
export interface HrBalancePolicy {
  daysPerYearHalves: number | null;
  accrual: HrAbsenceAccrual;
  carryOverCapHalves: number | null;
  yearStartMonth: number;
}

/** Employment dates of the person (null = open). */
export interface HrEmployment {
  startDate: string | null;
  endDate: string | null;
}

function assertYearStartMonth(month: number): void {
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new RangeError("invalid_year_start_month");
}

/** PD-14: the balance year a date falls in, labelled by the calendar year it starts in (`yearStartMonth` 1-12). */
export function balanceYearOf(date: string, yearStartMonth: number): number {
  assertIsoDate(date);
  assertYearStartMonth(yearStartMonth);
  const year = Number(date.slice(0, 4));
  return Number(date.slice(5, 7)) >= yearStartMonth ? year : year - 1;
}

/** PD-14: first and last day of balance year `year` (12 months from the 1st of `yearStartMonth`). */
export function balanceYearBounds(year: number, yearStartMonth: number): { first: string; last: string } {
  assertYearStartMonth(yearStartMonth);
  if (!Number.isInteger(year) || year < 0 || year > 9998) throw new RangeError("invalid_year");
  const first = `${year.toString().padStart(4, "0")}-${yearStartMonth.toString().padStart(2, "0")}-01`;
  return { first, last: addDays(addMonthsClamped(first, 12), -1) };
}

/** Whether the person is employed on at least half of the days of `[first, last]`. */
function employedHalfOf(first: string, last: string, employment: HrEmployment): boolean {
  const from = employment.startDate !== null && employment.startDate > first ? employment.startDate : first;
  const to = employment.endDate !== null && employment.endDate < last ? employment.endDate : last;
  if (to < from) return false;
  return 2 * spanDays(from, to) >= spanDays(first, last);
}

/**
 * PD-14: the entitlement of balance year `year` as of `asOf`, in half days. `upfront` grants the year at once;
 * `monthly` grants floor(allowance × completed months / 12), a month completing on its last day. Joiners and leavers
 * are prorated by months employed in the year: a month counts when the person is employed on at least half of its
 * days. Always floored to whole halves, so it never exceeds the allowance.
 */
export function entitlementHalves(input: {
  daysPerYearHalves: number;
  accrual: HrAbsenceAccrual;
  yearStartMonth: number;
  year: number;
  asOf: string;
  employment: HrEmployment;
}): number {
  assertIsoDate(input.asOf);
  const { first } = balanceYearBounds(input.year, input.yearStartMonth);
  let months = 0;
  for (let i = 0; i < 12; i += 1) {
    const monthFirst = addMonthsClamped(first, i);
    const monthLast = addDays(addMonthsClamped(first, i + 1), -1);
    if (input.accrual === "monthly" && monthLast > input.asOf) break;
    if (employedHalfOf(monthFirst, monthLast, input.employment)) months += 1;
  }
  return Math.floor((input.daysPerYearHalves * months) / 12);
}

/**
 * D-29, PD-14: a type's balance in balance year `year` as of `asOf`. Remaining = entitlement + carry − approved; after
 * requests = remaining − requested. Carry into the year = min(cap, max(0, entitlement(year − 1) − approved(year − 1))),
 * one level only. An unset allowance gives `set: false` with no invented number.
 */
export function absenceBalance(input: {
  typeKey: string;
  year: number;
  asOf: string;
  policy: HrBalancePolicy;
  employment: HrEmployment;
  approvedHalves: number;
  requestedHalves: number;
  previousApprovedHalves: number;
}): HrBalance {
  const { typeKey, year, policy, approvedHalves, requestedHalves } = input;
  if (policy.daysPerYearHalves === null) {
    return {
      typeKey,
      year,
      set: false,
      entitlementHalves: null,
      carryHalves: null,
      approvedHalves,
      requestedHalves,
      remainingHalves: null,
      afterRequestedHalves: null,
    };
  }
  const common = {
    daysPerYearHalves: policy.daysPerYearHalves,
    accrual: policy.accrual,
    yearStartMonth: policy.yearStartMonth,
    employment: input.employment,
  };
  const entitlement = entitlementHalves({ ...common, year, asOf: input.asOf });
  // The previous year is over: its whole (prorated) entitlement, never its own carry (one level).
  const previousEnd = balanceYearBounds(year - 1, policy.yearStartMonth).last;
  const previous = entitlementHalves({ ...common, year: year - 1, asOf: previousEnd });
  const unused = Math.max(0, previous - input.previousApprovedHalves);
  const carry = policy.carryOverCapHalves === null ? unused : Math.min(policy.carryOverCapHalves, unused);
  const remaining = entitlement + carry - approvedHalves;
  return {
    typeKey,
    year,
    set: true,
    entitlementHalves: entitlement,
    carryHalves: carry,
    approvedHalves,
    requestedHalves,
    remainingHalves: remaining,
    afterRequestedHalves: remaining - requestedHalves,
  };
}

/** Half days in words: `"3.5 days"`, `"1 day"`, `"half a day"`, `"0 days"`. */
export function formatHalves(halves: number): string {
  if (halves === 1) return "half a day";
  if (Math.abs(halves) === 2) return `${halves / 2} day`;
  return `${halves / 2} days`;
}

/** A reviewed change to the organization fallback only. Group policies stay intact. */
export const VacationAllowanceChange = z.strictObject({
  expected: HrAbsencePolicy.nullable(),
  daysPerYearHalves: AllowanceHalves.min(1),
});
export type VacationAllowanceChange = z.infer<typeof VacationAllowanceChange>;
