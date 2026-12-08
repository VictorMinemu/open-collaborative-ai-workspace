"use client";

import { formatMinor, type HrMe, type HrMyPayment, type HrPayoutStatus, type HrPerson } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, MessageCircle, Wallet } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { useModule } from "@/components/shell/module-gate";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage, isApiError } from "@/lib/api";
import { createDm } from "@/lib/chat-queries";
import {
  dateLabel,
  instantDateLabel,
  payoutStatusLabel,
  periodLabel,
  termsAmountLine,
} from "@/lib/hr-format";
import { useHrAccess, useHrMe } from "@/lib/hr-queries";
import { receivedAnswer, useAnswerReceipt } from "@/lib/hr-receipt-queries";
import { HR_TABLE, HrEmptyLine, HrSection, TOUCH } from "./hr-section";

export const NO_RECORD_LINE = "You don't have an HR record yet. Ask an HR manager if you expect one.";
export const NOT_SET_UP_LINE = "HR isn't set up yet, so there is no HR agent to ask.";
export const BOTS_OFF_LINE =
  "The HR agent is a bot, and bots are turned off for you. Ask an HR manager instead.";

/**
 * 07.21-15 (D-04, D-24, D-28, PD-14): the receipt answers of My HR. `busyId` is the payout being answered, `error` the
 * last refusal shown beside that payout. The API decides who may answer (`canAnswer`); the browser only mirrors it.
 */
export interface MyHrReceipts {
  busyId: string | null;
  error: { payoutId: string; text: string } | null;
  onYes: (payment: HrMyPayment) => void;
  onProblem: (payment: HrMyPayment) => void;
}

const NO_RECEIPTS: MyHrReceipts = { busyId: null, error: null, onYes: () => {}, onProblem: () => {} };

export const ALREADY_RECEIVED_LINE = "This payment was already confirmed.";
export const NOT_PAID_LINE = "This payment isn't marked paid yet.";

/** A refused receipt answer in words (`{ error: { code } }` from the API). */
export function receiptErrorText(err: unknown): string {
  if (isApiError(err, 409) && err.code === "already_received") return ALREADY_RECEIVED_LINE;
  if (isApiError(err, 409) && err.code === "not_paid") return NOT_PAID_LINE;
  return errorMessage(err);
}

/** The "Ask the HR agent" state: a button that opens the DM (its refusal shown under it), or why it can't. */
export type MyHrAsk =
  | { kind: "ready"; busy: boolean; error: string | null; onAsk: () => void }
  | { kind: "unavailable"; reason: string };

/**
 * My HR (07.19 D-01, Pitfall 9): the person's own record from `GET /hr/me` only (T-07.19-13-02), current terms, the
 * last payments and one button that opens the HR agent's DM (`POST /dms`). Bots off or a refused DM is said in a plain
 * sentence; the API is the authority either way.
 */
export function MyHr() {
  const me = useHrMe();
  const access = useHrAccess();
  const bots = useModule("bots");
  const qc = useQueryClient();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAnswerReceipt();
  const [receiptError, setReceiptError] = useState<MyHrReceipts["error"]>(null);
  const [, setProblemFor] = useState<HrMyPayment | null>(null);

  if (me.isPending) return <MyHrSkeleton />;
  if (me.isError) {
    return (
      <ServerUnreachable
        title="Couldn't load your HR record"
        onRetry={() => void me.refetch()}
        retrying={me.isFetching}
      />
    );
  }

  const agentId = access.data?.agentId ?? null;
  const ask: MyHrAsk =
    bots === "off"
      ? { kind: "unavailable", reason: BOTS_OFF_LINE }
      : access.data && !agentId
        ? { kind: "unavailable", reason: NOT_SET_UP_LINE }
        : {
            kind: "ready",
            busy: busy || access.isPending,
            error,
            onAsk: () => {
              if (!agentId) return;
              setBusy(true);
              setError(null);
              createDm(qc, [{ kind: "agent", id: agentId }])
                .then((dm) => router.push(`/chat/dm/${dm.id}`))
                .catch((err: unknown) => {
                  setError(errorMessage(err));
                  setBusy(false);
                });
            },
          };
  const receipts: MyHrReceipts = {
    busyId: answer.isPending ? (answer.variables?.payoutId ?? null) : null,
    error: receiptError,
    onYes: (payment) => {
      setReceiptError(null);
      answer.mutate(
        { payoutId: payment.payoutId, answer: receivedAnswer },
        {
          onError: (err) => setReceiptError({ payoutId: payment.payoutId, text: receiptErrorText(err) }),
        },
      );
    },
    onProblem: (payment) => {
      setReceiptError(null);
      setProblemFor(payment);
    },
  };
  return <MyHrView me={me.data} ask={ask} receipts={receipts} />;
}

function MyHrSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-me-loading">
      <Skeleton className="h-20 rounded-2xl" />
      <Skeleton className="h-36 rounded-2xl" />
      <Skeleton className="h-56 rounded-2xl" />
    </div>
  );
}

const PERSON_STATUS: Record<HrPerson["status"], string> = {
  onboarding: "Onboarding",
  active: "Active",
  left: "Left",
};

const STATUS_VARIANT: Record<HrPayoutStatus, "success" | "warning" | "destructive" | "outline"> = {
  paid: "success",
  pending: "warning",
  problem: "destructive",
  void: "outline",
};

function PayoutBadge({ status }: { status: HrPayoutStatus }) {
  return <Badge variant={STATUS_VARIANT[status]}>{payoutStatusLabel(status)}</Badge>;
}

const paidOn = (p: HrMyPayment, timeZone?: string) => (p.paidAt ? instantDateLabel(p.paidAt, timeZone) : "—");

/** A payment as an 07.21 API answers it (receipt keys present); 07.20 answers keep the old table. */
const hasReceiptKeys = (p: HrMyPayment) => p.receiptStatus !== undefined || p.canAnswer !== undefined;

/**
 * One payment's receipt: "Did you receive it?" with Yes / There is a problem while the API says it can be answered,
 * "Received on 28 Jan 2032" once confirmed, "Problem reported" (and "It arrived after all") after a problem; nothing
 * before it is paid. `idSuffix` keeps ids unique between the table and the stacked list.
 */
function ReceiptAnswer({
  p,
  receipts,
  timeZone,
  idSuffix,
}: {
  p: HrMyPayment;
  receipts: MyHrReceipts;
  timeZone: string | undefined;
  idSuffix: string;
}) {
  if (p.status !== "paid") return null;
  const busy = receipts.busyId === p.payoutId;
  const error = receipts.error?.payoutId === p.payoutId ? receipts.error.text : null;
  const aboutId = `hr-me-receipt-${p.payoutId}-${idSuffix}`;
  const about = (
    <span id={aboutId} className="sr-only">
      {`${periodLabel(p.period)} payment, ${formatMinor(p.amountMinor, p.currency)}`}
    </span>
  );
  const alert = error ? (
    <p role="alert" className="text-[13px] text-destructive">
      {error}
    </p>
  ) : null;

  if (p.receiptStatus === "received") {
    return (
      <p className="flex items-center gap-1.5 text-emerald-700 text-sm dark:text-emerald-400">
        <CheckCircle2 aria-hidden className="size-4 shrink-0" />
        {p.receivedAt ? `Received on ${instantDateLabel(p.receivedAt, timeZone)}` : "Received"}
      </p>
    );
  }
  if (p.receiptStatus === "problem") {
    return (
      <div className="grid justify-items-start gap-2">
        <p className="flex items-center gap-1.5 text-destructive text-sm">
          <CircleAlert aria-hidden className="size-4 shrink-0" />
          Problem reported
        </p>
        {p.canAnswer ? (
          <>
            {about}
            <Button
              type="button"
              variant="outline"
              className={`${TOUCH} max-sm:w-full`}
              aria-describedby={aboutId}
              disabled={busy}
              onClick={() => receipts.onYes(p)}
            >
              {busy ? <Spinner /> : <CheckCircle2 aria-hidden />}
              It arrived after all
            </Button>
          </>
        ) : null}
        {alert}
      </div>
    );
  }
  if (!p.canAnswer) return null;
  return (
    <div className="grid gap-2">
      <p className="font-medium text-sm">Did you receive it?</p>
      {about}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          className={`${TOUCH} max-sm:w-full`}
          aria-describedby={aboutId}
          disabled={busy}
          onClick={() => receipts.onYes(p)}
        >
          {busy ? <Spinner /> : <CheckCircle2 aria-hidden />}
          Yes
        </Button>
        <Button
          type="button"
          variant="outline"
          className={`${TOUCH} max-sm:w-full`}
          aria-describedby={aboutId}
          disabled={busy}
          onClick={() => receipts.onProblem(p)}
        >
          <CircleAlert aria-hidden />
          There is a problem
        </Button>
      </div>
      {alert}
    </div>
  );
}

/** The markup (testable in node). `timeZone` is for tests; the browser's own zone otherwise. */
export function MyHrView({
  me,
  ask,
  receipts = NO_RECEIPTS,
  timeZone,
}: {
  me: HrMe;
  ask: MyHrAsk;
  receipts?: MyHrReceipts | undefined;
  timeZone?: string;
}) {
  const { person, currentTerms: terms, payments } = me;
  const withReceipts = payments.some(hasReceiptKeys);
  return (
    <div className="grid gap-4" data-testid="hr-me">
      <div className="flex flex-col gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:flex-row sm:items-center sm:justify-between sm:p-5">
        <div className="min-w-0">
          <h2 className="truncate font-semibold text-base tracking-tight">
            {person ? person.displayName : "My HR"}
          </h2>
          <p className="mt-0.5 text-muted-foreground text-sm">
            {person
              ? `${PERSON_STATUS[person.status]}${person.startDate ? ` · since ${dateLabel(person.startDate)}` : ""}`
              : "Questions about pay? The HR agent answers in a private chat."}
          </p>
        </div>
        <AskAgent ask={ask} />
      </div>

      {person ? (
        <>
          <HrSection title="Current terms" testId="hr-me-terms">
            {terms ? (
              <div className="grid gap-2">
                <p
                  className="font-semibold text-xl tabular-nums tracking-tight"
                  data-testid="hr-me-terms-amount"
                >
                  {termsAmountLine(terms)}
                </p>
                <p className="text-muted-foreground text-sm">
                  Effective from {dateLabel(terms.effectiveFrom)}
                </p>
                {terms.paidVacations || terms.paidHolidays || terms.perKmMinor !== null ? (
                  <ul className="mt-1 flex flex-wrap gap-1.5" aria-label="Included">
                    {terms.paidVacations ? (
                      <li>
                        <Badge variant="secondary">Paid vacations</Badge>
                      </li>
                    ) : null}
                    {terms.paidHolidays ? (
                      <li>
                        <Badge variant="secondary">Paid holidays</Badge>
                      </li>
                    ) : null}
                    {terms.perKmMinor !== null ? (
                      <li>
                        <Badge variant="secondary">
                          {formatMinor(terms.perKmMinor, terms.currency)} per km
                        </Badge>
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </div>
            ) : (
              <p className="text-muted-foreground text-sm">
                No pay terms on record yet. An HR manager adds them.
              </p>
            )}
          </HrSection>

          <HrSection title="Last payments" testId="hr-me-payments" bodyClassName="p-0 sm:p-0">
            {payments.length === 0 ? (
              <HrEmptyLine>No payments yet.</HrEmptyLine>
            ) : (
              <>
                <div className={HR_TABLE.wrap}>
                  <table className={HR_TABLE.table}>
                    <caption className="sr-only">Your last payments, newest first</caption>
                    <thead className={HR_TABLE.head}>
                      <tr>
                        <th scope="col" className={HR_TABLE.th}>
                          Period
                        </th>
                        <th scope="col" className={`${HR_TABLE.th} text-right`}>
                          Amount
                        </th>
                        <th scope="col" className={HR_TABLE.th}>
                          Status
                        </th>
                        <th scope="col" className={HR_TABLE.th}>
                          Paid on
                        </th>
                        {withReceipts ? (
                          <th scope="col" className={HR_TABLE.th}>
                            Receipt
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className={HR_TABLE.body}>
                      {payments.map((p) => (
                        <tr key={p.payoutId} data-testid="hr-me-payment">
                          <th scope="row" className={`${HR_TABLE.td} text-left font-medium`}>
                            {periodLabel(p.period)}
                            <span className="block font-normal text-muted-foreground text-xs">
                              {p.routeName}
                            </span>
                          </th>
                          <td className={`${HR_TABLE.td} text-right tabular-nums`}>
                            {formatMinor(p.amountMinor, p.currency)}
                          </td>
                          <td className={HR_TABLE.td}>
                            <PayoutBadge status={p.status} />
                          </td>
                          <td className={`${HR_TABLE.td} tabular-nums`}>{paidOn(p, timeZone)}</td>
                          {withReceipts ? (
                            <td className={HR_TABLE.td}>
                              <ReceiptAnswer p={p} receipts={receipts} timeZone={timeZone} idSuffix="t" />
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ul className={HR_TABLE.stacked} data-testid="hr-me-payments-stacked">
                  {payments.map((p) => (
                    <li key={p.payoutId} className="grid gap-1 px-4 py-3">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="font-medium text-sm">{periodLabel(p.period)}</span>
                        <span className="font-medium text-sm tabular-nums">
                          {formatMinor(p.amountMinor, p.currency)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3 text-muted-foreground text-xs">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <PayoutBadge status={p.status} />
                          <span className="truncate">{p.routeName}</span>
                        </span>
                        <span className="shrink-0">
                          {p.paidAt ? `Paid ${paidOn(p, timeZone)}` : "Not paid yet"}
                        </span>
                      </div>
                      {withReceipts ? (
                        <div className="empty:hidden pt-1">
                          <ReceiptAnswer p={p} receipts={receipts} timeZone={timeZone} idSuffix="s" />
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </HrSection>
        </>
      ) : (
        <div className="rounded-2xl border bg-card shadow-xs">
          <EmptyState icon={Wallet} title="No HR record" description={NO_RECORD_LINE} className="py-12" />
        </div>
      )}
    </div>
  );
}

function AskAgent({ ask }: { ask: MyHrAsk }) {
  if (ask.kind === "unavailable") {
    return (
      <p data-testid="hr-ask-unavailable" className="max-w-xs text-muted-foreground text-sm sm:text-right">
        {ask.reason}
      </p>
    );
  }
  return (
    <div className="grid gap-1.5 sm:justify-items-end">
      <Button
        data-testid="hr-ask-agent"
        className="h-11 w-full sm:h-9 sm:w-auto"
        disabled={ask.busy}
        onClick={ask.onAsk}
      >
        {ask.busy ? <Spinner /> : <MessageCircle />}
        Ask the HR agent
      </Button>
      {ask.error ? (
        <p role="alert" className="max-w-xs text-[13px] text-destructive sm:text-right">
          {ask.error}
        </p>
      ) : null}
    </div>
  );
}
