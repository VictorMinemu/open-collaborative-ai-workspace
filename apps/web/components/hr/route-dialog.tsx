"use client";

import {
  formatMinorPlain,
  HR_CURRENCIES,
  type HrCurrency,
  type HrFxSource,
  type HrPayRoute,
  type HrPayRouteCreate,
  type HrPayRoutePatch,
  type HrRouteKind,
  parseAmountMinor,
} from "@ocw/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { fxSourceLabel, routeKindLabel } from "@/lib/hr-format";
import { type SaveRouteInput, useSaveHrRoute } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";
import { NATIVE_SELECT, TOUCH } from "./hr-section";

export interface PickMember {
  userId: string;
  displayName: string;
}

const KINDS: readonly HrRouteKind[] = ["direct", "via_intermediary", "invoice"];
const FX_SOURCES: readonly HrFxSource[] = ["airwallex", "ecb", "manual"];
const CURRENCIES = Object.keys(HR_CURRENCIES) as HrCurrency[];

export interface RouteDraft {
  name: string;
  kind: HrRouteKind;
  payerUserId: string | null;
  intermediaryUserId: string | null;
  payCurrency: HrCurrency;
  fundingCurrency: HrCurrency;
  fxSource: HrFxSource | null;
  commissionPercent: string;
  /** Typed in the funding currency ("2.50"); parsed by contracts' `parseAmountMinor`, never computed here. */
  commissionFixed: string;
  payByDay: string;
  /** 07.21 (D-41, HRO-02): the route's own chase day as typed; empty = the organization's. */
  chaseDay: string;
  /** A direct route funded in another currency (a direct transfer with conversion). */
  otherCurrency: boolean;
}

/** Funding currency, FX and commission belong to a via-intermediary route or a direct one funded in another currency. */
export function showsFunding(d: Pick<RouteDraft, "kind" | "otherCurrency">): boolean {
  return d.kind === "via_intermediary" || (d.kind === "direct" && d.otherCurrency);
}

export function draftOfRoute(route: HrPayRoute | undefined): RouteDraft {
  const funding = route?.fundingCurrency ?? null;
  return {
    name: route?.name ?? "",
    kind: route?.kind ?? "direct",
    payerUserId: route?.payerUserId ?? null,
    intermediaryUserId: route?.intermediaryUserId ?? null,
    payCurrency: route?.payCurrency ?? "EUR",
    fundingCurrency: funding ?? "EUR",
    fxSource: route?.fxSource ?? null,
    commissionPercent: route?.commissionPercent ?? "0",
    commissionFixed:
      route && funding && route.commissionFixedMinor > 0
        ? formatMinorPlain(route.commissionFixedMinor, funding).replaceAll(",", "")
        : "",
    payByDay: String(route?.payByDay ?? 28),
    chaseDay: route?.chaseDay == null ? "" : String(route.chaseDay),
    otherCurrency: route?.kind === "direct" && funding !== null && funding !== route.payCurrency,
  };
}

/**
 * The create body for a draft: hidden fields are sent empty (the contract's coherence rules then hold by
 * construction); the API checks everything again and its message is shown inline.
 */
export function routeBody(
  d: RouteDraft,
): { ok: true; body: HrPayRouteCreate } | { ok: false; error: string } {
  const funding = showsFunding(d);
  let fixed = 0;
  if (funding && d.commissionFixed.trim() !== "") {
    try {
      fixed = parseAmountMinor(d.commissionFixed.trim(), d.fundingCurrency);
    } catch {
      return { ok: false, error: `Fixed commission must be an amount like 2.50 ${d.fundingCurrency}.` };
    }
  }
  return {
    ok: true,
    body: {
      name: d.name.trim(),
      kind: d.kind,
      payerUserId: d.payerUserId,
      intermediaryUserId: d.kind === "via_intermediary" ? d.intermediaryUserId : null,
      payCurrency: d.payCurrency,
      fundingCurrency: funding ? d.fundingCurrency : null,
      fxSource: funding ? d.fxSource : null,
      commissionPercent: funding ? d.commissionPercent.trim() || "0" : "0",
      commissionFixedMinor: fixed,
      payByDay: Number(d.payByDay.trim() || 0),
      // Sent as typed (the API's message is the one shown for a bad day); empty = the organization's chase day.
      chaseDay: d.chaseDay.trim() === "" ? null : Number(d.chaseDay.trim()),
    },
  };
}

const PATCH_KEYS = [
  "name",
  "payerUserId",
  "intermediaryUserId",
  "payCurrency",
  "fundingCurrency",
  "fxSource",
  "commissionPercent",
  "commissionFixedMinor",
  "payByDay",
] as const;

/** Only what changed against the stored route (the kind never changes). */
export function routePatch(
  route: HrPayRoute,
  body: HrPayRouteCreate,
  archived: boolean,
): HrPayRoutePatch | null {
  const out: Record<string, unknown> = {};
  for (const key of PATCH_KEYS) if (body[key] !== route[key]) out[key] = body[key];
  // A 07.20 route has no chase day in its view: absent and null both mean the organization's.
  const chaseDay = body.chaseDay ?? null;
  if (chaseDay !== (route.chaseDay ?? null)) out.chaseDay = chaseDay;
  if (archived !== (route.archivedAt !== null)) out.archived = archived;
  return Object.keys(out).length > 0 ? (out as HrPayRoutePatch) : null;
}

function MemberSelect({
  id,
  value,
  members,
  onChange,
}: {
  id: string;
  value: string | null;
  members: readonly PickMember[];
  onChange: (userId: string | null) => void;
}) {
  const known = value === null || members.some((m) => m.userId === value);
  return (
    <select
      id={id}
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      className={NATIVE_SELECT}
    >
      <option value="">Nobody yet</option>
      {known || value === null ? null : <option value={value}>A former member</option>}
      {members.map((m) => (
        <option key={m.userId} value={m.userId}>
          {m.displayName}
        </option>
      ))}
    </select>
  );
}

function CurrencySelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: HrCurrency;
  onChange: (c: HrCurrency) => void;
}) {
  return (
    <select
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value as HrCurrency)}
      className={NATIVE_SELECT}
    >
      {CURRENCIES.map((c) => (
        <option key={c} value={c}>
          {c}
        </option>
      ))}
    </select>
  );
}

/**
 * A pay route's fields (D-05, D-07, D-08), testable in node. Payer and intermediary are picked from active members;
 * the funding fields appear only where they mean something. `onSubmit(null)`: nothing changed.
 */
export function RouteForm({
  route,
  members,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  route?: HrPayRoute | undefined;
  members: readonly PickMember[];
  saving: boolean;
  error: string | null;
  onSubmit: (input: SaveRouteInput | null) => void;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState<RouteDraft>(() => draftOfRoute(route));
  const [archived, setArchived] = useState(route?.archivedAt != null);
  const [localError, setLocalError] = useState<string | null>(null);
  const set = (p: Partial<RouteDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const funding = showsFunding(draft);
  const shown = localError ?? error;

  function submit() {
    const built = routeBody(draft);
    if (!built.ok) {
      setLocalError(built.error);
      return;
    }
    if (!route) return onSubmit({ id: null, body: built.body });
    const patch = routePatch(route, built.body, archived);
    onSubmit(patch ? { id: route.id, body: patch } : null);
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FormField id="hr-route-name" label="Name">
        <Input
          id="hr-route-name"
          value={draft.name}
          maxLength={80}
          required
          onChange={(e) => set({ name: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField
        id="hr-route-kind"
        label="Kind"
        hint={route ? "The kind can't change. Create a new route instead." : undefined}
      >
        <select
          id="hr-route-kind"
          value={draft.kind}
          disabled={!!route}
          onChange={(e) => set({ kind: e.target.value as HrRouteKind })}
          className={NATIVE_SELECT}
        >
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {routeKindLabel(k)}
            </option>
          ))}
        </select>
      </FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-route-payer" label="Payer" hint="Marks each payment as paid.">
          <MemberSelect
            id="hr-route-payer"
            value={draft.payerUserId}
            members={members}
            onChange={(payerUserId) => set({ payerUserId })}
          />
        </FormField>
        {draft.kind === "via_intermediary" ? (
          <FormField
            id="hr-route-intermediary"
            label="Intermediary"
            hint="Receives the funds and pays people."
          >
            <MemberSelect
              id="hr-route-intermediary"
              value={draft.intermediaryUserId}
              members={members}
              onChange={(intermediaryUserId) => set({ intermediaryUserId })}
            />
          </FormField>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField id="hr-route-pay-currency" label="Pays in">
          <CurrencySelect
            id="hr-route-pay-currency"
            value={draft.payCurrency}
            onChange={(payCurrency) => set({ payCurrency })}
          />
        </FormField>
        {funding ? (
          <FormField id="hr-route-funding-currency" label="Funds in">
            <CurrencySelect
              id="hr-route-funding-currency"
              value={draft.fundingCurrency}
              onChange={(fundingCurrency) => set({ fundingCurrency })}
            />
          </FormField>
        ) : null}
      </div>
      {draft.kind === "direct" ? (
        <label htmlFor="hr-route-other-currency" className="flex cursor-pointer items-start gap-3 text-sm">
          <input
            id="hr-route-other-currency"
            type="checkbox"
            checked={draft.otherCurrency}
            onChange={(e) => set({ otherCurrency: e.target.checked })}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>Funded in another currency (adds FX and commission)</span>
        </label>
      ) : null}
      {funding ? (
        <>
          <FormField id="hr-route-fx" label="FX rate from">
            <select
              id="hr-route-fx"
              value={draft.fxSource ?? ""}
              onChange={(e) => set({ fxSource: (e.target.value || null) as HrFxSource | null })}
              className={NATIVE_SELECT}
            >
              <option value="">No conversion (same currency)</option>
              {FX_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {fxSourceLabel(s, true)}
                </option>
              ))}
            </select>
          </FormField>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField id="hr-route-commission-percent" label="Commission (%)">
              <Input
                id="hr-route-commission-percent"
                inputMode="decimal"
                value={draft.commissionPercent}
                onChange={(e) => set({ commissionPercent: e.target.value })}
                className={TOUCH}
              />
            </FormField>
            <FormField
              id="hr-route-commission-fixed"
              label={`Fixed commission (${draft.fundingCurrency})`}
              hint="Optional, per transfer."
            >
              <Input
                id="hr-route-commission-fixed"
                inputMode="decimal"
                placeholder="0.00"
                value={draft.commissionFixed}
                onChange={(e) => set({ commissionFixed: e.target.value })}
                className={TOUCH}
              />
            </FormField>
          </div>
        </>
      ) : null}
      <FormField
        id="hr-route-pay-by"
        label="Pay by day"
        hint="1 to 28, in the month being paid (e.g. 28 → paid by the 28th of that month)."
      >
        <Input
          id="hr-route-pay-by"
          type="number"
          inputMode="numeric"
          min={1}
          max={28}
          value={draft.payByDay}
          onChange={(e) => set({ payByDay: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField
        id="hr-route-chase-day"
        label="Chase day (optional)"
        hint="Leave empty to use the organization's chase day."
      >
        <Input
          id="hr-route-chase-day"
          type="number"
          inputMode="numeric"
          min={1}
          max={31}
          placeholder="Organization's"
          value={draft.chaseDay}
          onChange={(e) => set({ chaseDay: e.target.value })}
          aria-describedby="hr-route-chase-day-hint"
          className={cn(TOUCH, "sm:max-w-40")}
        />
      </FormField>
      {route ? (
        <label htmlFor="hr-archive-route" className="flex cursor-pointer items-start gap-3 text-sm">
          <input
            id="hr-archive-route"
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>
            Archived
            <span className="block text-muted-foreground text-xs">
              Not used for new months. Nothing is deleted.
            </span>
          </span>
        </label>
      ) : null}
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
        <Button type="submit" className={cn(TOUCH)} disabled={saving}>
          {saving ? <Spinner /> : null}
          {route ? "Save route" : "Add route"}
        </Button>
      </div>
    </form>
  );
}

/** Add or edit a pay route in a dialog; the API's refusal stays inline and the dialog stays open. */
export function RouteDialog({
  open,
  onOpenChange,
  route,
  members,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  route: HrPayRoute | undefined;
  members: readonly PickMember[];
}) {
  const save = useSaveHrRoute();
  const close = () => {
    save.reset();
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{route ? "Edit route" : "Add route"}</DialogTitle>
          <DialogDescription>How money gets from the company to the people on this route.</DialogDescription>
        </DialogHeader>
        <RouteForm
          key={route?.id ?? "new"}
          route={route}
          members={members}
          saving={save.isPending}
          error={save.isError ? errorMessage(save.error) : null}
          onCancel={close}
          onSubmit={(input) => {
            if (!input) return close();
            save.mutate(input, {
              onSuccess: () => {
                toast.success(route ? "Route saved" : "Route added");
                close();
              },
            });
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
