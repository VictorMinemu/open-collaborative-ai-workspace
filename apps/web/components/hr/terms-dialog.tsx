"use client";

import {
  HR_CURRENCIES,
  type HrCurrency,
  type HrPayRoute,
  type HrTermsBasis,
  type HrTermsCreate,
  parseAmountMinor,
} from "@ocw/contracts";
import type { ReactNode } from "react";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { basisName } from "@/lib/hr-people";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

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

const example = (currency: HrCurrency) => `${HR_CURRENCIES[currency] === 0 ? "1180" : "1240.00"} ${currency}`;

function minorOf(text: string, currency: HrCurrency): number | null {
  try {
    const minor = parseAmountMinor(text.trim(), currency);
    return minor >= 0 ? minor : null;
  } catch {
    return null;
  }
}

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
              placeholder={HR_CURRENCIES[draft.currency] === 0 ? "1180" : "1240.00"}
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
