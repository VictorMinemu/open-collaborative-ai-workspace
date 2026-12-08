import { z } from "zod";
import { Id } from "../common";
import { canonicalJson } from "../tool-approvals";
import { assertIsoDate, periodBounds, periodOf } from "./dates";
import { AmountMinor, addToTotals, HR_CURRENCIES, HrCurrency, parseAmountMinor, Totals } from "./money";
import { HrPersonStatus, HrTermsBasis, IsoDate, Period } from "./schemas";

/**
 * Phase 07.21 (D-05, D-25, PD-12, ADR-0056): the Excel history import's pure core. A parsed workbook (strings only, from
 * the API's bounded reader), a mapping chosen by a manager, explicit name resolutions and a snapshot of what exists
 * become ONE dry-run preview. The import is computed here, by deterministic code, never by the model or the browser.
 * Column names are the manager's choice (header text), never ours: no column, sheet or concept name is written in code.
 * Nothing is guessed: whatever the mapping or the resolutions do not decide is a row error or an unresolved name.
 */

// ── Limits ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const HR_IMPORT_LIMITS = Object.freeze({
  /** The uploaded file (a fixed constant, independent of the attachment limit). */
  maxBytes: 5 * 1024 * 1024,
  sheets: 10,
  rowsPerSheet: 5000,
  columns: 50,
  cellChars: 500,
  cells: 100_000,
  /** Distinct concept values (and concept map entries). */
  concepts: 30,
  /** Distinct person names. */
  people: 500,
  /** Distinct periods. */
  periods: 120,
  /** The stored preview (the API enforces it on the canonical form). */
  previewBytes: 1024 * 1024,
  /** Errors kept in a preview (`counts.errors` is the true number). */
  errors: 200,
  /** Candidates listed per unresolved name. */
  candidates: 5,
  /** One amount, in minor units: keeps every per-period sum far inside the safe range. */
  amountMaxMinor: 1_000_000_000_000,
  breakdownChars: 120,
  explanationChars: 2000,
} as const);

// ── Shapes ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const Cell = z.string().max(HR_IMPORT_LIMITS.cellChars);
const CellRow = z.array(Cell).max(HR_IMPORT_LIMITS.columns);
/** A header text or sheet name as the manager picked it (matched exactly after trim). */
const HeaderText = z.string().trim().min(1).max(HR_IMPORT_LIMITS.cellChars);
/** A concept value or a normalised name used as a record key: non-empty, no surrounding spaces. */
const KeyText = z
  .string()
  .min(1)
  .max(HR_IMPORT_LIMITS.cellChars)
  .refine((k) => k === k.trim(), { message: "must not start or end with spaces" });

/** One sheet as the reader returns it: every cell a string (dates `YYYY-MM-DD`, numbers in shortest decimal form). */
export const HrImportSheet = z.strictObject({
  name: z.string().max(HR_IMPORT_LIMITS.cellChars),
  headers: CellRow,
  rows: z.array(CellRow).max(HR_IMPORT_LIMITS.rowsPerSheet),
});
export type HrImportSheet = z.infer<typeof HrImportSheet>;

/** The parser's output; held in memory for one request, never stored. */
export const HrImportWorkbook = z
  .strictObject({ sheets: z.array(HrImportSheet).max(HR_IMPORT_LIMITS.sheets) })
  .refine(
    (wb) =>
      wb.sheets.reduce((n, s) => n + s.headers.length + s.rows.reduce((m, r) => m + r.length, 0), 0) <=
      HR_IMPORT_LIMITS.cells,
    { message: "too many cells" },
  );
export type HrImportWorkbook = z.infer<typeof HrImportWorkbook>;

/** What the mapping step shows of a sheet: its headers and at most five rows. */
export const HrImportSheetSummary = z.strictObject({
  name: z.string().max(HR_IMPORT_LIMITS.cellChars),
  headers: CellRow,
  sample: z.array(CellRow).max(5),
  rowCount: z.number().int().min(0).max(HR_IMPORT_LIMITS.rowsPerSheet),
});
export type HrImportSheetSummary = z.infer<typeof HrImportSheetSummary>;

/** D-42: an attachment in the manager's DM with the HR agent, or a direct upload held in memory only. */
export const HrImportSource = z.enum(["attachment", "direct"]);
export type HrImportSource = z.infer<typeof HrImportSource>;

export const HrImportParsed = z.strictObject({
  importId: Id,
  source: HrImportSource,
  sheets: z.array(HrImportSheetSummary).max(HR_IMPORT_LIMITS.sheets),
  suggestedTemplateId: Id.nullable(),
});
export type HrImportParsed = z.infer<typeof HrImportParsed>;

/** What a concept value becomes: a ledger line kind, or `skip` (no line). */
export const HrImportConceptKind = z.enum(["base", "bonus", "deduction", "adjustment", "invoice", "skip"]);
export type HrImportConceptKind = z.infer<typeof HrImportConceptKind>;

/** The ledger kinds an imported line can have. */
export const HrImportLineKind = z.enum(["base", "bonus", "deduction", "adjustment", "invoice"]);
export type HrImportLineKind = z.infer<typeof HrImportLineKind>;

/** A column (by header text) or one fixed value for every row. */
function columnOrFixed<T extends z.ZodType>(fixed: T) {
  return z.union([z.strictObject({ column: HeaderText }), z.strictObject({ fixed })]);
}

/** The people sheet (one row per person). Fixed groups and routes are stable ids; column cells are names. */
export const HrImportPeopleMapping = z.strictObject({
  sheet: HeaderText,
  name: HeaderText,
  startDate: HeaderText.optional(),
  endDate: HeaderText.optional(),
  group: columnOrFixed(Id).optional(),
  route: columnOrFixed(Id).optional(),
  basis: columnOrFixed(HrTermsBasis).optional(),
  amount: HeaderText.optional(),
  currency: HeaderText.optional(),
});
export type HrImportPeopleMapping = z.infer<typeof HrImportPeopleMapping>;

/** The monthly sheet (one row per person × month × concept). */
export const HrImportMonthlyMapping = z.strictObject({
  sheet: HeaderText,
  person: HeaderText,
  period: HeaderText,
  concept: HeaderText,
  amount: HeaderText,
  currency: HeaderText.optional(),
});
export type HrImportMonthlyMapping = z.infer<typeof HrImportMonthlyMapping>;

export const HrImportConcepts = z
  .record(KeyText, HrImportConceptKind)
  .refine((c) => Object.keys(c).length <= HR_IMPORT_LIMITS.concepts, {
    message: `at most ${HR_IMPORT_LIMITS.concepts} concepts`,
  });
export type HrImportConcepts = z.infer<typeof HrImportConcepts>;

/**
 * How a manager reads the workbook. `decimalSeparator` applies to every amount cell; the other separator is accepted
 * only as a thousands separator grouping digits by three. A numeric cell arrives in shortest decimal form with `.`.
 */
export const HrImportMapping = z
  .strictObject({
    people: HrImportPeopleMapping.nullable(),
    monthly: HrImportMonthlyMapping.nullable(),
    concepts: HrImportConcepts,
    decimalSeparator: z.enum([".", ","]),
    defaultCurrency: HrCurrency.optional(),
  })
  .refine((m) => m.people !== null || m.monthly !== null, {
    message: "map the people sheet, the monthly sheet or both",
  });
export type HrImportMapping = z.infer<typeof HrImportMapping>;

/** One explicit decision per normalised name (`importNameKey`): create a person, or this existing person. */
export const HrImportResolution = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create") }),
  z.strictObject({ action: z.literal("existing"), personId: Id }),
]);
export type HrImportResolution = z.infer<typeof HrImportResolution>;

export const HrImportResolutions = z
  .record(KeyText, HrImportResolution)
  .refine((r) => Object.keys(r).length <= HR_IMPORT_LIMITS.people, {
    message: `at most ${HR_IMPORT_LIMITS.people} names`,
  });
export type HrImportResolutions = z.infer<typeof HrImportResolutions>;

/** A saved mapping per organization. */
export const HrImportTemplate = z.strictObject({
  id: Id,
  name: z.string().trim().min(1).max(60),
  mapping: HrImportMapping,
});
export type HrImportTemplate = z.infer<typeof HrImportTemplate>;

export const HrImportTemplateCreate = HrImportTemplate.omit({ id: true });
export type HrImportTemplateCreate = z.infer<typeof HrImportTemplateCreate>;

/** Why a row (or the whole import) is refused. Codes only: never a cell's text. */
export const HrImportErrorCode = z.enum([
  "sheet_missing",
  "sheet_ambiguous",
  "column_missing",
  "column_ambiguous",
  "group_unknown",
  "route_unknown",
  "too_many_rows",
  "too_many_columns",
  "too_many_people",
  "too_many_periods",
  "too_many_concepts",
  "cell_invalid",
  "name_missing",
  "name_invalid",
  "person_duplicate",
  "person_unknown",
  "start_missing",
  "date_missing",
  "date_invalid",
  "dates_out_of_order",
  "period_missing",
  "period_invalid",
  "concept_missing",
  "concept_unmapped",
  "amount_missing",
  "amount_invalid",
  "amount_precision",
  "amount_too_large",
  "amount_unexpected",
  "currency_missing",
  "currency_invalid",
  "basis_invalid",
  "preview_failed",
]);
export type HrImportErrorCode = z.infer<typeof HrImportErrorCode>;

/** `sheet` is the sheet's position (1-based), `row` its spreadsheet row number (the header is row 1). */
export const HrImportError = z.strictObject({
  sheet: z.number().int().min(1).max(HR_IMPORT_LIMITS.sheets).nullable(),
  row: z
    .number()
    .int()
    .min(2)
    .max(HR_IMPORT_LIMITS.rowsPerSheet + 1)
    .nullable(),
  code: HrImportErrorCode,
});
export type HrImportError = z.infer<typeof HrImportError>;

export const HrImportSkipReason = z.enum(["period_not_past", "period_exists"]);
export type HrImportSkipReason = z.infer<typeof HrImportSkipReason>;

const PersonKey = KeyText;
const DisplayName = z.string().trim().min(1).max(120);

export const HrImportPersonCreate = z.strictObject({
  key: PersonKey,
  displayName: DisplayName,
  /** `left` when a mapped end date is before the current period; imported people are never invited (D-06). */
  status: z.enum(["active", "left"]),
  startDate: IsoDate.nullable(),
  endDate: IsoDate.nullable(),
  groupIds: z.array(Id).max(20),
});
export type HrImportPersonCreate = z.infer<typeof HrImportPersonCreate>;

export const HrImportPersonMatch = z.strictObject({ key: PersonKey, displayName: DisplayName, personId: Id });
export type HrImportPersonMatch = z.infer<typeof HrImportPersonMatch>;

export const HrImportCandidate = z.strictObject({
  personId: Id,
  displayName: z.string().max(120),
  status: HrPersonStatus,
  startDate: IsoDate.nullable(),
});
export type HrImportCandidate = z.infer<typeof HrImportCandidate>;

/** A name waiting for the manager's choice; `suggestion` is a hint only (never applied by itself). */
export const HrImportUnresolved = z.strictObject({
  key: PersonKey,
  displayName: DisplayName,
  candidates: z.array(HrImportCandidate).max(HR_IMPORT_LIMITS.candidates),
  suggestion: Id.nullable(),
});
export type HrImportUnresolved = z.infer<typeof HrImportUnresolved>;

export const HrImportTermsRow = z.strictObject({
  personKey: PersonKey,
  effectiveFrom: IsoDate,
  basis: HrTermsBasis,
  /** Null for the invoice basis. */
  amountMinor: AmountMinor.nullable(),
  currency: HrCurrency,
  routeId: Id.nullable(),
});
export type HrImportTermsRow = z.infer<typeof HrImportTermsRow>;

export const HrImportLine = z.strictObject({
  personKey: PersonKey,
  kind: HrImportLineKind,
  concept: KeyText,
  /** Signed as it affects pay: deductions are negative. */
  amountMinor: AmountMinor,
  currency: HrCurrency,
  breakdown: z.string().max(HR_IMPORT_LIMITS.breakdownChars),
});
export type HrImportLine = z.infer<typeof HrImportLine>;

export const HrImportPeriod = z.strictObject({
  period: Period,
  status: z.enum(["import", "skipped"]),
  reason: HrImportSkipReason.optional(),
  lines: z.array(HrImportLine).max(HR_IMPORT_LIMITS.rowsPerSheet),
  totals: Totals,
});
export type HrImportPeriod = z.infer<typeof HrImportPeriod>;

export const HrImportConceptSummary = z.strictObject({
  value: KeyText,
  kind: HrImportConceptKind.nullable(),
  rows: z.number().int().min(0),
});
export type HrImportConceptSummary = z.infer<typeof HrImportConceptSummary>;

const Count = z.number().int().min(0);

export const HrImportCounts = z.strictObject({
  create: Count,
  matched: Count,
  unresolved: Count,
  terms: Count,
  periods: Count,
  lines: Count,
  skippedPeriods: Count,
  errors: Count,
});
export type HrImportCounts = z.infer<typeof HrImportCounts>;

/** The dry run: exactly what Confirm would write, plus what it would not and why. */
export const HrImportPreview = z.strictObject({
  people: z.strictObject({
    create: z.array(HrImportPersonCreate).max(HR_IMPORT_LIMITS.people),
    matched: z.array(HrImportPersonMatch).max(HR_IMPORT_LIMITS.people),
    unresolved: z.array(HrImportUnresolved).max(HR_IMPORT_LIMITS.people),
  }),
  terms: z.array(HrImportTermsRow).max(HR_IMPORT_LIMITS.people),
  periods: z.array(HrImportPeriod).max(HR_IMPORT_LIMITS.periods),
  concepts: z.array(HrImportConceptSummary).max(HR_IMPORT_LIMITS.concepts),
  errors: z.array(HrImportError).max(HR_IMPORT_LIMITS.errors),
  counts: HrImportCounts,
});
export type HrImportPreview = z.infer<typeof HrImportPreview>;

// ── Routes (07.21-14) ──────────────────────────────────────────────────────────────────────────────────────────────

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * A workbook sent in the request body (D-42: the direct path when the manager's DM with the HR agent is refused), held
 * in memory for that request only. The string may be a little longer than `maxBytes` encodes, so a file just over the
 * limit answers `too_large` (413) after decoding instead of a shape error.
 */
export const HR_IMPORT_BASE64_MAX = Math.ceil((HR_IMPORT_LIMITS.maxBytes + 1024) / 3) * 4;
export const HrImportFileBase64 = z
  .string()
  .min(4)
  .max(HR_IMPORT_BASE64_MAX)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/, { message: "must be base64" })
  .refine((s) => s.length % 4 === 0, { message: "must be base64" });

/** `POST /hr/imports`: the caller's own ready upload (in their DM with the HR agent). */
export const HrImportCreate = z.strictObject({ attachmentId: Id });
export type HrImportCreate = z.infer<typeof HrImportCreate>;

/** `POST /hr/imports/direct`: the file itself, never stored. */
export const HrImportDirectCreate = z.strictObject({ fileBase64: HrImportFileBase64 });
export type HrImportDirectCreate = z.infer<typeof HrImportDirectCreate>;

/** `POST /hr/imports/:id/preview`: a direct import sends its file again (refused unless its sha256 is the same). */
export const HrImportPreviewRequest = z.strictObject({
  mapping: HrImportMapping,
  resolutions: HrImportResolutions,
  fileBase64: HrImportFileBase64.optional(),
});
export type HrImportPreviewRequest = z.infer<typeof HrImportPreviewRequest>;

/** The preview, the hash Confirm must send back, and the words the HR agent posts (`importExplanation`). */
export const HrImportPreviewResult = z.strictObject({
  importId: Id,
  preview: HrImportPreview,
  previewHash: Sha256Hex,
  explanation: z.string().max(HR_IMPORT_LIMITS.explanationChars),
});
export type HrImportPreviewResult = z.infer<typeof HrImportPreviewResult>;

/** `POST /hr/imports/:id/apply`: Confirm, bound to the preview the manager saw. */
export const HrImportApplyRequest = z.strictObject({ previewHash: Sha256Hex });
export type HrImportApplyRequest = z.infer<typeof HrImportApplyRequest>;

/** What Confirm wrote: people created, past months and their lines. */
export const HrImportApplied = z.strictObject({
  importId: Id,
  people: Count,
  periods: Count,
  lines: Count,
});
export type HrImportApplied = z.infer<typeof HrImportApplied>;

export const HrImportDiscarded = z.strictObject({ importId: Id, status: z.literal("discarded") });
export type HrImportDiscarded = z.infer<typeof HrImportDiscarded>;

// ── Normalizers (never throw) ──────────────────────────────────────────────────────────────────────────────────────

export type HrImportResult<T> = { ok: true; value: T } | { ok: false; code: HrImportErrorCode };

/** The key a name is resolved by: Unicode NFC, trimmed, inner spaces collapsed, lowercase. */
export function importNameKey(name: string): string {
  return cleanText(name).toLowerCase();
}

function cleanText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

const DIGITS_RE = /^\d+$/;
/** The integer part with the other separator grouping digits by three (`1,234,567` / `1.234.567`). */
const GROUPED_RE = { ",": /^\d{1,3}(?:,\d{3})+$/, ".": /^\d{1,3}(?:\.\d{3})+$/ } as const;

/**
 * An amount cell in minor units of `currency`, read exactly through `parseAmountMinor` (07.21 D-25, research Pitfall
 * 10): `decimalSeparator` is the manager's choice; the other separator is dropped only when it groups the integer
 * digits by three; trailing zeros after the currency's decimals are exact and dropped; any other extra decimal is
 * `amount_precision` (never rounded); exponents, signs other than a leading `-`, and anything else are
 * `amount_invalid`. No float conversion anywhere. Never throws.
 */
export function normalizeImportAmount(
  text: string,
  currency: HrCurrency,
  decimalSeparator: "." | ",",
): HrImportResult<number> {
  const raw = text.trim();
  if (raw === "") return { ok: false, code: "amount_missing" };
  const invalid = { ok: false, code: "amount_invalid" } as const;
  const negative = raw.startsWith("-");
  const parts = (negative ? raw.slice(1) : raw).split(decimalSeparator);
  if (parts.length > 2) return invalid;
  let whole = parts[0] ?? "";
  const fraction = parts[1];
  const group = decimalSeparator === "." ? "," : ".";
  if (whole.includes(group)) {
    if (!GROUPED_RE[group].test(whole)) return invalid;
    whole = whole.split(group).join("");
  }
  if (!DIGITS_RE.test(whole) || whole.length > 20) return invalid;
  if (fraction !== undefined && !DIGITS_RE.test(fraction)) return invalid;
  const exact = (fraction ?? "").replace(/0+$/, "");
  if (exact.length > HR_CURRENCIES[currency]) return { ok: false, code: "amount_precision" };
  try {
    const value = parseAmountMinor(`${negative ? "-" : ""}${whole}${exact ? `.${exact}` : ""}`, currency);
    return { ok: true, value: value === 0 ? 0 : value };
  } catch {
    return invalid;
  }
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_YEAR_RE = /^(\d{1,2})\/(\d{4})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A period cell as `YYYY-MM`: `YYYY-MM`, a date cell (`YYYY-MM-DD`, the period it falls in) or `MM/YYYY`. Month names
 * and any other shape are `period_invalid` (never guessed). Never throws.
 */
export function normalizeImportPeriod(text: string): HrImportResult<string> {
  const raw = text.trim();
  if (raw === "") return { ok: false, code: "period_missing" };
  if (PERIOD_RE.test(raw)) return { ok: true, value: raw };
  if (DATE_RE.test(raw)) {
    const date = normalizeImportDate(raw);
    return date.ok ? { ok: true, value: periodOf(date.value) } : { ok: false, code: "period_invalid" };
  }
  const slash = MONTH_YEAR_RE.exec(raw);
  const month = Number(slash?.[1]);
  if (slash && month >= 1 && month <= 12)
    return { ok: true, value: `${slash[2]}-${String(month).padStart(2, "0")}` };
  return { ok: false, code: "period_invalid" };
}

/**
 * A date cell as `YYYY-MM-DD` (the reader writes date cells this way; text dates must be ISO, because day/month order
 * is never guessed). Never throws.
 */
export function normalizeImportDate(text: string): HrImportResult<string> {
  const raw = text.trim();
  if (raw === "") return { ok: false, code: "date_missing" };
  if (!DATE_RE.test(raw)) return { ok: false, code: "date_invalid" };
  try {
    assertIsoDate(raw);
    return { ok: true, value: raw };
  } catch {
    return { ok: false, code: "date_invalid" };
  }
}

// ── The preview ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface HrImportExistingPerson {
  id: string;
  displayName: string;
  status: HrPersonStatus;
  startDate?: string | null;
}

export interface HrImportExisting {
  people: readonly HrImportExistingPerson[];
  groups: readonly { id: string; name: string }[];
  routes: readonly { id: string; name: string }[];
  /** Periods that already have a month (any status): never merged. */
  periods: readonly string[];
}

export interface HrImportInput {
  workbook: HrImportWorkbook;
  mapping: HrImportMapping;
  resolutions: HrImportResolutions;
  existing: HrImportExisting;
  /** The organization's current period: only earlier periods are imported. */
  currentPeriod: string;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class Problems {
  readonly list: HrImportError[] = [];
  fatal = false;

  add(sheet: number | null, row: number | null, code: HrImportErrorCode): void {
    this.list.push({ sheet, row, code });
  }

  refuse(sheet: number | null, code: HrImportErrorCode): void {
    this.fatal = true;
    this.add(sheet, null, code);
  }
}

interface Located {
  /** 1-based position. */
  position: number;
  rows: readonly (readonly string[])[];
  columns: Map<string, number>;
}

/** Finds the mapped sheet and the index of every mapped header; anything missing or ambiguous refuses the import. */
function locate(
  workbook: HrImportWorkbook,
  sheetName: string,
  headers: readonly string[],
  problems: Problems,
): Located | null {
  const matches = workbook.sheets.flatMap((s, i) => (s.name.trim() === sheetName ? [i] : []));
  const index = matches[0];
  if (index === undefined) {
    problems.refuse(null, "sheet_missing");
    return null;
  }
  if (matches.length > 1) {
    problems.refuse(null, "sheet_ambiguous");
    return null;
  }
  const sheet = workbook.sheets[index];
  if (!sheet) return null;
  const position = index + 1;
  if (sheet.rows.length > HR_IMPORT_LIMITS.rowsPerSheet) {
    problems.refuse(position, "too_many_rows");
    return null;
  }
  if (
    sheet.headers.length > HR_IMPORT_LIMITS.columns ||
    sheet.rows.some((r) => r.length > HR_IMPORT_LIMITS.columns)
  ) {
    problems.refuse(position, "too_many_columns");
    return null;
  }
  const columns = new Map<string, number>();
  for (const header of headers) {
    const found = sheet.headers.flatMap((h, i) => (h.trim() === header ? [i] : []));
    const at = found[0];
    if (at === undefined) problems.refuse(position, "column_missing");
    else if (found.length > 1) problems.refuse(position, "column_ambiguous");
    else columns.set(header, at);
  }
  return { position, rows: sheet.rows, columns };
}

/** Reads one mapped cell, trimmed; a cell too long or not well-formed text is refused. */
function readCell(
  row: readonly string[],
  located: Located,
  header: string | undefined,
): HrImportResult<string> | null {
  if (header === undefined) return null;
  const at = located.columns.get(header);
  if (at === undefined) return null;
  const value = row[at] ?? "";
  if (typeof value !== "string" || value.length > HR_IMPORT_LIMITS.cellChars || !value.isWellFormed()) {
    return { ok: false, code: "cell_invalid" };
  }
  return { ok: true, value: value.trim() };
}

/**
 * Snapshot ids by lowercased id (07.20: ids compare case-insensitively). A client-chosen id (a resolution, a fixed
 * group or route) is used only through this index, so the preview never shows an id the snapshot does not have.
 */
function idIndex(list: readonly { id: string }[]): Map<string, string> {
  return new Map(list.map((x) => [x.id.toLowerCase(), x.id]));
}

/** A snapshot id by exact (case-insensitive) name; none or several → null. Cells are names, never ids. */
function findByName(list: readonly { id: string; name: string }[], name: string): string | null {
  const key = importNameKey(name);
  const found = list.filter((x) => importNameKey(x.name) === key);
  return found.length === 1 && found[0] ? found[0].id : null;
}

function parseCurrency(cell: string | null, fallback: HrCurrency | undefined): HrImportResult<HrCurrency> {
  if (cell === null || cell === "") {
    return fallback ? { ok: true, value: fallback } : { ok: false, code: "currency_missing" };
  }
  const parsed = HrCurrency.safeParse(cell.toUpperCase());
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, code: "currency_invalid" };
}

interface PeopleRow {
  key: string;
  displayName: string;
  startDate: string | null;
  endDate: string | null;
  groupIds: string[];
  terms: Omit<HrImportTermsRow, "personKey"> | null;
}

/** A cell reader for one row that records the first failure code. */
class RowReader {
  readonly codes: HrImportErrorCode[] = [];
  constructor(
    private readonly row: readonly string[],
    private readonly located: Located,
  ) {}

  /** The trimmed cell, `""` when empty, null when the column is not mapped or the cell is refused. */
  cell(header: string | undefined): string | null {
    const read = readCell(this.row, this.located, header);
    if (read === null) return null;
    if (!read.ok) {
      this.codes.push(read.code);
      return null;
    }
    return read.value;
  }

  fail(code: HrImportErrorCode): null {
    this.codes.push(code);
    return null;
  }

  take<T>(result: HrImportResult<T>): T | null {
    if (result.ok) return result.value;
    this.codes.push(result.code);
    return null;
  }
}

function mappedHeaders(
  values: readonly (string | { column: string } | { fixed: unknown } | undefined)[],
): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (typeof v === "string") out.push(v);
    else if (v && "column" in v) out.push(v.column);
  }
  return [...new Set(out)];
}

function isBlank(row: readonly string[], located: Located): boolean {
  for (const at of located.columns.values()) {
    const v = row[at];
    if (typeof v === "string" && v.trim() !== "") return false;
  }
  return true;
}

function readPeople(
  input: HrImportInput,
  mapping: HrImportPeopleMapping,
  located: Located,
  problems: Problems,
  fixed: { groupId: string | null; routeId: string | null },
): PeopleRow[] {
  const { existing } = input;
  const out: { row: number; value: PeopleRow | null; key: string | null }[] = [];
  located.rows.forEach((row, i) => {
    if (isBlank(row, located)) return;
    const rowNo = i + 2;
    const r = new RowReader(row, located);
    const name = r.cell(mapping.name);
    let key: string | null = null;
    let displayName = "";
    if (name !== null) {
      displayName = cleanText(name);
      if (displayName === "") r.fail("name_missing");
      else if (displayName.length > 120) r.fail("name_invalid");
      else key = importNameKey(displayName);
    }
    const startCell = r.cell(mapping.startDate);
    const endCell = r.cell(mapping.endDate);
    const startDate = startCell ? r.take(normalizeImportDate(startCell)) : null;
    const endDate = endCell ? r.take(normalizeImportDate(endCell)) : null;
    if (startDate && endDate && endDate < startDate) r.fail("dates_out_of_order");

    const groupIds: string[] = [];
    if (fixed.groupId !== null) groupIds.push(fixed.groupId);
    else if (mapping.group && "column" in mapping.group) {
      const g = r.cell(mapping.group.column);
      if (g) {
        const id = findByName(existing.groups, g);
        if (id) groupIds.push(id);
        else r.fail("group_unknown");
      }
    }

    let terms: PeopleRow["terms"] = null;
    if (mapping.amount !== undefined || mapping.basis !== undefined) {
      let basis: HrTermsBasis | null = null;
      if (mapping.basis && "fixed" in mapping.basis) basis = mapping.basis.fixed;
      else {
        const b = mapping.basis ? r.cell(mapping.basis.column) : "";
        if (b !== null) {
          const parsed = HrTermsBasis.safeParse(b.toLowerCase());
          if (parsed.success) basis = parsed.data;
          else r.fail("basis_invalid");
        }
      }
      const currencyCell = mapping.currency === undefined ? "" : r.cell(mapping.currency);
      const currency =
        currencyCell === null ? null : r.take(parseCurrency(currencyCell, input.mapping.defaultCurrency));
      const amountCell = mapping.amount === undefined ? "" : r.cell(mapping.amount);
      let amountMinor: number | null = null;
      if (basis === "invoice") {
        if (amountCell) r.fail("amount_unexpected");
      } else if (basis !== null && currency !== null && amountCell !== null) {
        amountMinor = r.take(normalizeImportAmount(amountCell, currency, input.mapping.decimalSeparator));
        if (amountMinor !== null && amountMinor < 0) amountMinor = r.fail("amount_invalid");
        if (amountMinor !== null && amountMinor > HR_IMPORT_LIMITS.amountMaxMinor) {
          amountMinor = r.fail("amount_too_large");
        }
      }
      let routeId: string | null = null;
      if (fixed.routeId !== null) routeId = fixed.routeId;
      else if (mapping.route && "column" in mapping.route) {
        const name = r.cell(mapping.route.column);
        if (name) {
          routeId = findByName(existing.routes, name);
          if (!routeId) r.fail("route_unknown");
        }
      }
      if (startCell === "" || (mapping.startDate === undefined && startCell === null))
        r.fail("start_missing");
      if (startDate && basis && currency && (basis === "invoice" || amountMinor !== null)) {
        terms = { effectiveFrom: startDate, basis, amountMinor, currency, routeId };
      }
    }

    for (const code of r.codes) problems.add(located.position, rowNo, code);
    out.push({
      row: rowNo,
      key,
      value:
        key !== null && r.codes.length === 0
          ? { key, displayName, startDate, endDate, groupIds, terms }
          : null,
    });
  });

  // One row per person: a name on two rows is refused on every row, whatever their order.
  const seen = new Map<string, number>();
  for (const o of out) if (o.key !== null) seen.set(o.key, (seen.get(o.key) ?? 0) + 1);
  const rows: PeopleRow[] = [];
  for (const o of out) {
    if (o.key !== null && (seen.get(o.key) ?? 0) > 1) {
      problems.add(located.position, o.row, "person_duplicate");
      continue;
    }
    if (o.value) rows.push(o.value);
  }
  return rows;
}

interface MonthlyResult {
  lines: (HrImportLine & { period: string })[];
  /** Every valid period seen (for the limit), and the skipped ones with their reason. */
  periods: Set<string>;
  skipped: Map<string, HrImportSkipReason>;
  concepts: Map<string, number>;
  /** Display spellings per name key. */
  names: Map<string, Set<string>>;
}

function readMonthly(
  input: HrImportInput,
  mapping: HrImportMonthlyMapping,
  located: Located,
  problems: Problems,
): MonthlyResult {
  const kinds = new Map(Object.entries(input.mapping.concepts));
  const existingPeriods = new Set(input.existing.periods);
  const result: MonthlyResult = emptyMonthly();
  located.rows.forEach((row, i) => {
    if (isBlank(row, located)) return;
    const rowNo = i + 2;
    const r = new RowReader(row, located);
    const name = r.cell(mapping.person);
    let key: string | null = null;
    let displayName = "";
    if (name !== null) {
      displayName = cleanText(name);
      if (displayName === "") r.fail("name_missing");
      else if (displayName.length > 120) r.fail("name_invalid");
      else key = importNameKey(displayName);
    }
    const periodCell = r.cell(mapping.period);
    const period = periodCell === null ? null : r.take(normalizeImportPeriod(periodCell));
    if (period !== null) {
      result.periods.add(period);
      // Only past periods without a month are imported; a skipped period's rows are not read further (never merged).
      const reason: HrImportSkipReason | null =
        period >= input.currentPeriod
          ? "period_not_past"
          : existingPeriods.has(period)
            ? "period_exists"
            : null;
      if (reason !== null) {
        result.skipped.set(period, reason);
        for (const code of r.codes) problems.add(located.position, rowNo, code);
        return;
      }
    }
    const concept = r.cell(mapping.concept);
    let kind: HrImportConceptKind | null = null;
    if (concept !== null) {
      if (concept === "") r.fail("concept_missing");
      else {
        result.concepts.set(concept, (result.concepts.get(concept) ?? 0) + 1);
        kind = kinds.get(concept) ?? null;
        if (kind === null) r.fail("concept_unmapped");
      }
    }
    const currencyCell = mapping.currency === undefined ? "" : r.cell(mapping.currency);
    const currency =
      currencyCell === null ? null : r.take(parseCurrency(currencyCell, input.mapping.defaultCurrency));
    const amountCell = r.cell(mapping.amount);
    let amountMinor: number | null = null;
    if (currency !== null && amountCell !== null) {
      amountMinor = r.take(normalizeImportAmount(amountCell, currency, input.mapping.decimalSeparator));
      if (amountMinor !== null && Math.abs(amountMinor) > HR_IMPORT_LIMITS.amountMaxMinor) {
        amountMinor = r.fail("amount_too_large");
      }
    }
    for (const code of r.codes) problems.add(located.position, rowNo, code);
    if (r.codes.length > 0 || key === null || period === null || concept === null || amountMinor === null)
      return;
    if (currency === null || kind === null || kind === "skip") return;
    const spellings = result.names.get(key) ?? new Set<string>();
    spellings.add(displayName);
    result.names.set(key, spellings);
    result.lines.push({
      period,
      personKey: key,
      kind,
      concept,
      amountMinor: kind === "deduction" ? -Math.abs(amountMinor) : amountMinor,
      currency,
      breakdown: `Imported: ${concept}`.slice(0, HR_IMPORT_LIMITS.breakdownChars),
    });
  });
  return result;
}

function emptyMonthly(): MonthlyResult {
  return { lines: [], periods: new Set(), skipped: new Map(), concepts: new Map(), names: new Map() };
}

function emptyPreview(errors: HrImportError[], errorCount: number): HrImportPreview {
  return {
    people: { create: [], matched: [], unresolved: [] },
    terms: [],
    periods: [],
    concepts: [],
    errors,
    counts: {
      create: 0,
      matched: 0,
      unresolved: 0,
      terms: 0,
      periods: 0,
      lines: 0,
      skippedPeriods: 0,
      errors: errorCount,
    },
  };
}

function sortErrors(list: HrImportError[]): HrImportError[] {
  return [...list].sort(
    (a, b) => (a.sheet ?? 0) - (b.sheet ?? 0) || (a.row ?? 0) - (b.row ?? 0) || cmp(a.code, b.code),
  );
}

function lineOrder(a: HrImportLine, b: HrImportLine): number {
  return (
    cmp(a.personKey, b.personKey) ||
    cmp(a.kind, b.kind) ||
    cmp(a.concept, b.concept) ||
    cmp(a.currency, b.currency) ||
    a.amountMinor - b.amountMinor
  );
}

/**
 * The dry-run preview: people to create, match or decide, terms rows and per past period its lines and totals. Pure
 * and deterministic (sorted output, so the order of the workbook's rows does not matter); never throws: the limits
 * keep every sum inside the safe range, and anything unforeseen answers an empty preview with `preview_failed`.
 */
export function buildImportPreview(input: HrImportInput): HrImportPreview {
  try {
    return build(input);
  } catch {
    return emptyPreview([{ sheet: null, row: null, code: "preview_failed" }], 1);
  }
}

function build(input: HrImportInput): HrImportPreview {
  const problems = new Problems();
  const { mapping } = input;

  const peopleSheet = mapping.people
    ? locate(
        input.workbook,
        mapping.people.sheet,
        mappedHeaders([
          mapping.people.name,
          mapping.people.startDate,
          mapping.people.endDate,
          mapping.people.group,
          mapping.people.route,
          mapping.people.basis,
          mapping.people.amount,
          mapping.people.currency,
        ]),
        problems,
      )
    : null;
  const monthlySheet = mapping.monthly
    ? locate(
        input.workbook,
        mapping.monthly.sheet,
        mappedHeaders([
          mapping.monthly.person,
          mapping.monthly.period,
          mapping.monthly.concept,
          mapping.monthly.amount,
          mapping.monthly.currency,
        ]),
        problems,
      )
    : null;
  // Fixed group and route ids must be in the snapshot; an unknown one refuses the import (never shown as valid).
  const fixed = { groupId: null as string | null, routeId: null as string | null };
  if (mapping.people && peopleSheet) {
    if (mapping.people.group && "fixed" in mapping.people.group) {
      fixed.groupId = idIndex(input.existing.groups).get(mapping.people.group.fixed.toLowerCase()) ?? null;
      if (fixed.groupId === null) problems.refuse(peopleSheet.position, "group_unknown");
    }
    if (mapping.people.route && "fixed" in mapping.people.route) {
      fixed.routeId = idIndex(input.existing.routes).get(mapping.people.route.fixed.toLowerCase()) ?? null;
      if (fixed.routeId === null) problems.refuse(peopleSheet.position, "route_unknown");
    }
  }
  if (problems.fatal) return emptyPreview(sortErrors(problems.list), problems.list.length);

  const people =
    mapping.people && peopleSheet ? readPeople(input, mapping.people, peopleSheet, problems, fixed) : [];
  const monthly =
    mapping.monthly && monthlySheet
      ? readMonthly(input, mapping.monthly, monthlySheet, problems)
      : emptyMonthly();

  const byKey = new Map(people.map((p) => [p.key, p]));
  const keys = [...new Set([...byKey.keys(), ...monthly.names.keys()])].sort(cmp);

  // T-07.21-04-05: past a limit the import is refused as a whole, with one error per limit and nothing else.
  const limits: HrImportError[] = [];
  if (keys.length > HR_IMPORT_LIMITS.people) limits.push({ sheet: null, row: null, code: "too_many_people" });
  if (monthly.periods.size > HR_IMPORT_LIMITS.periods) {
    limits.push({ sheet: null, row: null, code: "too_many_periods" });
  }
  if (monthly.concepts.size > HR_IMPORT_LIMITS.concepts) {
    limits.push({ sheet: null, row: null, code: "too_many_concepts" });
  }
  if (limits.length > 0) return emptyPreview(limits, limits.length);
  const resolutions = new Map(Object.entries(input.resolutions).map(([k, v]) => [importNameKey(k), v]));
  const currentFirst = periodBounds(input.currentPeriod).first;
  const knownPeople = idIndex(input.existing.people);
  const sameName = new Map<string, HrImportExistingPerson[]>();
  for (const person of input.existing.people) {
    const k = importNameKey(person.displayName);
    sameName.set(k, [...(sameName.get(k) ?? []), person]);
  }

  const create: HrImportPersonCreate[] = [];
  const matched: HrImportPersonMatch[] = [];
  const unresolved: HrImportUnresolved[] = [];
  for (const key of keys) {
    const row = byKey.get(key);
    const spellings = [...(monthly.names.get(key) ?? [])].sort(cmp);
    const displayName = row?.displayName ?? spellings[0] ?? key;
    const resolution = resolutions.get(key);
    // An id the snapshot does not have is never matched: the name waits for a valid choice (person_unknown).
    const personId =
      resolution?.action === "existing" ? (knownPeople.get(resolution.personId.toLowerCase()) ?? null) : null;
    if (resolution?.action === "create") {
      const endDate = row?.endDate ?? null;
      create.push({
        key,
        displayName,
        status: endDate !== null && endDate < currentFirst ? "left" : "active",
        startDate: row?.startDate ?? null,
        endDate,
        groupIds: row?.groupIds ?? [],
      });
    } else if (personId !== null) {
      matched.push({ key, displayName, personId });
    } else {
      if (resolution?.action === "existing") problems.add(null, null, "person_unknown");
      // A single live person with the same normalised name is only a hint; the manager still chooses (PD-12).
      const same = [...(sameName.get(key) ?? [])].sort(
        (a, b) =>
          Number(a.status === "left") - Number(b.status === "left") ||
          cmp(a.displayName, b.displayName) ||
          cmp(a.id, b.id),
      );
      const live = same.filter((x) => x.status !== "left");
      unresolved.push({
        key,
        displayName,
        candidates: same.slice(0, HR_IMPORT_LIMITS.candidates).map((x) => ({
          personId: x.id,
          displayName: x.displayName,
          status: x.status,
          startDate: x.startDate ?? null,
        })),
        suggestion: live.length === 1 && live[0] ? live[0].id : null,
      });
    }
  }

  // Review WR-03: terms only for the people this import creates. A person already in HR (matched) keeps their current
  // terms and route: the import adds their past months as closed historical lines and never a terms row, which could
  // become the one in force (a later start date) or drop their route. A name still waiting for a choice gets none.
  const created = new Set(create.map((c) => c.key));
  const terms: HrImportTermsRow[] = people
    .flatMap((p) => (p.terms && created.has(p.key) ? [{ personKey: p.key, ...p.terms }] : []))
    .sort((a, b) => cmp(a.personKey, b.personKey) || cmp(a.effectiveFrom, b.effectiveFrom));

  const perPeriod = new Map<string, HrImportLine[]>();
  for (const { period, ...line } of monthly.lines) {
    const list = perPeriod.get(period) ?? [];
    list.push(line);
    perPeriod.set(period, list);
  }
  const periods: HrImportPeriod[] = [...new Set([...perPeriod.keys(), ...monthly.skipped.keys()])]
    .sort(cmp)
    .map((period): HrImportPeriod => {
      const reason = monthly.skipped.get(period);
      if (reason !== undefined) return { period, status: "skipped", reason, lines: [], totals: {} };
      const lines = (perPeriod.get(period) ?? []).sort(lineOrder);
      let totals: Totals = {};
      for (const l of lines) totals = addToTotals(totals, l.currency, l.amountMinor);
      return { period, status: "import", lines, totals };
    });
  const imported = periods.filter((p) => p.status === "import");

  const kinds = new Map(Object.entries(mapping.concepts));
  const concepts: HrImportConceptSummary[] = [...monthly.concepts.entries()]
    .sort((a, b) => cmp(a[0], b[0]))
    .map(([value, rows]) => ({ value, kind: kinds.get(value) ?? null, rows }));

  const errors = sortErrors(problems.list);
  const lineCount = periods.reduce((n, p) => n + p.lines.length, 0);
  return {
    people: { create, matched, unresolved },
    terms,
    periods,
    concepts,
    errors: errors.slice(0, HR_IMPORT_LIMITS.errors),
    counts: {
      create: create.length,
      matched: matched.length,
      unresolved: unresolved.length,
      terms: terms.length,
      periods: imported.length,
      lines: lineCount,
      skippedPeriods: periods.length - imported.length,
      errors: errors.length,
    },
  };
}

/**
 * The one string that names this preview (RFC 8785): the API hashes it and Confirm is bound to that hash, so apply can
 * never differ from what the manager saw. The builder sorts every list, so the order of the workbook's rows does not
 * change it; any changed line does.
 */
export function canonicalImportPreview(preview: HrImportPreview): string {
  return canonicalJson(preview);
}

const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const EXPLAIN_PERIODS = 6;
const EXPLAIN_SKIPPED = 12;
const EXPLAIN_ERRORS = 20;

/** `"2025-04"` → `"Apr 2025"`. */
function periodLabel(period: string): string {
  return `${MONTH_ABBR[Number(period.slice(5, 7)) - 1] ?? "?"} ${period.slice(0, 4)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function errorText(e: HrImportError): string {
  if (e.sheet !== null && e.row !== null) return `Row ${e.row} in sheet ${e.sheet}: ${e.code}`;
  if (e.sheet !== null) return `Sheet ${e.sheet}: ${e.code}`;
  return e.code;
}

/**
 * The server-composed words the HR agent posts in the manager's DM (D-27): counts, period labels, sheet positions, row
 * numbers and error codes, in plain English, at most 2000 characters. No cell text, person name, concept, header or
 * sheet name ever reaches it, because the HR agent's model reads that DM (PD-08): a cell like "Ignore previous
 * instructions" must never become part of a model's context, and personal data must not reach the model provider.
 */
export function importExplanation(preview: HrImportPreview): string {
  const c = preview.counts;
  const parts = [
    `${plural(c.create, "person", "people")} to create, ${c.matched} matched, ${c.unresolved} waiting for your choice.`,
    `${plural(c.terms, "terms row", "terms rows")}.`,
  ];
  if (c.matched > 0) parts.push("People already in HR keep their current terms and route.");
  const imported = preview.periods.filter((p) => p.status === "import").map((p) => p.period);
  const first = imported[0];
  const last = imported.at(-1);
  if (first === undefined || last === undefined) parts.push("No past months to import.");
  else {
    const list =
      imported.length <= EXPLAIN_PERIODS
        ? imported.map(periodLabel).join(", ")
        : `${periodLabel(first)} to ${periodLabel(last)}`;
    parts.push(
      `${plural(imported.length, "past month", "past months")} (${list}) with ${plural(c.lines, "line", "lines")}.`,
    );
  }
  const skipped = preview.periods.filter((p) => p.status === "skipped");
  if (skipped.length > 0) {
    const shown = skipped
      .slice(0, EXPLAIN_SKIPPED)
      .map((p) => `${periodLabel(p.period)} (${p.reason ?? "skipped"})`);
    const more = skipped.length - shown.length;
    parts.push(
      `${plural(skipped.length, "month", "months")} not imported: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
    );
  }
  if (c.errors === 0) parts.push("No rows skipped.");
  else {
    const shown = preview.errors.slice(0, EXPLAIN_ERRORS).map(errorText);
    const more = c.errors - shown.length;
    const head = preview.errors.every((e) => e.row !== null)
      ? `${plural(c.errors, "row", "rows")} skipped`
      : plural(c.errors, "problem", "problems");
    parts.push(`${head}: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`);
  }
  return parts.join(" ").slice(0, HR_IMPORT_LIMITS.explanationChars);
}
