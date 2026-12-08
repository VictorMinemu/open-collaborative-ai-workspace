"use client";

import {
  HR_CURRENCIES,
  type HrCurrency,
  type HrPayRoute,
  type HrTermsBasis,
  type HrTermsCreate,
  parseAmountMinor,
} from "@ocw/contracts";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { basisName, firstOfNextMonth } from "@/lib/hr-people";
import { useAddTerms } from "@/lib/hr-queries";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

export const APPEND_ONLY_LINE =
  "Past dates record history. Future dates schedule the change. Nothing is overwritten.";

const BASES: readonly HrTermsBasis[] = ["monthly", "daily", "hourly", "per_unit", "invoice"];
const CURRENCIES = Object.keys(HR_CURRENCIES) as HrCurrency[];

/** A terms row as typed: amounts are text, parsed by contracts' `parseAmountMinor` (never a float). */
export interface TermsDraft {
  effectiveFrom: string;
  basis: HrTermsBasis;
  amount: string;
  currency: HrCurrency;
  /** Per-unit terms only: the rate per km, optional. */
  perKm: string;
  routeId: string | null;
  paidVacations: boolean;
  paidHolidays: boolean;
  reason: string;
  /** 07.20 (D-23, PD-16): optional weekly hours as typed ("37.5"); empty = the group's hours per day. */
  weeklyHours?: string;
}

export function emptyTermsDraft(p: Partial<TermsDraft> = {}): TermsDraft {
  return {
    effectiveFrom: "",
    basis: "monthly",
    amount: "",
    currency: "EUR",
    perKm: "",
    routeId: null,
    paidVacations: false,
    paidHolidays: false,
    reason: "",
    ...p,
  };
}

const example = (currency: HrCurrency) => `${HR_CURRENCIES[currency] === 0 ? "1180" : "1180.00"} ${currency}`;

function minorOf(text: string, currency: HrCurrency): number | null {
  try {
    const minor = parseAmountMinor(text.trim(), currency);
    return minor >= 0 ? minor : null;
  } catch {
    return null;
  }
}

/** Weekly minutes as hours for the field: 2250 → "37.5". */
export function weeklyHoursText(minutes: number): string {
  return String(Math.round((minutes / 60) * 100) / 100);
}

export const WEEKLY_HOURS_HINT =
  "Optional. Spread over the group's working days to set the hours expected each day. Empty: the group's hours per day.";

/**
 * The create body for a typed terms row. Invoice terms carry no amount (D-06), a per-km rate belongs to per-unit terms;
 * the API checks everything again and its message is shown inline.
 */
export function termsBody(d: TermsDraft): { ok: true; body: HrTermsCreate } | { ok: false; error: string } {
  if (d.effectiveFrom.trim() === "") return { ok: false, error: "Enter the date the terms start." };
  let amountMinor: number | null = null;
  if (d.basis !== "invoice") {
    if (d.amount.trim() === "") return { ok: false, error: "Enter the amount." };
    amountMinor = minorOf(d.amount, d.currency);
    if (amountMinor === null)
      return { ok: false, error: `Amount must be an amount like ${example(d.currency)}.` };
  }
  let perKmMinor: number | null = null;
  if (d.basis === "per_unit" && d.perKm.trim() !== "") {
    perKmMinor = minorOf(d.perKm, d.currency);
    if (perKmMinor === null) return { ok: false, error: `Per km must be an amount like 0.25 ${d.currency}.` };
  }
  // Empty sends nothing for the field (PD-28: a 07.19-shaped request); the API checks the 1-100 h bounds.
  const weekly = (d.weeklyHours ?? "").trim().replace(",", ".");
  let weeklyMinutes: number | undefined;
  if (weekly !== "") {
    if (!/^\d+(\.\d+)?$/.test(weekly)) {
      return { ok: false, error: "Weekly hours must be a number of hours, like 37.5." };
    }
    weeklyMinutes = Math.round(Number(weekly) * 60);
  }
  return {
    ok: true,
    body: {
      effectiveFrom: d.effectiveFrom.trim(),
      basis: d.basis,
      amountMinor,
      currency: d.currency,
      perKmMinor,
      routeId: d.routeId,
      paidVacations: d.paidVacations,
      paidHolidays: d.paidHolidays,
      timePolicy: null,
      reason: d.reason.trim(),
      corrects: null,
      ...(weeklyMinutes === undefined ? {} : { weeklyMinutes }),
    },
  };
}

export function CheckLine({
  id,
  checked,
  onChange,
  children,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm sm:min-h-0">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 shrink-0 accent-primary"
      />
      <span>{children}</span>
    </label>
  );
}

/**
 * The fields of one terms row (D-03, D-22), shared by Add person's "First pay terms" and Add change. `full` adds the
 * paid vacations and holidays checkboxes and the reason. Picking a route takes its pay currency.
 */
export function TermsFields({
  draft,
  routes,
  full,
  onChange,
}: {
  draft: TermsDraft;
  routes: readonly HrPayRoute[];
  full: boolean;
  onChange: (patch: Partial<TermsDraft>) => void;
}) {
  const live = routes.filter((r) => r.archivedAt === null || r.id === draft.routeId);
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-terms-from" label="Effective from">
          <Input
            id="hr-terms-from"
            type="date"
            value={draft.effectiveFrom}
            onChange={(e) => onChange({ effectiveFrom: e.target.value })}
            className={TOUCH}
          />
        </FormField>
        <FormField id="hr-terms-basis" label="Basis">
          <select
            id="hr-terms-basis"
            value={draft.basis}
            onChange={(e) => onChange({ basis: e.target.value as HrTermsBasis })}
            className={NATIVE_SELECT}
          >
            {BASES.map((b) => (
              <option key={b} value={b}>
                {basisName(b)}
              </option>
            ))}
          </select>
        </FormField>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {draft.basis === "invoice" ? null : (
          <FormField id="hr-terms-amount" label={`Amount (${draft.currency})`}>
            <Input
              id="hr-terms-amount"
              inputMode="decimal"
              autoComplete="off"
              placeholder={HR_CURRENCIES[draft.currency] === 0 ? "1180" : "1180.00"}
              value={draft.amount}
              onChange={(e) => onChange({ amount: e.target.value })}
              className={TOUCH}
            />
          </FormField>
        )}
        <FormField id="hr-terms-currency" label="Currency">
          <select
            id="hr-terms-currency"
            value={draft.currency}
            onChange={(e) => onChange({ currency: e.target.value as HrCurrency })}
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
      {draft.basis === "per_unit" ? (
        <FormField id="hr-terms-per-km" label={`Per km (${draft.currency})`} hint="Optional.">
          <Input
            id="hr-terms-per-km"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.25"
            value={draft.perKm}
            onChange={(e) => onChange({ perKm: e.target.value })}
            className={TOUCH}
          />
        </FormField>
      ) : null}
      <FormField id="hr-terms-route" label="Route" hint="Empty: the default route of the person's group.">
        <select
          id="hr-terms-route"
          value={draft.routeId ?? ""}
          onChange={(e) => {
            const route = live.find((r) => r.id === e.target.value);
            onChange(route ? { routeId: route.id, currency: route.payCurrency } : { routeId: null });
          }}
          className={NATIVE_SELECT}
        >
          <option value="">The group's default route</option>
          {live.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </FormField>
      {full ? (
        <>
          <div className="grid gap-1 sm:grid-cols-2 sm:gap-4">
            <CheckLine
              id="hr-terms-vacations"
              checked={draft.paidVacations}
              onChange={(paidVacations) => onChange({ paidVacations })}
            >
              Pays vacations
            </CheckLine>
            <CheckLine
              id="hr-terms-holidays"
              checked={draft.paidHolidays}
              onChange={(paidHolidays) => onChange({ paidHolidays })}
            >
              Pays holidays
            </CheckLine>
          </div>
          <FormField
            id="hr-terms-weekly"
            label="Weekly hours (if different from the group)"
            hint={WEEKLY_HOURS_HINT}
          >
            <Input
              id="hr-terms-weekly"
              inputMode="decimal"
              autoComplete="off"
              placeholder="37.5"
              value={draft.weeklyHours ?? ""}
              onChange={(e) => onChange({ weeklyHours: e.target.value })}
              aria-describedby="hr-terms-weekly-hint"
              className={TOUCH}
            />
          </FormField>
          <FormField id="hr-terms-reason" label="Reason" hint="Optional. Shown in the terms history.">
            <Input
              id="hr-terms-reason"
              maxLength={300}
              value={draft.reason}
              onChange={(e) => onChange({ reason: e.target.value })}
              className={TOUCH}
            />
          </FormField>
        </>
      ) : null}
    </div>
  );
}

/**
 * Add change (07.19 D-03, HRC-03, T-07.19-16-03): one new terms row, appended. Effective from defaults to the first day
 * of next month; a past date records history and a future one schedules the change. Nothing is edited in place.
 */
export function AddChangeForm({
  routes,
  today,
  initialCurrency,
  initial,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  routes: readonly HrPayRoute[];
  today: string;
  initialCurrency: HrCurrency;
  /** The current row's basis, route and benefits, so a raise only needs the new amount. */
  initial?: Partial<TermsDraft>;
  saving: boolean;
  error: string | null;
  onSubmit: (body: HrTermsCreate) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<TermsDraft>(() =>
    emptyTermsDraft({ currency: initialCurrency, ...initial, effectiveFrom: firstOfNextMonth(today) }),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const shown = localError ?? error;
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const built = termsBody(draft);
        if (built.ok) onSubmit(built.body);
        else setLocalError(built.error);
      }}
    >
      <p className="rounded-lg bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground">{APPEND_ONLY_LINE}</p>
      <TermsFields
        draft={draft}
        routes={routes}
        full
        onChange={(p) => {
          setLocalError(null);
          setDraft((d) => ({ ...d, ...p }));
        }}
      />
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {onCancel ? (
          <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          Add change
        </Button>
      </div>
    </form>
  );
}

/** Add change in a dialog: `POST /hr/people/:id/terms` through `useAddTerms`; the API's refusal stays inline. */
export function TermsDialog({
  open,
  onOpenChange,
  personId,
  personName,
  routes,
  today,
  initialCurrency,
  initial,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  personId: string;
  personName: string;
  routes: readonly HrPayRoute[];
  today: string;
  initialCurrency: HrCurrency;
  initial?: Partial<TermsDraft>;
}) {
  const add = useAddTerms();
  const close = () => {
    add.reset();
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add change</DialogTitle>
          <DialogDescription>New pay terms for {personName}, added to the history.</DialogDescription>
        </DialogHeader>
        <AddChangeForm
          key={open ? "open" : "closed"}
          routes={routes}
          today={today}
          initialCurrency={initialCurrency}
          initial={initial}
          saving={add.isPending}
          error={add.isError ? errorMessage(add.error) : null}
          onCancel={close}
          onSubmit={(body) =>
            add.mutate(
              { personId, body },
              {
                onSuccess: (row) => {
                  toast.success(row.effectiveFrom > today ? "Change scheduled" : "Change added");
                  close();
                },
              },
            )
          }
        />
      </DialogContent>
    </Dialog>
  );
}
