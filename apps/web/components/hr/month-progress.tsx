"use client";

import {
  formatMinor,
  type HrFundingProgress,
  type HrMonthProgress,
  type HrPayoutProgress,
  type HrPayoutStatus,
} from "@ocw/contracts";
import { ArrowRightLeft, CheckCircle2, CircleAlert, Clock, ImageIcon, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import {
  instantDayMonthLabel,
  periodLabel,
  receiptLabel,
  receivedSummary,
  routeKindLabel,
} from "@/lib/hr-format";
import { receiptImageUrl } from "@/lib/hr-receipt-queries";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrSection, TOUCH } from "./hr-section";

/**
 * 07.19-18 (D-05, D-38, PD-13): after Confirm, one card per route follows the money. The funding (payer → intermediary,
 * one aggregate amount) comes first, on its own, then the payouts to each person with "x of n paid". They never share
 * a table. Reopen is offered only while nothing is marked (the API re-checks and answers 409 otherwise).
 */

export const REOPEN_BLOCKED_LINE = "Money has already moved for this month, so it can't be reopened.";

/** "Reopen December 2026? Payers' instructions are withdrawn and a new card is posted." */
export function reopenSentence(period: string): string {
  return `Reopen ${periodLabel(period)}? Payers' instructions are withdrawn and a new card is posted.`;
}

export function reopenErrorText(err: unknown): string {
  return isApiError(err, 409) ? REOPEN_BLOCKED_LINE : errorMessage(err);
}

/** Only a `confirmed` month whose fundings are pending (or waiting for a rate) and whose payouts are all pending. */
export function canReopen(progress: HrMonthProgress): boolean {
  if (progress.status !== "confirmed") return false;
  return progress.routes.every(
    (r) =>
      (r.funding === null || r.funding.status === "pending" || r.funding.status === "awaiting_rate") &&
      r.payouts.every((p) => p.status === "pending"),
  );
}

const amountOf = (f: HrFundingProgress) =>
  f.totalMinor === null ? null : formatMinor(f.totalMinor, f.currency);

/** The funding's steps in words, with the API's amount and days ("Sent ✓ 7,640.94 EUR on 26 Dec"). */
export function fundingLines(f: HrFundingProgress, timeZone: string | undefined): string[] {
  const amount = amountOf(f);
  const sent = `Sent ✓${amount ? ` ${amount}` : ""}${f.sentAt ? ` on ${instantDayMonthLabel(f.sentAt, timeZone)}` : ""}`;
  switch (f.status) {
    case "awaiting_rate":
      return ["Waiting for a rate"];
    case "pending":
      return [amount ? `Waiting for the payer to send ${amount}` : "Waiting for the payer"];
    case "sent":
      return [sent, "Waiting for the intermediary to confirm it arrived"];
    case "received":
      return [sent, `Received ✓${f.receivedAt ? ` on ${instantDayMonthLabel(f.receivedAt, timeZone)}` : ""}`];
    case "problem":
      return [`Problem: ${f.problemNote ?? "reported by the operator"}`];
    case "void":
      return ["Cancelled"];
  }
}

/** "Paid 27 Dec", "Pending", "Problem: <note>", "Cancelled". */
export function payoutStatusText(p: HrPayoutProgress, timeZone: string | undefined): string {
  switch (p.status) {
    case "paid":
      return p.paidAt ? `Paid ${instantDayMonthLabel(p.paidAt, timeZone)}` : "Paid";
    case "pending":
      return "Pending";
    case "problem":
      return `Problem: ${p.problemNote ?? "reported by the payer"}`;
    case "void":
      return "Cancelled";
  }
}

const PAYOUT_VARIANT: Record<HrPayoutStatus, "success" | "outline" | "destructive" | "secondary"> = {
  paid: "success",
  pending: "outline",
  problem: "destructive",
  void: "secondary",
};

function PayoutStatus({ p, timeZone }: { p: HrPayoutProgress; timeZone: string | undefined }) {
  const label = payoutStatusText(p, timeZone);
  if (p.status === "problem") {
    return (
      <span className="grid justify-items-start gap-1">
        <Badge variant="destructive">Problem</Badge>
        <span className="text-[13px] text-destructive">{label}</span>
      </span>
    );
  }
  return <Badge variant={PAYOUT_VARIANT[p.status]}>{label}</Badge>;
}

// ── Receipts (07.21-15, D-24, D-28, PD-14) ───────────────────────────────────────────────────────────────────────

/** A paid payout whose person has no workspace account: nobody can be asked (D-06). */
export const NO_ACCOUNT_LABEL = "No account";

/** One payout's receipt in words, as the API says it ("" before it is paid). */
export function payoutReceiptText(p: HrPayoutProgress): string {
  if (p.status === "paid" && p.hasAccount === false) return NO_ACCOUNT_LABEL;
  return receiptLabel(p.receiptStatus, p.status);
}

/** The receipt cell: the state, the recipient's note on a problem, and the photo (read through the HR route). */
function PayoutReceipt({ p }: { p: HrPayoutProgress }) {
  const label = payoutReceiptText(p);
  if (!label) return null;
  const tone =
    p.receiptStatus === "received"
      ? "text-emerald-700 dark:text-emerald-400"
      : p.receiptStatus === "problem"
        ? "text-destructive"
        : "text-muted-foreground";
  const Icon =
    p.receiptStatus === "received" ? CheckCircle2 : p.receiptStatus === "problem" ? CircleAlert : null;
  return (
    <span className="grid justify-items-start gap-1 text-sm">
      <span className={cn("flex items-center gap-1.5", tone)}>
        {Icon ? <Icon aria-hidden className="size-3.5 shrink-0" /> : null}
        {label}
      </span>
      {p.receiptStatus === "problem" && p.receiptNote ? (
        <span className="break-words text-[13px] text-muted-foreground">{`“${p.receiptNote}”`}</span>
      ) : null}
      {p.hasReceiptImage ? (
        <a
          href={receiptImageUrl(p.id)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`View photo of ${p.payeeLabel}'s receipt (opens in a new tab)`}
          className="inline-flex min-h-11 items-center gap-1.5 font-medium text-[13px] text-primary underline-offset-4 hover:underline sm:min-h-0"
        >
          <ImageIcon aria-hidden className="size-3.5 shrink-0" />
          View photo
        </a>
      ) : null}
    </span>
  );
}

function FundingCard({
  funding,
  timeZone,
  onEnterRate,
}: {
  funding: HrFundingProgress;
  timeZone: string | undefined;
  onEnterRate: () => void;
}) {
  const lines = fundingLines(funding, timeZone);
  const tone =
    funding.status === "received"
      ? "border-emerald-300/70 bg-emerald-50/60 dark:border-emerald-400/25 dark:bg-emerald-400/5"
      : funding.status === "problem"
        ? "border-red-300/70 bg-red-50/60 dark:border-red-400/25 dark:bg-red-400/5"
        : funding.status === "awaiting_rate"
          ? "border-amber-300/70 bg-amber-50/60 dark:border-amber-400/25 dark:bg-amber-400/5"
          : "bg-muted/30";
  const Icon =
    funding.status === "received" ? CheckCircle2 : funding.status === "problem" ? CircleAlert : Clock;
  return (
    <div
      data-testid="hr-progress-funding"
      className={cn("flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-center", tone)}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <ArrowRightLeft aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="grid min-w-0 gap-0.5">
          <p className="font-semibold text-sm">Funding</p>
          {lines.map((l, i) => (
            <p
              key={l}
              className={cn(
                "flex items-center gap-1.5 text-sm tabular-nums",
                i > 0 && "text-muted-foreground",
              )}
            >
              {i === 0 ? <Icon aria-hidden className="size-3.5 shrink-0" /> : null}
              {l}
            </p>
          ))}
        </div>
      </div>
      {funding.status === "awaiting_rate" ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={onEnterRate}
        >
          Enter rate
        </Button>
      ) : null}
    </div>
  );
}

function RouteProgress({
  route,
  timeZone,
  onEnterRate,
}: {
  route: HrMonthProgress["routes"][number];
  timeZone: string | undefined;
  onEnterRate: (routeId: string) => void;
}) {
  const percent = route.total === 0 ? 0 : Math.round((route.done / route.total) * 100);
  const heading = `Payouts — ${route.done} of ${route.total} paid`;
  // 07.21 answers carry `received`; an 07.20 answer keeps the old table (no receipt column).
  const received = route.received;
  return (
    <HrSection
      title={`Payment progress for ${route.name}`}
      description={routeKindLabel(route.kind)}
      testId={`hr-progress-route-${route.routeId}`}
      bodyClassName="grid gap-4 p-4 sm:p-5"
    >
      {route.funding ? (
        <FundingCard
          funding={route.funding}
          timeZone={timeZone}
          onEnterRate={() => onEnterRate(route.routeId)}
        />
      ) : null}
      <div className="grid gap-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h3 className="font-semibold text-sm">{heading}</h3>
            {received ? (
              <p className="text-muted-foreground text-sm tabular-nums" data-testid="hr-progress-received">
                {receivedSummary(received)}
              </p>
            ) : null}
          </div>
          <div
            role="progressbar"
            aria-label={heading}
            aria-valuemin={0}
            aria-valuemax={route.total}
            aria-valuenow={route.done}
            className="h-1.5 w-24 overflow-hidden rounded-full bg-muted sm:w-40"
          >
            <div
              className="h-full rounded-full bg-emerald-600 dark:bg-emerald-500"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
        <div className={cn(HR_TABLE.wrap, "overflow-hidden rounded-xl border")}>
          <table className={HR_TABLE.table}>
            <caption className="sr-only">{`${route.name}: payouts`}</caption>
            <thead className={HR_TABLE.head}>
              <tr>
                <th scope="col" className={HR_TABLE.th}>
                  Name
                </th>
                <th scope="col" className={cn(HR_TABLE.th, "text-right")}>
                  Amount
                </th>
                <th scope="col" className={HR_TABLE.th}>
                  Status
                </th>
                {received ? (
                  <th scope="col" className={HR_TABLE.th}>
                    Receipt
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody className={HR_TABLE.body}>
              {route.payouts.map((p) => (
                <tr key={p.id} data-testid="hr-progress-payout">
                  <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                    {p.payeeLabel}
                  </th>
                  <td className={cn(HR_TABLE.td, "whitespace-nowrap text-right tabular-nums")}>
                    {formatMinor(p.amountMinor, p.currency)}
                  </td>
                  <td className={HR_TABLE.td}>
                    <PayoutStatus p={p} timeZone={timeZone} />
                  </td>
                  {received ? (
                    <td className={HR_TABLE.td}>
                      <PayoutReceipt p={p} />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className={cn(HR_TABLE.stacked, "rounded-xl border")} aria-label={`${route.name}: payouts`}>
          {route.payouts.map((p) => (
            <li key={p.id} className="grid gap-1.5 px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 font-medium">{p.payeeLabel}</span>
                <span className="shrink-0 tabular-nums">{formatMinor(p.amountMinor, p.currency)}</span>
              </div>
              <PayoutStatus p={p} timeZone={timeZone} />
              {received ? <PayoutReceipt p={p} /> : null}
            </li>
          ))}
        </ul>
      </div>
    </HrSection>
  );
}

/** The confirmed month's progress: one card per route, and Reopen while nothing is marked. */
export function MonthProgressView({
  progress,
  timeZone,
  reopening,
  onReopen,
  onEnterRate,
}: {
  progress: HrMonthProgress;
  timeZone: string | undefined;
  reopening: boolean;
  onReopen: () => void;
  onEnterRate: (routeId: string) => void;
}) {
  const reopenable = canReopen(progress);
  return (
    <div className="grid gap-4" data-testid="hr-month-progress">
      {progress.routes.map((r) => (
        <RouteProgress key={r.routeId} route={r} timeZone={timeZone} onEnterRate={onEnterRate} />
      ))}
      {reopenable ? (
        <div className="flex flex-col gap-2 rounded-2xl border border-dashed px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <p className="text-muted-foreground text-sm">
            Nothing has been sent or paid yet, so this month can still be reopened.
          </p>
          <Button
            type="button"
            variant="outline"
            className={cn(TOUCH, "max-sm:w-full")}
            onClick={onReopen}
            disabled={reopening}
          >
            <RotateCcw aria-hidden />
            Reopen
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** "Reopen <month>?" with its consequence; a 409 keeps the dialog open with why. */
export function ReopenMonthDialog({
  open,
  period,
  pending,
  error,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  period: string;
  pending: boolean;
  error: unknown;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="hr-reopen-month-dialog">
        <DialogHeader>
          <DialogTitle>Reopen {periodLabel(period)}?</DialogTitle>
          <DialogDescription>{reopenSentence(period)}</DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {reopenErrorText(error)}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" className={TOUCH} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            className={TOUCH}
            onClick={onConfirm}
            disabled={pending}
          >
            {pending ? <Spinner /> : null}
            Reopen
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
