import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { assertIsoDate } from "./dates";
import { IsoDate } from "./schemas";

/**
 * Phase 07.20 (D-30, PD-17, ADR-0055): holiday calendars. Holidays are entered by hand or pasted; nothing is fetched
 * from any outside source. A person's calendar is their first group's (by id) with one, else the organization's
 * default, else none; holidays are soft-removed, never deleted. The paste parser is pure and bounded (≤ 100 non-blank
 * lines, ≤ 10000 characters) and reports each refused line by its number.
 */

const Name = (max: number) => z.string().trim().min(1).max(max);

/** The most non-blank lines one paste may hold. */
export const HR_HOLIDAY_PASTE_MAX_LINES = 100;
/** The longest paste, in characters. */
export const HR_HOLIDAY_PASTE_MAX_CHARS = 10_000;
/** The name a pasted line without one gets. */
export const HR_HOLIDAY_DEFAULT_NAME = "Holiday";

const HolidayName = Name(80);

export const HrCalendar = z.strictObject({
  id: Id,
  name: Name(80),
  archivedAt: IsoDateTime.nullable(),
  holidayCount: z.number().int().min(0).max(100_000),
});
export type HrCalendar = z.infer<typeof HrCalendar>;

/** `POST /hr/calendars`. */
export const HrCalendarCreate = z.strictObject({ name: Name(80) });
export type HrCalendarCreate = z.infer<typeof HrCalendarCreate>;

/** `PATCH /hr/calendars/:id`. */
export const HrCalendarPatch = z
  .strictObject({ name: Name(80).optional(), archived: z.boolean().optional() })
  .refine((value) => Object.keys(value).length > 0, { message: "change at least one field" });
export type HrCalendarPatch = z.infer<typeof HrCalendarPatch>;

export const HrHoliday = z.strictObject({ id: Id, calendarId: Id, date: IsoDate, name: HolidayName });
export type HrHoliday = z.infer<typeof HrHoliday>;

/** `POST /hr/calendars/:id/holidays`. */
export const HrHolidayCreate = z.strictObject({ date: IsoDate, name: HolidayName });
export type HrHolidayCreate = z.infer<typeof HrHolidayCreate>;

/** `POST /hr/calendars/:id/holidays/paste`: one holiday per line, `YYYY-MM-DD` or `DD/MM/YYYY`, then the name. */
export const HrHolidayPaste = z.strictObject({
  text: z.string().trim().min(1).max(HR_HOLIDAY_PASTE_MAX_CHARS),
});
export type HrHolidayPaste = z.infer<typeof HrHolidayPaste>;

/** Why a pasted line was refused: a bad date, a date already on an earlier line, or a paste over the limits. */
export const HrHolidayPasteErrorReason = z.enum(["date", "duplicate", "too_many", "too_long"]);
export type HrHolidayPasteErrorReason = z.infer<typeof HrHolidayPasteErrorReason>;

export const HrHolidayPasteError = z.strictObject({
  line: z.number().int().min(1).max(100_000),
  reason: HrHolidayPasteErrorReason,
});
export type HrHolidayPasteError = z.infer<typeof HrHolidayPasteError>;

/** The paste's outcome: holidays added, dates already on the calendar skipped, and the refused lines. */
export const HrHolidayPasteResult = z.strictObject({
  added: z.number().int().min(0).max(HR_HOLIDAY_PASTE_MAX_LINES),
  skipped: z.number().int().min(0).max(HR_HOLIDAY_PASTE_MAX_LINES),
  errors: z.array(HrHolidayPasteError).max(HR_HOLIDAY_PASTE_MAX_LINES),
});
export type HrHolidayPasteResult = z.infer<typeof HrHolidayPasteResult>;

/** `GET /hr/calendars` (07.20-09). */
export const HrCalendarList = z.array(HrCalendar).max(200);
export type HrCalendarList = z.infer<typeof HrCalendarList>;

/** `GET /hr/calendars/:id/holidays`: the live holidays, by date. */
export const HrHolidayList = z.array(HrHoliday).max(2000);
export type HrHolidayList = z.infer<typeof HrHolidayList>;

/** `DELETE /hr/calendars/:id/holidays/:holidayId`. */
export const HrHolidayParams = z.strictObject({ id: Id, holidayId: Id });
export type HrHolidayParams = z.infer<typeof HrHolidayParams>;

const LINE_RE = /^([^\s;,]+)[\s;,]*(.*)$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const DMY_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/** A pasted date token as `YYYY-MM-DD`, or null when it is not a real date in either accepted form. */
function pastedDate(token: string): string | null {
  let date: string | null = null;
  if (ISO_RE.test(token)) date = token;
  const dmy = DMY_RE.exec(token);
  if (dmy) date = `${dmy[3]}-${(dmy[2] ?? "").padStart(2, "0")}-${(dmy[1] ?? "").padStart(2, "0")}`;
  if (date === null) return null;
  try {
    assertIsoDate(date);
    return date;
  } catch {
    return null;
  }
}

/**
 * D-30: parse a pasted list of holidays. Blank lines are skipped; each other line is a date (`YYYY-MM-DD` or
 * `DD/MM/YYYY`), a separator (spaces, tabs, `;` or `,`) and a name (trimmed to 80, `"Holiday"` when missing). A bad
 * date or a date already on an earlier line is an error naming that line (1-based, blank lines counted). Over 100
 * non-blank lines or 10000 characters, nothing is taken and one error names the limit.
 */
export function parseHolidayPaste(text: string): {
  holidays: { date: string; name: string }[];
  errors: HrHolidayPasteError[];
} {
  if (text.length > HR_HOLIDAY_PASTE_MAX_CHARS)
    return { holidays: [], errors: [{ line: 1, reason: "too_long" }] };
  const lines = text.split(/\r?\n/);
  let nonBlank = 0;
  for (const [index, raw] of lines.entries()) {
    if (raw.trim() === "") continue;
    nonBlank += 1;
    if (nonBlank > HR_HOLIDAY_PASTE_MAX_LINES) {
      return { holidays: [], errors: [{ line: index + 1, reason: "too_many" }] };
    }
  }
  const holidays: { date: string; name: string }[] = [];
  const errors: HrHolidayPasteError[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const line = index + 1;
    const match = LINE_RE.exec(trimmed);
    const date = match ? pastedDate(match[1] ?? "") : null;
    if (date === null) {
      errors.push({ line, reason: "date" });
      continue;
    }
    if (seen.has(date)) {
      errors.push({ line, reason: "duplicate" });
      continue;
    }
    seen.add(date);
    const name = (match?.[2] ?? "").trim().slice(0, 80).trim();
    holidays.push({ date, name: name === "" ? HR_HOLIDAY_DEFAULT_NAME : name });
  }
  return { holidays, errors };
}
