"use client";

import { formatMinor, type HrFundingProgress, type HrMarkRef, type HrMyPayouts } from "@ocw/contracts";
import { CheckCircle2, HandCoins } from "lucide-react";
import { type HrRowActions, HrRowList, type HrShownRow, useHrRowActions } from "@/components/chat/hr-card";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Skeleton } from "@/components/ui/skeleton";
import { instantDayMonthLabel, periodLabel } from "@/lib/hr-format";
import { useHrMyPayouts } from "@/lib/hr-queries";
import { HrSection } from "./hr-section";

/**
 * HR › My payouts (07.19-19; D-05, D-31, HRC-09): for payers and intermediaries, every route step they send or pay,
 * newest month first as `GET /hr/payouts/mine` orders it. Each step shows the funding apart from the payouts and the
 * same rows and buttons as the chat card (`HrRowList`): a button only where the API names an open mark, which posts
 * the same approval decision; the server decides again. The browser adds no money: every amount is the API's.
 */

export const NOTHING_TO_PAY_LINE = "Nothing to pay right now.";

type Step = HrMyPayouts["steps"][number];

/** "December 2026 · Provider". */
export const stepTitle = (step: Pick<Step, "period" | "routeName">): string =>
  `${periodLabel(step.period)} · ${step.routeName}`;

const fundingAmount = (f: HrFundingProgress): string | null =>
  f.totalMinor === null ? null : formatMinor(f.totalMinor, f.currency);

const dayOf = (iso: string | null, timeZone: string | undefined) =>
  iso ? ` ${instantDayMonthLabel(iso, timeZone)}` : "";

const refOf = (step: Step, kind: HrMarkRef["kind"], id: string) => {
  const ref = step.approvals.find((a) => a.kind === kind && a.id === id);
  return ref
    ? { approvalId: ref.approvalId, actionHash: ref.actionHash }
    : { approvalId: null, actionHash: null };
};

/** The funding as its operator sees it: the payer sends it, the intermediary confirms it arrived. */
function fundingRow(step: Step, f: HrFundingProgress, timeZone: string | undefined): HrShownRow {
  const payer = step.role === "payer";
  const kind = payer ? "funding_send" : "funding_receive";
  const ref = refOf(step, kind, f.id);
  const base = {
    kind,
    id: f.id,
    label: payer
      ? `Funding to ${step.counterpartLabel ?? "the intermediary"}`
      : `Funding from ${step.counterpartLabel ?? "the payer"}`,
    amountText: fundingAmount(f) ?? "Amount after the rate",
    ...ref,
  } as const;
  const problem = { status: "problem" as const, statusText: `Problem: ${f.problemNote ?? "reported"}` };
  if (f.status === "void") return { ...base, status: "void" };
  if (payer) {
    if (f.status === "awaiting_rate") return { ...base, status: "waiting" };
    if (f.status === "pending") return { ...base, status: "pending" };
    if (f.status === "problem" && f.sentAt === null) return { ...base, ...problem };
    return { ...base, status: "done", statusText: `Sent ✓${dayOf(f.sentAt, timeZone)}` };
  }
  if (f.status === "received")
    return { ...base, status: "done", statusText: `Received ✓${dayOf(f.receivedAt, timeZone)}` };
  if (f.status === "sent")
    return { ...base, status: "pending", statusText: `Sent to you${dayOf(f.sentAt, timeZone)} · to confirm` };
  if (f.status === "problem" && f.sentAt !== null) return { ...base, ...problem };
  return { ...base, status: "waiting" };
}

/**
 * 07.21-15 (D-24): what the recipient answered about a paid payout, with their note on a problem (the API gives the
 * note only to the payout's operator and the managers); "" while unanswered or on an 07.20 answer.
 */
function receiptOf(p: Step["payouts"][number]): string {
  if (p.receiptStatus === "received") return " · Received ✓";
  if (p.receiptStatus === "problem")
    return ` · Problem reported${p.receiptNote ? `: “${p.receiptNote}”` : ""}`;
  return "";
}

/** The step's rows: its funding (when the route has one), then each payout, with the API's open marks. */
export function myStepRows(step: Step, timeZone: string | undefined): HrShownRow[] {
  const rows: HrShownRow[] = step.funding ? [fundingRow(step, step.funding, timeZone)] : [];
  for (const p of step.payouts) {
    const base = {
      kind: "payout" as const,
      id: p.id,
      label: p.payeeLabel,
      amountText: formatMinor(p.amountMinor, p.currency),
      ...refOf(step, "payout", p.id),
    };
    if (p.status === "paid")
      rows.push({ ...base, status: "done", statusText: `Paid ✓${dayOf(p.paidAt, timeZone)}${receiptOf(p)}` });
    else if (p.status === "problem")
      rows.push({ ...base, status: "problem", statusText: `Problem: ${p.problemNote ?? "reported"}` });
    else rows.push({ ...base, status: p.status });
  }
  return rows;
}

/** What this step asks of the viewer now, in one sentence. */
function stepTodo(step: Step): string {
  const send = step.approvals.find((a) => a.kind === "funding_send");
  const receive = step.approvals.find((a) => a.kind === "funding_receive");
  const payouts = step.approvals.filter((a) => a.kind === "payout").length;
  const amount = step.funding ? fundingAmount(step.funding) : null;
  if (send && amount) return `Send ${amount} to ${step.counterpartLabel ?? "the intermediary"}.`;
  if (receive && amount)
    return `Confirm the ${amount} from ${step.counterpartLabel ?? "the payer"} arrived, then pay each person.`;
  if (payouts > 0) return `Pay ${payouts === 1 ? "1 person" : `${payouts} people`} and mark each one paid.`;
  if (step.role === "intermediary") return "You receive the funding and pay each person.";
  return step.funding ? "You send the funding." : "You pay each person.";
}

function StepSection({
  step,
  timeZone,
  actions,
}: {
  step: Step;
  timeZone: string | undefined;
  actions: HrRowActions;
}) {
  const id = `hr-mine-${step.monthId}-${step.routeId}`;
  return (
    <HrSection
      title={stepTitle(step)}
      description={stepTodo(step)}
      testId={id}
      bodyClassName="grid gap-4 p-4 sm:p-5"
    >
      <HrRowList
        rows={myStepRows(step, timeZone)}
        canMark
        actions={actions}
        headingLevel="h3"
        idPrefix={id}
      />
    </HrSection>
  );
}

/** The list itself (presentational; the container holds the query and the marks). */
export function MyPayoutsView({
  data,
  timeZone,
  actions,
}: {
  data: HrMyPayouts;
  timeZone: string | undefined;
  actions: HrRowActions;
}) {
  const open = data.steps.reduce((n, s) => n + s.approvals.length, 0);
  if (data.steps.length === 0) {
    return (
      <EmptyState
        icon={HandCoins}
        title={NOTHING_TO_PAY_LINE}
        description="When a pay run is confirmed, what you send or pay shows here and in your chat with the HR agent."
        className="py-12"
      />
    );
  }
  return (
    <div className="grid gap-4" data-testid="hr-my-payouts">
      <p
        data-testid="hr-my-payouts-summary"
        className="flex items-center gap-2 rounded-xl border bg-muted/30 px-4 py-3 font-medium text-sm"
      >
        {open === 0 ? (
          <CheckCircle2 aria-hidden className="size-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
        ) : null}
        {open === 0 ? NOTHING_TO_PAY_LINE : `${open} ${open === 1 ? "payment" : "payments"} to mark`}
      </p>
      {data.steps.map((s) => (
        <StepSection key={`${s.monthId}:${s.routeId}`} step={s} timeZone={timeZone} actions={actions} />
      ))}
    </div>
  );
}

/** My payouts with its data: live through `approval_request.updated` and after every mark (here or on a card). */
export function MyPayouts() {
  const q = useHrMyPayouts();
  const { actions, dialog } = useHrRowActions();
  if (q.isPending) {
    return (
      <div aria-busy className="grid gap-4" data-testid="hr-my-payouts-loading">
        <Skeleton className="h-12 rounded-xl" />
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    );
  }
  if (q.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load your payouts"
        onRetry={() => void q.refetch()}
        retrying={q.isFetching}
      />
    );
  }
  return (
    <>
      {/* Operators can't read the organization's settings; days show in the browser's time zone. */}
      <MyPayoutsView data={q.data} timeZone={undefined} actions={actions} />
      {dialog}
    </>
  );
}
