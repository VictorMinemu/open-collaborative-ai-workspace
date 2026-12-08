"use client";

import {
  formatMinor,
  HR_CURRENCIES,
  HR_IMPORT_LIMITS,
  type HrCurrency,
  type HrImportApplied,
  type HrImportConceptKind,
  type HrImportConceptSummary,
  type HrImportError,
  type HrImportErrorCode,
  HrImportMapping,
  type HrImportPeriod,
  type HrImportPreview,
  type HrImportPreviewResult,
  type HrImportResolution,
  type HrImportSheetSummary,
  type HrImportSkipReason,
  type HrImportTemplate,
  type HrImportUnresolved,
} from "@ocw/contracts";
import { CircleAlert, CircleCheck, Info } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { dateLabel, periodLabel, totalsParts } from "@/lib/hr-format";
import { FILE_TOO_LARGE_LINE } from "@/lib/hr-import-queries";
import { cn } from "@/lib/utils";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

/**
 * 07.21-16 (D-25, D-28, PD-12, PD-14): the step views of People › Import, pure (props in, markup out). The API reads
 * the workbook, matches nothing by itself and computes every amount; these views only show what it answered and send
 * the manager's choices. Old-school on purpose: a numbered step header, visible labels, native selects (the OS picker
 * on phones), one primary button per step bottom-right (full width on phones), Back always an outline button.
 */

// ── Steps ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const IMPORT_STEPS = ["Upload", "Match columns", "People", "Preview"] as const;
export type ImportStepIndex = 0 | 1 | 2 | 3;

export const TOO_LARGE_LINE = FILE_TOO_LARGE_LINE;
export const SCROLL_HINT = "Scroll sideways inside the box to see every column.";

/** "Step 2 of 4 · Match columns" and the numbered list of steps (the current one marked for screen readers). */
export function StepHeader({ step }: { step: ImportStepIndex }) {
  return (
    <div className="grid gap-3 border-b px-4 py-3.5 sm:px-5">
      <h2 className="font-semibold text-[15px] tracking-tight" data-testid="hr-import-step">
        {`Step ${step + 1} of ${IMPORT_STEPS.length} · ${IMPORT_STEPS[step]}`}
      </h2>
      <ol aria-label="Import steps" className="flex flex-wrap gap-x-4 gap-y-2 text-[13px]">
        {IMPORT_STEPS.map((name, i) => (
          <li
            key={name}
            aria-current={i === step ? "step" : undefined}
            className={cn(
              "flex items-center gap-1.5",
              i === step ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "inline-flex size-6 items-center justify-center rounded-full border text-xs tabular-nums",
                i === step && "border-primary bg-primary text-primary-foreground",
                i < step && "border-primary/40 text-foreground",
              )}
            >
              {i + 1}
            </span>
            {name}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** The step's card: header, body, and a footer with Back (and extras) on the left and the one primary on the right. */
export function StepCard({
  step,
  children,
  back,
  extra,
  primary,
  hint,
  testId,
}: {
  step: ImportStepIndex;
  children: ReactNode;
  back?: ReactNode;
  extra?: ReactNode;
  primary?: ReactNode;
  /** Why the primary button is disabled, in words (shown above it). */
  hint?: string | null;
  testId?: string;
}) {
  return (
    <section
      aria-labelledby="hr-import-step"
      data-testid={testId}
      className="min-w-0 overflow-hidden rounded-2xl border bg-card shadow-xs"
    >
      <StepHeader step={step} />
      <div className="grid min-w-0 gap-5 p-4 sm:p-5">{children}</div>
      {back || extra || primary ? (
        <div className="grid gap-2 border-t px-4 py-3.5 sm:px-5">
          {hint ? (
            <p className="text-[13px] text-muted-foreground sm:text-right" id="hr-import-hint">
              {hint}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              {back}
              {extra}
            </div>
            {primary ? <div className="flex max-sm:[&>*]:w-full">{primary}</div> : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function BackButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <Button type="button" variant="outline" className={TOUCH} onClick={onClick} disabled={disabled}>
      Back
    </Button>
  );
}

function PrimaryButton({
  children,
  onClick,
  disabled,
  busy,
  hinted,
}: {
  children: string;
  onClick: () => void;
  disabled: boolean;
  busy?: boolean;
  hinted?: boolean;
}) {
  return (
    <Button
      type="button"
      className={TOUCH}
      onClick={onClick}
      disabled={disabled}
      aria-describedby={hinted ? "hr-import-hint" : undefined}
    >
      {busy ? <Spinner /> : null}
      {children}
    </Button>
  );
}

export function Notice({
  tone,
  children,
  testId,
}: {
  tone: "info" | "error" | "ok";
  children: ReactNode;
  testId?: string;
}) {
  const Icon = tone === "error" ? CircleAlert : tone === "ok" ? CircleCheck : Info;
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      data-testid={testId}
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm",
        tone === "error" && "border-destructive/40 bg-destructive/5 text-destructive",
        tone === "ok" && "border-emerald-500/40 bg-emerald-500/5",
        tone === "info" && "bg-muted/40",
      )}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/** A table that scrolls inside its own bordered box (never the page sideways), with a hint on phones. */
function ScrollBox({ children, label = "Table" }: { children: ReactNode; label?: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      {/* Focusable so a keyboard can scroll it (axe scrollable-region-focusable), named so the stop is announced. */}
      <div
        role="region"
        aria-label={label}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe)
        tabIndex={0}
        className="min-w-0 overflow-x-auto rounded-lg border outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        {children}
      </div>
      <p className="text-muted-foreground text-xs sm:hidden">{SCROLL_HINT}</p>
    </div>
  );
}

const TH = "whitespace-nowrap px-3 py-2 text-left font-medium";
const TD = "whitespace-nowrap px-3 py-2 align-top";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// ── Upload ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PickedFile {
  name: string;
  size: number;
}

/** Checked before any upload; the API checks again (413 `too_large`, 400 `not_xlsx`). */
export function checkImportFile(file: PickedFile): string | null {
  if (file.size > HR_IMPORT_LIMITS.maxBytes) return TOO_LARGE_LINE;
  if (!file.name.toLowerCase().endsWith(".xlsx")) return "Choose an Excel workbook saved as .xlsx.";
  return null;
}

export function UploadStepView({
  file,
  busy,
  progress,
  error,
  notice,
  onFile,
  onUpload,
}: {
  file: PickedFile | null;
  busy: boolean;
  /** 0..1 while the bytes go up, null otherwise. */
  progress: number | null;
  error: string | null;
  notice: string | null;
  onFile: (file: File | null) => void;
  onUpload: () => void;
}) {
  const refused = file ? checkImportFile(file) : null;
  const shownError = error ?? refused;
  const pct = progress === null ? null : Math.round(progress * 100);
  return (
    <StepCard
      step={0}
      testId="hr-import-upload"
      primary={
        <PrimaryButton onClick={onUpload} disabled={file === null || refused !== null || busy} busy={busy}>
          Upload
        </PrimaryButton>
      }
    >
      <p className="text-sm">
        Bring past months and people from a spreadsheet. Nothing is saved until you confirm the preview at the
        end.
      </p>
      <div className="grid gap-2">
        <Label htmlFor="hr-import-file">Excel workbook</Label>
        <input
          id="hr-import-file"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          disabled={busy}
          aria-describedby="hr-import-file-hint"
          aria-invalid={shownError ? true : undefined}
          onChange={(e) => onFile(e.target.files?.[0] ?? null)}
          className={cn(
            "block w-full min-w-0 rounded-md border border-input bg-background text-sm shadow-xs outline-none",
            "file:mr-3 file:h-full file:border-0 file:border-r file:bg-muted file:px-4 file:font-medium file:text-sm",
            "focus-visible:ring-[3px] focus-visible:ring-ring/25",
            TOUCH,
          )}
        />
        <p id="hr-import-file-hint" className="text-[13px] text-muted-foreground">
          Up to 5 MB, one .xlsx file. A sheet of people and a sheet of monthly lines, or either one.
        </p>
      </div>
      {busy ? (
        <div className="grid gap-1.5" role="status">
          {pct !== null ? (
            <>
              <progress
                value={pct}
                max={100}
                aria-label="Upload progress"
                className="h-2 w-full accent-primary"
              />
              <p className="text-[13px] text-muted-foreground">{`Uploading… ${pct}%`}</p>
            </>
          ) : (
            <p className="text-[13px] text-muted-foreground">Reading the file…</p>
          )}
        </div>
      ) : null}
      {notice ? <Notice tone="info">{notice}</Notice> : null}
      {shownError ? (
        <Notice tone="error" testId="hr-import-upload-error">
          {shownError}
        </Notice>
      ) : null}
    </StepCard>
  );
}

// ── Match columns ──────────────────────────────────────────────────────────────────────────────────────────────────

export type PeopleFieldKey =
  | "name"
  | "startDate"
  | "endDate"
  | "group"
  | "route"
  | "basis"
  | "amount"
  | "currency";
export type MonthlyFieldKey = "person" | "period" | "concept" | "amount" | "currency";
/** A column by header text, or one fixed value for every row (only from a saved template). */
export type ColumnPick = { column: string } | { fixed: string };

export interface MappingDraft {
  people: { sheet: string | null; fields: Partial<Record<PeopleFieldKey, ColumnPick>> };
  monthly: { sheet: string | null; fields: Partial<Record<MonthlyFieldKey, string>> };
  concepts: Readonly<Record<string, HrImportConceptKind>>;
  decimalSeparator: "." | ",";
  defaultCurrency: HrCurrency | null;
}

export const PEOPLE_FIELDS: readonly { key: PeopleFieldKey; label: string; required?: true }[] = [
  { key: "name", label: "Name", required: true },
  { key: "startDate", label: "Start date" },
  { key: "endDate", label: "End date" },
  { key: "group", label: "Group" },
  { key: "route", label: "Route" },
  { key: "basis", label: "Basis" },
  { key: "amount", label: "Amount" },
  { key: "currency", label: "Currency" },
];

export const MONTHLY_FIELDS: readonly { key: MonthlyFieldKey; label: string; required?: true }[] = [
  { key: "person", label: "Person", required: true },
  { key: "period", label: "Month", required: true },
  { key: "concept", label: "Concept", required: true },
  { key: "amount", label: "Amount", required: true },
  { key: "currency", label: "Currency" },
];

export const CONCEPT_KINDS: readonly { kind: HrImportConceptKind; label: string }[] = [
  { kind: "base", label: "Base pay" },
  { kind: "bonus", label: "Bonus" },
  { kind: "deduction", label: "Deduction" },
  { kind: "adjustment", label: "Adjustment" },
  { kind: "invoice", label: "Invoice" },
  { kind: "skip", label: "Skip" },
];
const KIND_LABEL = new Map(CONCEPT_KINDS.map((k) => [k.kind, k.label]));

/** Decimal separator `.` by default (07.21-04: numbers Excel stores as numbers always arrive with `.`). */
export function emptyDraft(): MappingDraft {
  return {
    people: { sheet: null, fields: {} },
    monthly: { sheet: null, fields: {} },
    concepts: {},
    decimalSeparator: ".",
    defaultCurrency: null,
  };
}

/** The kind the manager chose for a concept value (own keys only: a cell can say anything, even `__proto__`). */
export function conceptKindOf(draft: MappingDraft, value: string): HrImportConceptKind | null {
  return Object.hasOwn(draft.concepts, value) ? (draft.concepts[value] ?? null) : null;
}

export function withConceptKind(
  draft: MappingDraft,
  value: string,
  kind: HrImportConceptKind | null,
): MappingDraft {
  const entries = Object.entries(draft.concepts).filter(([v]) => v !== value);
  if (kind) entries.push([value, kind]);
  return { ...draft, concepts: Object.fromEntries(entries) };
}

function columnOf(pick: ColumnPick | undefined): string | undefined {
  return pick && "column" in pick ? pick.column : undefined;
}

function pickOf(pick: ColumnPick | undefined): { column: string } | { fixed: string } | undefined {
  return pick ? ("column" in pick ? { column: pick.column } : { fixed: pick.fixed }) : undefined;
}

/** Only the keys that have a value (the API's mapping is strict). */
function defined<T extends Record<string, unknown>>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/**
 * The manager's choices as the API's mapping, or null while it is incomplete: at least one sheet chosen, and every
 * chosen sheet with its required columns. Nothing is added that the manager did not choose.
 */
export function draftToMapping(draft: MappingDraft): HrImportMapping | null {
  const p = draft.people;
  const m = draft.monthly;
  if (p.sheet === null && m.sheet === null) return null;
  let people: Record<string, unknown> | null = null;
  if (p.sheet !== null) {
    const name = columnOf(p.fields.name);
    if (!name) return null;
    people = defined({
      sheet: p.sheet,
      name,
      startDate: columnOf(p.fields.startDate),
      endDate: columnOf(p.fields.endDate),
      group: pickOf(p.fields.group),
      route: pickOf(p.fields.route),
      basis: pickOf(p.fields.basis),
      amount: columnOf(p.fields.amount),
      currency: columnOf(p.fields.currency),
    });
  }
  let monthly: Record<string, unknown> | null = null;
  if (m.sheet !== null) {
    const f = m.fields;
    if (!f.person || !f.period || !f.concept || !f.amount) return null;
    monthly = defined({
      sheet: m.sheet,
      person: f.person,
      period: f.period,
      concept: f.concept,
      amount: f.amount,
      currency: f.currency,
    });
  }
  const parsed = HrImportMapping.safeParse(
    defined({
      people,
      monthly,
      concepts: draft.concepts,
      decimalSeparator: draft.decimalSeparator,
      defaultCurrency: draft.defaultCurrency ?? undefined,
    }),
  );
  return parsed.success ? parsed.data : null;
}

/** A saved mapping back into the form (templates). */
export function mappingToDraft(mapping: HrImportMapping): MappingDraft {
  const p = mapping.people;
  const m = mapping.monthly;
  const col = (c: string | undefined): ColumnPick | undefined =>
    c === undefined ? undefined : { column: c };
  return {
    people: p
      ? {
          sheet: p.sheet,
          fields: defined({
            name: col(p.name),
            startDate: col(p.startDate),
            endDate: col(p.endDate),
            group: p.group,
            route: p.route,
            basis: p.basis,
            amount: col(p.amount),
            currency: col(p.currency),
          }),
        }
      : { sheet: null, fields: {} },
    monthly: m
      ? {
          sheet: m.sheet,
          fields: defined({
            person: m.person,
            period: m.period,
            concept: m.concept,
            amount: m.amount,
            currency: m.currency,
          }),
        }
      : { sheet: null, fields: {} },
    concepts: Object.fromEntries(Object.entries(mapping.concepts)),
    decimalSeparator: mapping.decimalSeparator,
    defaultCurrency: mapping.defaultCurrency ?? null,
  };
}

/** What a check depends on (everything but the concept kinds): a check is fresh while this stays the same. */
export function columnsKey(draft: MappingDraft): string {
  return JSON.stringify([draft.people, draft.monthly, draft.decimalSeparator, draft.defaultCurrency]);
}

/** "Check columns": a preview with no name choices, read for its concepts and its file-level problems. */
export interface CheckState {
  busy: boolean;
  /** The columns have not changed since the check. */
  fresh: boolean;
  concepts: readonly HrImportConceptSummary[];
  /** Problems without a row (a missing sheet or column, a limit): the next steps would be empty. */
  errors: readonly HrImportError[];
  /** The check itself was refused, in words. */
  error: string | null;
}

/** Why Next is disabled, in words; null when it is enabled. */
export function mapColumnsBlocker(draft: MappingDraft, check: CheckState | null): string | null {
  if (draftToMapping(draft) === null) return "Choose a sheet and its required columns.";
  if (!check || check.busy || check.error) return "Check columns to continue.";
  if (!check.fresh) return "Columns changed. Check columns again.";
  if (check.errors.length > 0) return "Fix the problems above, then check columns again.";
  const missing = check.concepts.filter((c) => conceptKindOf(draft, c.value) === null).length;
  if (missing > 0) return `Choose a kind for ${plural(missing, "concept", "concepts")}.`;
  return null;
}

const NOT_IN_FILE = "";
const FIXED = "fixed";
const colValue = (header: string) => `c:${header}`;

function FieldSelect({
  id,
  label,
  headers,
  pick,
  onPick,
  required,
}: {
  id: string;
  label: string;
  headers: readonly string[];
  pick: ColumnPick | undefined;
  onPick: (pick: ColumnPick | undefined) => void;
  required?: boolean;
}) {
  const value = pick === undefined ? NOT_IN_FILE : "fixed" in pick ? FIXED : colValue(pick.column);
  return (
    <div className="grid min-w-0 gap-2">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className={NATIVE_SELECT}
        value={value}
        aria-required={required ? true : undefined}
        aria-invalid={required && pick === undefined ? true : undefined}
        onChange={(e) => {
          const v = e.target.value;
          if (v === FIXED) return;
          onPick(v === NOT_IN_FILE ? undefined : { column: v.slice(2) });
        }}
      >
        <option value={NOT_IN_FILE}>Not in this file</option>
        {headers.map((h, i) =>
          h.trim() === "" ? null : (
            // biome-ignore lint/suspicious/noArrayIndexKey: two columns may share a header (the check says so)
            <option key={`${i}-${h}`} value={colValue(h)}>
              {h}
            </option>
          ),
        )}
        {pick && "column" in pick && !headers.includes(pick.column) ? (
          // A template's column this file lacks: shown as chosen, never silently dropped (the check says so too).
          <option value={colValue(pick.column)}>{`${pick.column} (not in this file)`}</option>
        ) : null}
        {pick && "fixed" in pick ? (
          <option value={FIXED}>Same for everyone (from the template)</option>
        ) : null}
      </select>
    </div>
  );
}

function SheetSelect({
  id,
  none,
  sheets,
  value,
  onChange,
}: {
  id: string;
  none: string;
  sheets: readonly HrImportSheetSummary[];
  value: string | null;
  onChange: (sheet: string | null) => void;
}) {
  return (
    <div className="grid gap-2 sm:max-w-sm">
      <Label htmlFor={id}>Sheet</Label>
      <select
        id={id}
        className={NATIVE_SELECT}
        value={value === null ? NOT_IN_FILE : colValue(value)}
        onChange={(e) => onChange(e.target.value === NOT_IN_FILE ? null : e.target.value.slice(2))}
      >
        <option value={NOT_IN_FILE}>{none}</option>
        {sheets.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: sheet names are not guaranteed unique (the check says so)
          <option key={`${i}-${s.name}`} value={colValue(s.name)}>
            {s.name}
          </option>
        ))}
        {value !== null && !sheets.some((s) => s.name === value) ? (
          <option value={colValue(value)}>{`${value} (not in this file)`}</option>
        ) : null}
      </select>
    </div>
  );
}

function SamplesTable({ sheet }: { sheet: HrImportSheetSummary }) {
  return (
    <ScrollBox label={`First rows of ${sheet.name}`}>
      <table className="w-max min-w-full text-[13px]">
        <caption className="border-b bg-muted/30 px-3 py-2 text-left font-medium">
          {`${sheet.name} · ${plural(sheet.rowCount, "row", "rows")}`}
        </caption>
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            {sheet.headers.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
              <th key={i} scope="col" className={TH}>
                {h || "—"}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {sheet.sample.slice(0, 5).map((row, r) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: sample rows are positional
            <tr key={r}>
              {sheet.headers.map((_, c) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                <td key={c} className={cn(TD, "max-w-56 truncate")} title={row[c] ?? ""}>
                  {row[c] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollBox>
  );
}

function ProblemList({
  errors,
  total,
  testId,
}: {
  errors: readonly HrImportError[];
  total: number;
  testId?: string;
}) {
  if (errors.length === 0) return null;
  return (
    <div className="grid gap-1.5" data-testid={testId}>
      <ul className="grid list-disc gap-1 pl-5 text-sm">
        {errors.map((e, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the API sorts errors; two may read the same
          <li key={i}>{rowErrorText(e)}</li>
        ))}
      </ul>
      {total > errors.length ? (
        <p className="text-[13px] text-muted-foreground">{`…and ${total - errors.length} more.`}</p>
      ) : null}
    </div>
  );
}

export function MapColumnsView({
  sheets,
  draft,
  check,
  onChange,
  onCheck,
  onNext,
  onBack,
  templates,
  discard,
}: {
  sheets: readonly HrImportSheetSummary[];
  draft: MappingDraft;
  check: CheckState | null;
  onChange: (draft: MappingDraft) => void;
  onCheck: () => void;
  onNext: () => void;
  onBack: () => void;
  /** Saved mappings (Task 3): rendered above the roles. */
  templates?: ReactNode;
  discard?: ReactNode;
}) {
  const headersOf = (name: string | null) => sheets.find((s) => s.name === name)?.headers ?? [];
  const blocker = mapColumnsBlocker(draft, check);
  const canCheck = draftToMapping(draft) !== null && !check?.busy;
  const setPeople = (patch: Partial<MappingDraft["people"]>) =>
    onChange({ ...draft, people: { ...draft.people, ...patch } });
  const setMonthly = (patch: Partial<MappingDraft["monthly"]>) =>
    onChange({ ...draft, monthly: { ...draft.monthly, ...patch } });

  return (
    <StepCard
      step={1}
      testId="hr-import-map"
      back={<BackButton onClick={onBack} />}
      extra={discard}
      hint={blocker}
      primary={
        <PrimaryButton onClick={onNext} disabled={blocker !== null} hinted={blocker !== null}>
          Next
        </PrimaryButton>
      }
    >
      <p className="text-sm">
        Tell HR which column holds what. Pick the sheets you want to import; leave a field as “Not in this
        file” when the workbook doesn't have it.
      </p>
      {templates}

      <div className="grid gap-3">
        {sheets.map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: sheet names are not guaranteed unique
          <SamplesTable key={i} sheet={s} />
        ))}
      </div>

      <fieldset className="grid min-w-0 gap-3 rounded-lg border p-3 sm:p-4">
        <legend className="px-1 font-medium text-sm">People sheet (one row per person)</legend>
        <SheetSelect
          id="hr-import-people-sheet"
          none="No people sheet"
          sheets={sheets}
          value={draft.people.sheet}
          onChange={(sheet) => setPeople({ sheet, fields: {} })}
        />
        {draft.people.sheet !== null ? (
          <>
            <p className="text-[13px] text-muted-foreground">Name is required; the rest is optional.</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {PEOPLE_FIELDS.map((f) => (
                <FieldSelect
                  key={f.key}
                  id={`hr-import-people-${f.key}`}
                  label={f.label}
                  headers={headersOf(draft.people.sheet)}
                  pick={draft.people.fields[f.key]}
                  required={f.required}
                  onPick={(pick) => setPeople({ fields: defined({ ...draft.people.fields, [f.key]: pick }) })}
                />
              ))}
            </div>
          </>
        ) : null}
      </fieldset>

      <fieldset className="grid min-w-0 gap-3 rounded-lg border p-3 sm:p-4">
        <legend className="px-1 font-medium text-sm">
          Monthly sheet (one row per person, month and concept)
        </legend>
        <SheetSelect
          id="hr-import-monthly-sheet"
          none="No monthly sheet"
          sheets={sheets}
          value={draft.monthly.sheet}
          onChange={(sheet) => setMonthly({ sheet, fields: {} })}
        />
        {draft.monthly.sheet !== null ? (
          <>
            <p className="text-[13px] text-muted-foreground">
              Person, Month, Concept and Amount are required; Currency is optional.
            </p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {MONTHLY_FIELDS.map((f) => {
                const column = draft.monthly.fields[f.key];
                return (
                  <FieldSelect
                    key={f.key}
                    id={`hr-import-monthly-${f.key}`}
                    label={f.label}
                    headers={headersOf(draft.monthly.sheet)}
                    pick={column === undefined ? undefined : { column }}
                    required={f.required}
                    onPick={(pick) =>
                      setMonthly({
                        fields: defined({
                          ...draft.monthly.fields,
                          [f.key]: pick && "column" in pick ? pick.column : undefined,
                        }),
                      })
                    }
                  />
                );
              })}
            </div>
          </>
        ) : null}
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-2">
          <Label htmlFor="hr-import-decimal">Decimal separator</Label>
          <select
            id="hr-import-decimal"
            className={NATIVE_SELECT}
            value={draft.decimalSeparator}
            aria-describedby="hr-import-decimal-hint"
            onChange={(e) => onChange({ ...draft, decimalSeparator: e.target.value === "," ? "," : "." })}
          >
            <option value=".">Point: 1,240.50</option>
            <option value=",">Comma: 1.240,50</option>
          </select>
          <p id="hr-import-decimal-hint" className="text-[13px] text-muted-foreground">
            Choose comma only when amounts are typed as text like 1.240,50.
          </p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor="hr-import-currency">Default currency</Label>
          <select
            id="hr-import-currency"
            className={NATIVE_SELECT}
            value={draft.defaultCurrency ?? NOT_IN_FILE}
            aria-describedby="hr-import-currency-hint"
            onChange={(e) =>
              onChange({
                ...draft,
                defaultCurrency: e.target.value === NOT_IN_FILE ? null : (e.target.value as HrCurrency),
              })
            }
          >
            <option value={NOT_IN_FILE}>None</option>
            {(Object.keys(HR_CURRENCIES) as HrCurrency[]).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <p id="hr-import-currency-hint" className="text-[13px] text-muted-foreground">
            Used for rows without a currency.
          </p>
        </div>
      </div>

      <div className="grid gap-3 border-t pt-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="font-medium text-sm">Concepts</h3>
            <p className="text-[13px] text-muted-foreground">
              Check the columns to list every concept in the monthly sheet, then say what each one is.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            className={cn(TOUCH, "max-sm:w-full")}
            onClick={onCheck}
            disabled={!canCheck}
          >
            {check?.busy ? <Spinner /> : null}
            Check columns
          </Button>
        </div>
        {check?.error ? <Notice tone="error">{check.error}</Notice> : null}
        {check && !check.fresh ? <Notice tone="info">Columns changed. Check columns again.</Notice> : null}
        {check && check.errors.length > 0 ? (
          <Notice tone="error">
            <ProblemList errors={check.errors} total={check.errors.length} />
          </Notice>
        ) : null}
        {check && check.concepts.length > 0 ? (
          <ul className="grid divide-y rounded-lg border" data-testid="hr-import-concepts">
            {check.concepts.map((c, i) => {
              const kind = conceptKindOf(draft, c.value);
              const id = `hr-import-concept-${i}`;
              return (
                <li key={c.value} className="grid gap-2 px-3 py-2.5 sm:grid-cols-[1fr_14rem] sm:items-center">
                  <Label htmlFor={id} className="min-w-0 flex-wrap leading-snug">
                    <span className="break-words">{c.value}</span>
                    <span className="font-normal text-muted-foreground">{plural(c.rows, "row", "rows")}</span>
                  </Label>
                  <select
                    id={id}
                    className={NATIVE_SELECT}
                    value={kind ?? NOT_IN_FILE}
                    aria-invalid={kind === null ? true : undefined}
                    onChange={(e) =>
                      onChange(
                        withConceptKind(
                          draft,
                          c.value,
                          e.target.value === NOT_IN_FILE ? null : (e.target.value as HrImportConceptKind),
                        ),
                      )
                    }
                  >
                    <option value={NOT_IN_FILE}>Choose</option>
                    {CONCEPT_KINDS.map((k) => (
                      <option key={k.kind} value={k.kind}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </li>
              );
            })}
          </ul>
        ) : check && !check.busy && check.fresh && check.errors.length === 0 && !check.error ? (
          <p className="text-[13px] text-muted-foreground">No concepts to choose.</p>
        ) : null}
      </div>
    </StepCard>
  );
}

// ── Templates ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Saved mappings (D-25): the one the API suggests for this file is offered by name and applied only on a tap; any other
 * can be used from a list; the current choices can be saved under a name; deleting asks first, inline.
 */
export function TemplatesView({
  templates,
  suggested,
  selectedId,
  name,
  canSave,
  saving,
  error,
  savedLine,
  confirmDeleteId,
  onSelect,
  onApply,
  onDismiss,
  onName,
  onSave,
  onAskDelete,
  onCancelDelete,
  onDelete,
}: {
  templates: readonly HrImportTemplate[];
  suggested: HrImportTemplate | null;
  selectedId: string | null;
  name: string;
  /** The current choices make a complete mapping. */
  canSave: boolean;
  saving: boolean;
  error: string | null;
  savedLine: string | null;
  confirmDeleteId: string | null;
  onSelect: (id: string | null) => void;
  onApply: (template: HrImportTemplate) => void;
  onDismiss: () => void;
  onName: (name: string) => void;
  onSave: () => void;
  onAskDelete: (id: string) => void;
  onCancelDelete: () => void;
  onDelete: (id: string) => void;
}) {
  const selected = templates.find((t) => t.id === selectedId) ?? null;
  return (
    <div className="grid min-w-0 gap-3 rounded-lg border p-3 sm:p-4" data-testid="hr-import-templates">
      {suggested ? (
        <Notice tone="info" testId="hr-import-suggested">
          <p>{`Use the saved mapping “${suggested.name}”?`}</p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <Button type="button" size="sm" className={TOUCH} onClick={() => onApply(suggested)}>
              Apply
            </Button>
            <Button type="button" size="sm" variant="outline" className={TOUCH} onClick={onDismiss}>
              Not now
            </Button>
          </div>
        </Notice>
      ) : null}
      <h3 className="font-medium text-sm">Saved mappings</h3>
      {templates.length > 0 ? (
        <>
          <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="hr-import-template">Use a template</Label>
              <select
                id="hr-import-template"
                className={NATIVE_SELECT}
                value={selectedId ?? ""}
                onChange={(e) => onSelect(e.target.value === "" ? null : e.target.value)}
              >
                <option value="">Choose a template</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
            <Button
              type="button"
              variant="outline"
              className={TOUCH}
              disabled={selected === null}
              onClick={() => selected && onApply(selected)}
            >
              Use template
            </Button>
          </div>
          <ul className="grid divide-y rounded-md border text-sm">
            {templates.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                {confirmDeleteId === t.id ? (
                  <>
                    <span className="min-w-0 break-words">{`Delete “${t.name}”?`}</span>
                    <span className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        className={TOUCH}
                        onClick={() => onDelete(t.id)}
                      >
                        Delete
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={TOUCH}
                        onClick={onCancelDelete}
                      >
                        Keep
                      </Button>
                    </span>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 break-words">{t.name}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={cn(TOUCH, "text-destructive hover:text-destructive")}
                      onClick={() => onAskDelete(t.id)}
                    >
                      Delete<span className="sr-only">{` ${t.name}`}</span>
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-[13px] text-muted-foreground">No saved mappings yet.</p>
      )}
      <div className="grid gap-2 border-t pt-3">
        <p className="font-medium text-sm">Save these choices as a template</p>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
          <div className="grid min-w-0 gap-2">
            <Label htmlFor="hr-import-template-name">Template name</Label>
            <Input
              id="hr-import-template-name"
              value={name}
              maxLength={60}
              autoComplete="off"
              placeholder="For example: Old payroll"
              onChange={(e) => onName(e.target.value)}
              className={TOUCH}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            className={TOUCH}
            disabled={!canSave || name.trim() === "" || saving}
            onClick={onSave}
          >
            {saving ? <Spinner /> : null}
            Save template
          </Button>
        </div>
        {!canSave ? (
          <p className="text-[13px] text-muted-foreground">Choose a sheet and its required columns first.</p>
        ) : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        {savedLine ? <Notice tone="ok">{savedLine}</Notice> : null}
      </div>
    </div>
  );
}

// ── People ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** "Choose who 1 name is" / "Choose who 3 names are". */
export function chooseHint(n: number): string {
  return n === 1 ? "Choose who 1 name is" : `Choose who ${n} names are`;
}

/** "Lina Sol · started 3 Mar 2025", "Lina Sol · left". */
function candidateLabel(c: HrImportUnresolved["candidates"][number]): string {
  const parts = [c.displayName];
  if (c.status === "left") parts.push("left");
  else if (c.startDate) parts.push(`started ${dateLabel(c.startDate)}`);
  return parts.join(" · ");
}

const RADIO =
  "size-5 shrink-0 accent-primary outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:size-4";
const RADIO_ROW =
  "flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 text-sm hover:bg-muted/40 has-[:checked]:bg-primary/5 sm:min-h-9";

function sameChoice(a: HrImportResolution | undefined, b: HrImportResolution): boolean {
  if (a === undefined || a.action !== b.action) return false;
  return a.action === "create" || (b.action === "existing" && a.personId === b.personId);
}

/**
 * People (PD-12): every name the API listed, with "Create a new person" and each person already in HR with that name.
 * Nothing is pre-selected: a suggestion is only a label next to its candidate. Choices are keyed by the API's name key.
 */
export function ResolveNamesView({
  names,
  choices,
  busy,
  error,
  onChoose,
  onNext,
  onBack,
  discard,
}: {
  names: readonly HrImportUnresolved[];
  choices: Readonly<Record<string, HrImportResolution>>;
  busy: boolean;
  error: string | null;
  onChoose: (key: string, choice: HrImportResolution) => void;
  onNext: () => void;
  onBack: () => void;
  discard?: ReactNode;
}) {
  const chosen = (key: string) => (Object.hasOwn(choices, key) ? choices[key] : undefined);
  const missing = names.filter((n) => chosen(n.key) === undefined).length;
  const hint = missing > 0 ? chooseHint(missing) : null;
  return (
    <StepCard
      step={2}
      testId="hr-import-people"
      back={<BackButton onClick={onBack} disabled={busy} />}
      extra={discard}
      hint={hint}
      primary={
        <PrimaryButton onClick={onNext} disabled={missing > 0 || busy} busy={busy} hinted={hint !== null}>
          Next
        </PrimaryButton>
      }
    >
      <p className="text-sm">
        Say who each name in the file is: a new person, or someone already in HR. HR never decides this for
        you.
      </p>
      {names.length === 0 ? <p className="text-muted-foreground text-sm">No names to choose.</p> : null}
      <ul className="grid gap-3">
        {names.map((n, i) => {
          const current = chosen(n.key);
          const group = `hr-import-name-${i}`;
          const create: HrImportResolution = { action: "create" };
          return (
            <li key={n.key}>
              <fieldset className="grid min-w-0 gap-1 rounded-lg border p-3">
                <legend className="px-1 font-medium text-sm">{n.displayName}</legend>
                <label htmlFor={`${group}-create`} className={RADIO_ROW}>
                  <input
                    id={`${group}-create`}
                    type="radio"
                    name={group}
                    className={RADIO}
                    checked={sameChoice(current, create)}
                    onChange={() => onChoose(n.key, create)}
                  />
                  Create a new person
                </label>
                {n.candidates.map((c, j) => {
                  const choice: HrImportResolution = { action: "existing", personId: c.personId };
                  return (
                    <label key={c.personId} htmlFor={`${group}-${j}`} className={RADIO_ROW}>
                      <input
                        id={`${group}-${j}`}
                        type="radio"
                        name={group}
                        className={RADIO}
                        checked={sameChoice(current, choice)}
                        onChange={() => onChoose(n.key, choice)}
                      />
                      <span className="min-w-0 break-words">{candidateLabel(c)}</span>
                      {n.suggestion === c.personId ? (
                        <span className="rounded-full border px-2 py-0.5 text-muted-foreground text-xs">
                          {`Looks like ${c.displayName} in HR`}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </fieldset>
            </li>
          );
        })}
      </ul>
      {error ? <Notice tone="error">{error}</Notice> : null}
    </StepCard>
  );
}

// ── Preview ────────────────────────────────────────────────────────────────────────────────────────────────────────

const ERROR_LINES: Record<HrImportErrorCode, string> = {
  sheet_missing: "A chosen sheet isn't in the file.",
  sheet_ambiguous: "Two sheets have the chosen name.",
  column_missing: "A chosen column isn't in that sheet.",
  column_ambiguous: "Two columns have the chosen header.",
  group_unknown: "No group in HR has this name.",
  route_unknown: "No pay route in HR has this name.",
  too_many_rows: `The sheet has more than ${HR_IMPORT_LIMITS.rowsPerSheet.toLocaleString("en-US")} rows.`,
  too_many_columns: `The sheet has more than ${HR_IMPORT_LIMITS.columns} columns.`,
  too_many_people: `The file has more than ${HR_IMPORT_LIMITS.people} people.`,
  too_many_periods: `The file has more than ${HR_IMPORT_LIMITS.periods} months.`,
  too_many_concepts: `The file has more than ${HR_IMPORT_LIMITS.concepts} concepts.`,
  cell_invalid: "A cell is too long or can't be read.",
  name_missing: "The name is empty.",
  name_invalid: "The name can't be used.",
  person_duplicate: "This person is on more than one row.",
  person_unknown: "A person you chose is no longer in HR. Choose again.",
  start_missing: "The start date is empty.",
  date_missing: "The date is empty.",
  date_invalid: "The date isn't a date.",
  dates_out_of_order: "The end date is before the start date.",
  period_missing: "The month is empty.",
  period_invalid: "The month isn't a month (for example 2019-04).",
  concept_missing: "The concept is empty.",
  concept_unmapped: "The concept has no kind chosen.",
  amount_missing: "The amount is empty.",
  amount_invalid: "The amount isn't a number with the chosen decimal separator.",
  amount_precision: "The amount has more decimals than its currency allows.",
  amount_too_large: "The amount is too large.",
  amount_unexpected: "A person paid by invoice can't have an amount here.",
  currency_missing: "There is no currency, and no default currency is chosen.",
  currency_invalid: "The currency isn't one HR pays in.",
  basis_invalid: "The basis isn't monthly, daily, hourly, per unit or invoice.",
  preview_failed: "The preview couldn't be made. Check the columns and try again.",
};

/** "Sheet 2, row 14: The amount isn't a number…" (sheet = position, row = spreadsheet row, header = row 1). */
export function rowErrorText(e: HrImportError): string {
  const line = ERROR_LINES[e.code];
  if (e.sheet !== null && e.row !== null) return `Sheet ${e.sheet}, row ${e.row}: ${line}`;
  if (e.sheet !== null) return `Sheet ${e.sheet}: ${line}`;
  if (e.row !== null) return `Row ${e.row}: ${line}`;
  return line;
}

const SKIP_LINES: Record<HrImportSkipReason, string> = {
  period_not_past: "not over yet, so it isn't imported.",
  period_exists: "already in HR, so it stays as it is.",
};

/** "Apr 2019". */
export function shortPeriod(period: string): string {
  const [name = "", year = ""] = periodLabel(period).split(" ");
  return year ? `${name.slice(0, 3)} ${year}` : period;
}

function monthsPhrase(periods: readonly HrImportPeriod[]): string {
  const names = periods.map((p) => shortPeriod(p.period));
  if (names.length <= 6) return names.join(", ");
  return `${names[0]} to ${names.at(-1)}`;
}

function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "nothing";
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * The Confirm question: "Import 1 new person, 1 terms row and 1 past month (Apr 2019) with 2 lines? Imported months
 * are closed and can't be rebuilt." Counts only from the preview the API answered.
 */
export function confirmQuestion(preview: HrImportPreview): string {
  const c = preview.counts;
  const imported = preview.periods.filter((p) => p.status === "import");
  const parts: string[] = [];
  if (c.create > 0) parts.push(plural(c.create, "new person", "new people"));
  if (c.matched > 0) parts.push(`history for ${plural(c.matched, "person", "people")} already in HR`);
  if (c.terms > 0) parts.push(plural(c.terms, "terms row", "terms rows"));
  if (imported.length > 0) {
    parts.push(
      `${plural(imported.length, "past month", "past months")} (${monthsPhrase(imported)}) with ${plural(c.lines, "line", "lines")}`,
    );
  }
  const tail = imported.length > 0 ? " Imported months are closed and can't be rebuilt." : "";
  return `Import ${joinWords(parts)}?${tail}`;
}

/** "Imported. 1 person, 1 month, 2 lines." */
export function appliedLine(applied: HrImportApplied): string {
  return `Imported. ${plural(applied.people, "person", "people")}, ${plural(applied.periods, "month", "months")}, ${plural(applied.lines, "line", "lines")}.`;
}

/** Something to write: people, terms or months (else the API answers `nothing_to_import`). */
export function hasSomethingToImport(preview: HrImportPreview): boolean {
  const c = preview.counts;
  return c.create + c.matched + c.terms + c.periods > 0;
}

/** What Confirm answered: written, or refused in words (with a new preview offered when that helps). */
export type ApplyOutcome =
  | { kind: "applied"; applied: HrImportApplied; period: string | null }
  | { kind: "refused"; line: string; canRepreview: boolean };

function PeriodTable({ period, names }: { period: HrImportPeriod; names: ReadonlyMap<string, string> }) {
  return (
    <ScrollBox label={`${periodLabel(period.period)} lines`}>
      <table className="w-max min-w-full text-[13px]" data-testid="hr-import-period">
        <caption className="border-b bg-muted/30 px-3 py-2 text-left font-medium">
          {`${periodLabel(period.period)} · ${plural(period.lines.length, "line", "lines")}`}
        </caption>
        <thead className="border-b text-muted-foreground text-xs">
          <tr>
            <th scope="col" className={TH}>
              Person
            </th>
            <th scope="col" className={TH}>
              Kind
            </th>
            <th scope="col" className={TH}>
              Concept
            </th>
            <th scope="col" className={cn(TH, "text-right")}>
              Amount
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {period.lines.map((l, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are sorted by the API and may repeat
            <tr key={i}>
              <th scope="row" className={cn(TD, "font-normal")}>
                {names.get(l.personKey) ?? l.personKey}
              </th>
              <td className={TD}>{KIND_LABEL.get(l.kind) ?? l.kind}</td>
              <td className={cn(TD, "max-w-56 truncate")} title={l.concept}>
                {l.concept}
              </td>
              <td className={cn(TD, "text-right tabular-nums")}>{formatMinor(l.amountMinor, l.currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t font-medium">
          <tr>
            <th scope="row" colSpan={3} className={cn(TD, "text-left")}>
              Total
            </th>
            <td className={cn(TD, "text-right tabular-nums")}>
              {totalsParts(period.totals).join(" · ") || "—"}
            </td>
          </tr>
        </tfoot>
      </table>
    </ScrollBox>
  );
}

export function PreviewView({
  result,
  applying,
  outcome,
  onConfirm,
  onBack,
  onRepreview,
  repreviewing,
  discard,
}: {
  result: HrImportPreviewResult;
  applying: boolean;
  outcome: ApplyOutcome | null;
  onConfirm: () => void;
  onBack: () => void;
  onRepreview: () => void;
  repreviewing?: boolean;
  discard?: ReactNode;
}) {
  const { preview, explanation } = result;
  const c = preview.counts;
  const names = new Map<string, string>([
    ...preview.people.create.map((p) => [p.key, p.displayName] as const),
    ...preview.people.matched.map((p) => [p.key, p.displayName] as const),
    ...preview.people.unresolved.map((p) => [p.key, p.displayName] as const),
  ]);
  const imported = preview.periods.filter((p) => p.status === "import");
  const skipped = preview.periods.filter((p) => p.status === "skipped");
  const applied = outcome?.kind === "applied" ? outcome : null;
  const blocker =
    c.unresolved > 0
      ? `${plural(c.unresolved, "name still needs", "names still need")} a choice. Go back to People.`
      : !hasSomethingToImport(preview)
        ? "There is nothing to import in this preview."
        : null;
  const counts: [string, number][] = [
    ["New people", c.create],
    ["People already in HR", c.matched],
    ...(c.unresolved > 0 ? ([["Waiting for your choice", c.unresolved]] as [string, number][]) : []),
    ["Terms rows", c.terms],
    ["Past months", c.periods],
    ["Lines", c.lines],
    ["Skipped months", c.skippedPeriods],
    ["Rows with problems", c.errors],
  ];

  return (
    <StepCard
      step={3}
      testId="hr-import-preview"
      back={applied ? undefined : <BackButton onClick={onBack} disabled={applying} />}
      extra={applied ? undefined : discard}
      hint={applied ? null : blocker}
      primary={
        applied ? undefined : (
          <PrimaryButton
            onClick={onConfirm}
            disabled={blocker !== null || applying}
            busy={applying}
            hinted={blocker !== null}
          >
            Confirm import
          </PrimaryButton>
        )
      }
    >
      <figure className="grid gap-1.5 rounded-lg border-primary/60 border-l-4 bg-muted/30 px-4 py-3">
        <figcaption className="font-medium text-[13px] text-muted-foreground">The HR agent says</figcaption>
        <blockquote className="whitespace-pre-line text-sm leading-relaxed">{explanation}</blockquote>
      </figure>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4" data-testid="hr-import-counts">
        {counts.map(([label, n]) => (
          <div key={label} className="grid gap-0.5 rounded-lg border px-3 py-2">
            <dt className="text-[13px] text-muted-foreground">{label}</dt>
            <dd className="font-semibold tabular-nums">{n}</dd>
          </div>
        ))}
      </dl>

      {applied ? (
        <Notice tone="ok" testId="hr-import-applied">
          <p className="font-medium">{appliedLine(applied.applied)}</p>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
            <Link
              href="/hr/people"
              className="inline-flex min-h-11 items-center underline underline-offset-4 sm:min-h-0"
            >
              Open People
            </Link>
            {applied.period ? (
              <Link
                href={`/hr/month?period=${applied.period}`}
                className="inline-flex min-h-11 items-center underline underline-offset-4 sm:min-h-0"
              >
                {`Open ${periodLabel(applied.period)}`}
              </Link>
            ) : null}
          </p>
        </Notice>
      ) : null}
      {outcome?.kind === "refused" ? (
        <Notice tone="error" testId="hr-import-refused">
          <p>{outcome.line}</p>
          {outcome.canRepreview ? (
            <Button
              type="button"
              variant="outline"
              className={cn(TOUCH, "mt-2 max-sm:w-full")}
              onClick={onRepreview}
              disabled={repreviewing}
            >
              {repreviewing ? <Spinner /> : null}
              Make a new preview
            </Button>
          ) : null}
        </Notice>
      ) : null}

      {imported.length > 0 ? (
        <div className="grid gap-3">
          <h3 className="font-medium text-sm">Past months to import</h3>
          {imported.map((p) => (
            <PeriodTable key={p.period} period={p} names={names} />
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">No past months to import.</p>
      )}

      {skipped.length > 0 ? (
        <div className="grid gap-1.5">
          <h3 className="font-medium text-sm">Months left out</h3>
          <ul className="grid list-disc gap-1 pl-5 text-sm">
            {skipped.map((p) => (
              <li
                key={p.period}
              >{`${periodLabel(p.period)}: ${p.reason ? SKIP_LINES[p.reason] : "left out."}`}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview.errors.length > 0 ? (
        <div className="grid gap-1.5">
          <h3 className="font-medium text-sm">Rows that won't be imported</h3>
          <ProblemList errors={preview.errors} total={c.errors} testId="hr-import-errors" />
        </div>
      ) : null}
    </StepCard>
  );
}
