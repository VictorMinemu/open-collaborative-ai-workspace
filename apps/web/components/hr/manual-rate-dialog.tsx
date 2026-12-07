"use client";

import { HrManualRateCreate, type HrManualRateResult, type HrPayRoute } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { periodLabel } from "@/lib/hr-format";
import { useManualRate } from "@/lib/hr-queries";
import { TOUCH } from "./hr-section";

/**
 * 07.19-18 (D-07, PD-22, T-07.19-18-03): "Enter rate" for a route's month. From and To are the route's pay and funding
 * currencies (fixed); the manager types the rate, when it was quoted and an https evidence link (required here and by
 * the API). `POST /hr/fx/manual` stores it for that route and month and rebuilds the month while it is open (or funds
 * a confirmed month left waiting for its rate). The rate is a decimal string, never parsed to a float here.
 */

export interface ManualRateDraft {
  rate: string;
  /** `datetime-local` value, in the browser's time. */
  at: string;
  evidence: string;
}

/** `now` as a `datetime-local` value in the browser's time ("2026-12-26T09:00"). */
function localNow(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** The request for the route's rate of `period`, or the sentence that says what to fix. */
export function manualRateBody(
  draft: ManualRateDraft,
  route: Pick<HrPayRoute, "id" | "payCurrency" | "fundingCurrency">,
  period: string,
): { ok: true; body: HrManualRateCreate } | { ok: false; error: string } {
  if (route.fundingCurrency === null) return { ok: false, error: "This route is paid without a conversion" };
  const rate = draft.rate.trim();
  if (!rate) return { ok: false, error: "Enter the rate, for example 0.9199" };
  const at = draft.at.trim() ? new Date(draft.at) : null;
  if (!at || Number.isNaN(at.getTime())) return { ok: false, error: "Enter the rate's date and time" };
  const evidence = draft.evidence.trim();
  if (!evidence.startsWith("https://"))
    return { ok: false, error: "The evidence link must start with https://" };
  const parsed = HrManualRateCreate.safeParse({
    base: route.payCurrency,
    quote: route.fundingCurrency,
    rate,
    rateAt: at.toISOString(),
    evidenceUrl: evidence,
    routeId: route.id,
    period,
  });
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path[0];
    if (path === "rate")
      return { ok: false, error: "Enter the rate as a positive number, for example 0.9199" };
    if (path === "evidenceUrl")
      return { ok: false, error: "Enter a valid https link to where the rate is shown" };
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the fields" };
  }
  return { ok: true, body: parsed.data };
}

export function ManualRateForm({
  route,
  period,
  saving,
  error,
  onSubmit,
  onCancel,
}: {
  route: HrPayRoute;
  period: string;
  saving: boolean;
  error: string | null;
  onSubmit: (body: HrManualRateCreate) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<ManualRateDraft>(() => ({ rate: "", at: localNow(), evidence: "" }));
  const [localError, setLocalError] = useState<string | null>(null);
  const shown = localError ?? error;
  const set = (p: Partial<ManualRateDraft>) => {
    setLocalError(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const to = route.fundingCurrency ?? route.payCurrency;
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const built = manualRateBody(draft, route, period);
        if (built.ok) onSubmit(built.body);
        else setLocalError(built.error);
      }}
    >
      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 px-3 py-2.5 text-sm">
        <div>
          <dt className="sr-only">From</dt>
          <dd>
            <span className="text-muted-foreground">From </span>
            <span className="font-medium">{route.payCurrency}</span>
          </dd>
        </div>
        <div>
          <dt className="sr-only">To</dt>
          <dd>
            <span className="text-muted-foreground">To </span>
            <span className="font-medium">{to}</span>
          </dd>
        </div>
      </dl>
      <FormField id="hr-rate-value" label="Rate" hint={`How many ${to} one ${route.payCurrency} buys.`}>
        <Input
          id="hr-rate-value"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.9199"
          value={draft.rate}
          onChange={(e) => set({ rate: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField id="hr-rate-at" label="Rate date and time" hint="When the rate was quoted, in your time.">
        <Input
          id="hr-rate-at"
          type="datetime-local"
          value={draft.at}
          onChange={(e) => set({ at: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      <FormField id="hr-rate-evidence" label="Evidence link" hint="An https link to where the rate is shown.">
        <Input
          id="hr-rate-evidence"
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://"
          value={draft.evidence}
          onChange={(e) => set({ evidence: e.target.value })}
          className={TOUCH}
        />
      </FormField>
      {shown ? (
        <p role="alert" className="text-[13px] text-destructive">
          {shown}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className={TOUCH} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" className={TOUCH} disabled={saving}>
          {saving ? <Spinner /> : null}
          Save rate
        </Button>
      </div>
    </form>
  );
}

export function ManualRateDialog({
  route,
  period,
  onOpenChange,
  onSaved,
}: {
  /** The route whose rate is entered; null closes the dialog. */
  route: HrPayRoute | null;
  period: string;
  onOpenChange: (open: boolean) => void;
  onSaved: (result: HrManualRateResult) => void;
}) {
  const save = useManualRate();
  return (
    <Dialog
      open={route !== null}
      onOpenChange={(o) => {
        if (!o) save.reset();
        onOpenChange(o);
      }}
    >
      <DialogContent data-testid="hr-manual-rate-dialog">
        <DialogHeader>
          <DialogTitle>Enter rate{route ? ` for ${route.name}` : ""}</DialogTitle>
          <DialogDescription>
            Used for {periodLabel(period)} on this route. The pay run is rebuilt with it.
          </DialogDescription>
        </DialogHeader>
        {route ? (
          <ManualRateForm
            key={route.id}
            route={route}
            period={period}
            saving={save.isPending}
            error={save.error ? errorMessage(save.error) : null}
            onSubmit={(body) =>
              save.mutate(body, {
                onSuccess: (result) => {
                  onSaved(result);
                  onOpenChange(false);
                },
              })
            }
            onCancel={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
