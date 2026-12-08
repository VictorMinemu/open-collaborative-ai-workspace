"use client";

import {
  addMonthsClamped,
  formatMinor,
  formatMinorPlain,
  HR_CURRENCIES,
  type HrAbsenceKind,
  type HrCurrency,
  type HrInputsPut,
  type HrMonthlyInputs,
  type HrMonthStatus,
  type HrMonthSummary,
  type HrQuantityEntry,
  parseAmountMinor,
  periodBounds,
  periodOf,
  QuantityString,
} from "@ocw/contracts";
import { FileText, Plus, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { dateLabel, periodLabel } from "@/lib/hr-format";
import { useHrInputs, useHrMonths, usePutHrInputs } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";
import { HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";

export const INPUTS_CLOSED_LINE = "This month is confirmed. Changes go to next month as an adjustment.";

/** Which inputs a person needs: their terms' basis (or an invoice route, D-06). */
export type InputsKind = "daily" | "hourly" | "per_unit" | "invoice";

const CLOSED: ReadonlySet<HrMonthStatus> = new Set(["confirmed", "paying", "closed"]);
const OPEN: ReadonlySet<HrMonthStatus> = new Set(["draft", "proposed"]);
const ABSENCE_KINDS: readonly HrAbsenceKind[] = ["vacation", "holiday", "sick", "personal", "unpaid"];
const ABSENCE_LABEL: Record<HrAbsenceKind, string> = {
  vacation: "Vacation",
  holiday: "Holiday",
  sick: "Sick",
  personal: "Personal",
  unpaid: "Unpaid",
};
const CURRENCIES = Object.keys(HR_CURRENCIES) as HrCurrency[];

export interface InputsPeriod {
  period: string;
  label: string;
  closed: boolean;
}

/** Built months plus this calendar month and the previous one, newest first; confirmed ones are marked. */
export function inputsPeriods(months: readonly HrMonthSummary[], today: string): InputsPeriod[] {
  const status = new Map(months.map((m) => [m.period, m.status]));
  const all = new Set([...status.keys(), periodOf(today), periodOf(addMonthsClamped(today, -1))]);
  return [...all]
    .sort((a, b) => (a < b ? 1 : -1))
    .map((period) => {
      const s = status.get(period);
      const closed = s !== undefined && CLOSED.has(s);
      return { period, label: closed ? `${periodLabel(period)} · Confirmed` : periodLabel(period), closed };
    });
}

/** The open month (the newest one not confirmed yet), else this calendar month. */
export function defaultInputsPeriod(months: readonly HrMonthSummary[], today: string): string {
  const open = months.filter((m) => OPEN.has(m.status)).sort((a, b) => (a.period < b.period ? 1 : -1));
  return open[0]?.period ?? periodOf(today);
}

export interface EntryDraft {
  from: string;
  to: string;
  quantity: string;
  km: string;
}

export interface InputsDraft {
  days: EntryDraft[];
  hours: EntryDraft[];
  units: EntryDraft[];
  absences: { date: string; kind: HrAbsenceKind }[];
  missedDays: string;
  invoice: { amount: string; currency: HrCurrency; note: string; attachmentId: string | null };
}

const entryDraft = (e: HrQuantityEntry): EntryDraft => ({
  from: e.from,
  to: e.to,
  quantity: e.quantity,
  km: e.km ?? "",
});

/** The loaded inputs as editable text (an invoice amount without grouping, e.g. "1234.56"). */
export function draftOfInputs(inputs: HrMonthlyInputs, currency: HrCurrency): InputsDraft {
  return {
    days: inputs.days.map(entryDraft),
    hours: inputs.hours.map(entryDraft),
    units: inputs.units.map(entryDraft),
    absences: inputs.absences.map((a) => ({ ...a })),
    missedDays: inputs.missedDays ?? "",
    invoice: inputs.invoice
      ? {
          amount: formatMinorPlain(inputs.invoice.amountMinor, inputs.invoice.currency).replaceAll(",", ""),
          currency: inputs.invoice.currency,
          note: inputs.invoice.note,
          attachmentId: inputs.invoice.attachmentId,
        }
      : { amount: "", currency, note: "", attachmentId: null },
  };
}

const SECTION = { daily: "days", hourly: "hours", per_unit: "units" } as const;
const NOUN = { days: "Days", hours: "Hours", units: "Units" } as const;

type Built = { ok: true; body: HrInputsPut } | { ok: false; error: string };

function entries(
  rows: readonly EntryDraft[],
  noun: string,
  period: string,
): { ok: true; list: HrQuantityEntry[] } | { ok: false; error: string } {
  const { first, last } = periodBounds(period);
  const list: HrQuantityEntry[] = [];
  for (const r of rows) {
    if (r.from === "" && r.to === "" && r.quantity.trim() === "" && r.km.trim() === "") continue;
    if (!r.from || !r.to || r.from < first || r.to > last || r.to < r.from) {
      return {
        ok: false,
        error: `Each row needs From and To in ${periodLabel(period)}, with To on or after From.`,
      };
    }
    const quantity = r.quantity.trim();
    if (!QuantityString.safeParse(quantity).success) {
      return { ok: false, error: `${noun} must be a number like 22 or 7.5.` };
    }
    const km = r.km.trim();
    if (km !== "" && !QuantityString.safeParse(km).success) {
      return { ok: false, error: "Km must be a number like 42.5." };
    }
    list.push(km === "" ? { from: r.from, to: r.to, quantity } : { from: r.from, to: r.to, quantity, km });
  }
  return { ok: true, list };
}

/**
 * The `PUT` body (D-22, PD-06): the sections this person's basis shows, validated as strings (contracts'
 * `QuantityString`, `parseAmountMinor`); every other section is sent back exactly as loaded so nothing is lost.
 */
export function inputsBody(d: InputsDraft, kind: InputsKind, loaded: HrMonthlyInputs, period: string): Built {
  const body: HrInputsPut = {
    days: loaded.days,
    hours: loaded.hours,
    units: loaded.units,
    absences: loaded.absences,
    missedDays: loaded.missedDays,
    invoice: loaded.invoice,
  };
  if (kind !== "invoice") {
    const key = SECTION[kind];
    const built = entries(d[key], NOUN[key], period);
    if (!built.ok) return built;
    body[key] = built.list;
  }
  if (kind === "daily") {
    const { first, last } = periodBounds(period);
    const absences = d.absences.filter((a) => a.date !== "");
    if (absences.some((a) => a.date < first || a.date > last)) {
      return { ok: false, error: `Every absence must fall in ${periodLabel(period)}.` };
    }
    if (new Set(absences.map((a) => a.date)).size !== absences.length) {
      return { ok: false, error: "One absence per day." };
    }
    body.absences = absences.map((a) => ({ date: a.date, kind: a.kind }));
    const missed = d.missedDays.trim();
    if (missed !== "" && !QuantityString.safeParse(missed).success) {
      return { ok: false, error: "Missed days must be a number like 1 or 0.5." };
    }
    body.missedDays = missed === "" ? null : missed;
  }
  if (kind === "invoice") {
    const amount = d.invoice.amount.trim();
    if (amount === "") {
      body.invoice = null;
    } else {
      let minor = 0;
      try {
        minor = parseAmountMinor(amount, d.invoice.currency);
      } catch {
        minor = 0;
      }
      if (minor <= 0) {
        const example = HR_CURRENCIES[d.invoice.currency] === 0 ? "1240" : "1240.00";
        return { ok: false, error: `Amount must be an amount like ${example} ${d.invoice.currency}.` };
      }
      body.invoice = {
        amountMinor: minor,
        currency: d.invoice.currency,
        attachmentId: d.invoice.attachmentId,
        note: d.invoice.note.trim(),
      };
    }
  }
  return { ok: true, body };
}

/** A refusal in the panel's words: a confirmed month (409 `month_closed`) gets the adjustment sentence. */
export function inputsErrorText(err: unknown): string {
  return isApiError(err) && err.code === "month_closed" ? INPUTS_CLOSED_LINE : errorMessage(err);
}

const attachmentHref = (id: string) => `/api/v1/attachments/${id}/download`;

function InvoiceFileLink({ attachmentId }: { attachmentId: string }) {
  return (
    <a
      href={attachmentHref(attachmentId)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-11 w-fit items-center gap-2 rounded-md text-primary text-sm underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:min-h-0"
    >
      <FileText aria-hidden className="size-4" />
      Invoice file
    </a>
  );
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-11 text-muted-foreground max-sm:col-span-2 max-sm:w-full sm:size-9"
      onClick={onClick}
    >
      <Trash2 />
      <span className="sm:sr-only max-sm:text-sm">{label}</span>
    </Button>
  );
}

function SmallField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1">
      <label htmlFor={id} className="font-medium text-muted-foreground text-xs">
        {label}
      </label>
      {children}
    </div>
  );
}

function EntryRows({
  section,
  rows,
  period,
  withKm,
  onChange,
}: {
  section: "days" | "hours" | "units";
  rows: readonly EntryDraft[];
  period: string;
  withKm: boolean;
  onChange: (rows: EntryDraft[]) => void;
}) {
  const { first, last } = periodBounds(period);
  const set = (i: number, p: Partial<EntryDraft>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const noun = NOUN[section];
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-1 font-medium text-sm">{noun} worked</legend>
      {rows.length === 0 ? <p className="text-muted-foreground text-sm">No rows yet.</p> : null}
      {rows.map((r, i) => {
        const id = `hr-in-${section}-${i}`;
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own; order is the identity
            key={i}
            className={cn(
              "grid grid-cols-2 items-end gap-2 rounded-lg border p-2 sm:border-0 sm:p-0",
              withKm ? "sm:grid-cols-[1fr_1fr_6rem_6rem_auto]" : "sm:grid-cols-[1fr_1fr_7rem_auto]",
            )}
          >
            <SmallField id={`${id}-from`} label="From">
              <Input
                id={`${id}-from`}
                type="date"
                min={first}
                max={last}
                value={r.from}
                onChange={(e) => set(i, { from: e.target.value })}
                className={TOUCH}
              />
            </SmallField>
            <SmallField id={`${id}-to`} label="To">
              <Input
                id={`${id}-to`}
                type="date"
                min={first}
                max={last}
                value={r.to}
                onChange={(e) => set(i, { to: e.target.value })}
                className={TOUCH}
              />
            </SmallField>
            <SmallField id={`${id}-quantity`} label={noun}>
              <Input
                id={`${id}-quantity`}
                inputMode="decimal"
                autoComplete="off"
                value={r.quantity}
                onChange={(e) => set(i, { quantity: e.target.value })}
                className={cn(TOUCH, "tabular-nums")}
              />
            </SmallField>
            {withKm ? (
              <SmallField id={`${id}-km`} label="Km">
                <Input
                  id={`${id}-km`}
                  inputMode="decimal"
                  autoComplete="off"
                  value={r.km}
                  onChange={(e) => set(i, { km: e.target.value })}
                  className={cn(TOUCH, "tabular-nums")}
                />
              </SmallField>
            ) : null}
            <RemoveButton
              label={`Remove row ${i + 1}`}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            />
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        className={cn(TOUCH, "w-full sm:w-fit")}
        onClick={() => onChange([...rows, { from: first, to: last, quantity: "", km: "" }])}
      >
        <Plus />
        Add row
      </Button>
    </fieldset>
  );
}

function AbsenceRows({
  rows,
  period,
  onChange,
}: {
  rows: InputsDraft["absences"];
  period: string;
  onChange: (rows: InputsDraft["absences"]) => void;
}) {
  const { first, last } = periodBounds(period);
  const set = (i: number, p: Partial<InputsDraft["absences"][number]>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-1 font-medium text-sm">Absences</legend>
      {rows.length === 0 ? <p className="text-muted-foreground text-sm">No absences.</p> : null}
      {rows.map((r, i) => {
        const id = `hr-in-absence-${i}`;
        return (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own; order is the identity
            key={i}
            className="grid grid-cols-2 items-end gap-2 rounded-lg border p-2 sm:grid-cols-[1fr_1fr_auto] sm:border-0 sm:p-0"
          >
            <SmallField id={`${id}-date`} label="Date">
              <Input
                id={`${id}-date`}
                type="date"
                min={first}
                max={last}
                value={r.date}
                onChange={(e) => set(i, { date: e.target.value })}
                className={TOUCH}
              />
            </SmallField>
            <SmallField id={`${id}-kind`} label="Kind">
              <select
                id={`${id}-kind`}
                value={r.kind}
                onChange={(e) => set(i, { kind: e.target.value as HrAbsenceKind })}
                className={NATIVE_SELECT}
              >
                {ABSENCE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {ABSENCE_LABEL[k]}
                  </option>
                ))}
              </select>
            </SmallField>
            <RemoveButton
              label={`Remove absence ${i + 1}`}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            />
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        className={cn(TOUCH, "w-full sm:w-fit")}
        onClick={() => onChange([...rows, { date: "", kind: "vacation" }])}
      >
        <Plus />
        Add absence
      </Button>
    </fieldset>
  );
}

const UNIT_WORD = { days: ["day", "days"], hours: ["hour", "hours"], units: ["unit", "units"] } as const;

function ReadOnlyInputs({ kind, inputs }: { kind: InputsKind; inputs: HrMonthlyInputs }) {
  const lines: string[] = [];
  if (kind !== "invoice") {
    const key = SECTION[kind];
    for (const e of inputs[key]) {
      const word = UNIT_WORD[key][e.quantity === "1" ? 0 : 1];
      lines.push(
        `${dateLabel(e.from)} – ${dateLabel(e.to)}: ${e.quantity} ${word}${e.km ? `, ${e.km} km` : ""}`,
      );
    }
  }
  if (kind === "daily") {
    for (const a of inputs.absences) lines.push(`${dateLabel(a.date)}: ${ABSENCE_LABEL[a.kind]}`);
    if (inputs.missedDays) lines.push(`Missed days: ${inputs.missedDays}`);
  }
  if (kind === "invoice" && inputs.invoice) {
    lines.push(`Invoice: ${formatMinor(inputs.invoice.amountMinor, inputs.invoice.currency)}`);
    if (inputs.invoice.note) lines.push(`Note: ${inputs.invoice.note}`);
  }
  return (
    <div className="grid gap-2" data-testid="hr-inputs-readonly">
      {lines.length === 0 ? (
        <p className="text-muted-foreground text-sm">Nothing was entered for this month.</p>
      ) : (
        <ul className="grid gap-1.5 text-sm tabular-nums">
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      {kind === "invoice" && inputs.invoice?.attachmentId ? (
        <InvoiceFileLink attachmentId={inputs.invoice.attachmentId} />
      ) : null}
    </div>
  );
}

/**
 * Month inputs (07.19 D-06, D-22, PD-06): what the engine needs for a person paid by day, hour, unit or invoice, with
 * labelled fields and one Save. A confirmed month shows the values read-only; changes then go to next month.
 */
export function InputsForm({
  kind,
  period,
  periods,
  loaded,
  currency,
  readOnly,
  saving,
  error,
  onPeriodChange,
  onSave,
}: {
  kind: InputsKind;
  period: string;
  periods: readonly InputsPeriod[];
  loaded: HrMonthlyInputs;
  currency: HrCurrency;
  readOnly: boolean;
  saving: boolean;
  error: string | null;
  onPeriodChange: (period: string) => void;
  onSave: (body: HrInputsPut) => void;
}) {
  const [draft, setDraft] = useState<InputsDraft>(() => draftOfInputs(loaded, currency));
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<InputsDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const setInvoice = (p: Partial<InputsDraft["invoice"]>) => set({ invoice: { ...draft.invoice, ...p } });
  const shown = localError ?? error;
  const options = periods.some((p) => p.period === period)
    ? periods
    : [{ period, label: periodLabel(period), closed: readOnly }, ...periods];

  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        const built = inputsBody(draft, kind, loaded, period);
        if (built.ok) onSave(built.body);
        else setLocalError(built.error);
      }}
    >
      <FormField id="hr-inputs-period" label="Month" className="sm:max-w-xs">
        <select
          id="hr-inputs-period"
          value={period}
          onChange={(e) => onPeriodChange(e.target.value)}
          className={NATIVE_SELECT}
        >
          {options.map((p) => (
            <option key={p.period} value={p.period}>
              {p.label}
            </option>
          ))}
        </select>
      </FormField>
      {readOnly ? (
        <>
          <p className="rounded-lg bg-muted/50 px-3 py-2 text-sm">{INPUTS_CLOSED_LINE}</p>
          <ReadOnlyInputs kind={kind} inputs={loaded} />
        </>
      ) : (
        <>
          {kind === "invoice" ? (
            <div className="grid gap-4">
              <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
                <FormField id="hr-in-invoice-amount" label="Amount">
                  <Input
                    id="hr-in-invoice-amount"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={HR_CURRENCIES[draft.invoice.currency] === 0 ? "1240" : "1240.00"}
                    value={draft.invoice.amount}
                    onChange={(e) => setInvoice({ amount: e.target.value })}
                    className={cn(TOUCH, "tabular-nums")}
                  />
                </FormField>
                <FormField id="hr-in-invoice-currency" label="Currency">
                  <select
                    id="hr-in-invoice-currency"
                    value={draft.invoice.currency}
                    onChange={(e) => setInvoice({ currency: e.target.value as HrCurrency })}
                    className={NATIVE_SELECT}
                  >
                    {CURRENCIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </FormField>
              </div>
              <FormField id="hr-in-invoice-note" label="Note">
                <Input
                  id="hr-in-invoice-note"
                  maxLength={300}
                  value={draft.invoice.note}
                  onChange={(e) => setInvoice({ note: e.target.value })}
                  className={TOUCH}
                />
              </FormField>
              {draft.invoice.attachmentId ? (
                <div className="grid gap-1">
                  <p className="text-muted-foreground text-xs">Proposed by the HR agent from this file:</p>
                  <InvoiceFileLink attachmentId={draft.invoice.attachmentId} />
                </div>
              ) : null}
            </div>
          ) : (
            <EntryRows
              section={SECTION[kind]}
              rows={draft[SECTION[kind]]}
              period={period}
              withKm={kind === "per_unit"}
              onChange={(rows) => set({ [SECTION[kind]]: rows })}
            />
          )}
          {kind === "daily" ? (
            <>
              <AbsenceRows rows={draft.absences} period={period} onChange={(absences) => set({ absences })} />
              <FormField
                id="hr-in-missed"
                label="Missed days"
                hint="Working days not worked and not excused. Deducted only where the group deducts."
                className="sm:max-w-xs"
              >
                <Input
                  id="hr-in-missed"
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                  value={draft.missedDays}
                  onChange={(e) => set({ missedDays: e.target.value })}
                  className={cn(TOUCH, "tabular-nums")}
                />
              </FormField>
            </>
          ) : null}
        </>
      )}
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
        </p>
      ) : null}
      {readOnly ? null : (
        <div className="flex sm:justify-end">
          <Button type="submit" className={cn(TOUCH, "w-full sm:w-auto")} disabled={saving}>
            {saving ? <Spinner /> : null}
            Save inputs
          </Button>
        </div>
      )}
    </form>
  );
}

/** The Inputs tab's container: picks the month (the open one by default), loads, saves with one `PUT`. */
export function InputsPanel({
  personId,
  kind,
  currency,
  today,
}: {
  personId: string;
  kind: InputsKind;
  currency: HrCurrency;
  today: string;
}) {
  const months = useHrMonths();
  const [picked, setPicked] = useState<string | null>(null);
  const period = picked ?? defaultInputsPeriod(months.data ?? [], today);
  const inputs = useHrInputs(personId, period, !months.isPending);
  const put = usePutHrInputs();
  const periods = inputsPeriods(months.data ?? [], today);
  const closed = periods.find((p) => p.period === period)?.closed ?? false;
  const refusedClosed = put.isError && isApiError(put.error) && put.error.code === "month_closed";

  return (
    <HrSection
      title="Inputs"
      description="What the pay run needs for this person's month."
      testId="hr-person-inputs"
    >
      {months.isPending || inputs.isPending ? (
        <div aria-busy className="grid gap-3">
          <Skeleton className="h-11 w-60" />
          <Skeleton className="h-28 w-full" />
        </div>
      ) : inputs.isError ? (
        <HrEmptyLine>Couldn't load this month's inputs. Reload the page to try again.</HrEmptyLine>
      ) : (
        <InputsForm
          key={`${period}-${inputs.dataUpdatedAt}`}
          kind={kind}
          period={period}
          periods={periods}
          loaded={inputs.data}
          currency={currency}
          readOnly={closed || refusedClosed}
          saving={put.isPending}
          error={put.isError && !refusedClosed ? inputsErrorText(put.error) : null}
          onPeriodChange={(next) => {
            put.reset();
            setPicked(next);
          }}
          onSave={(body) =>
            put.mutate(
              { personId, period, body },
              {
                onSuccess: () => toast.success(`Inputs saved for ${periodLabel(period)}`),
                onError: (err) => {
                  if (isApiError(err) && err.code === "month_closed") void months.refetch();
                },
              },
            )
          }
        />
      )}
    </HrSection>
  );
}
