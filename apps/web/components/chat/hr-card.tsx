"use client";

import type { AgentCard, AgentCardHrLink, AgentCardHrRow } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Bell, BellRing, CheckCircle2, CircleAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { HrProblemDialog, type HrProblemRow } from "@/components/hr/problem-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { openTargetOf } from "@/lib/agent-cards";
import { errorMessage } from "@/lib/api";
import { followCard } from "@/lib/card-queries";
import { type HrMarkTarget, useMarkHrRow } from "@/lib/hr-queries";
import { cn } from "@/lib/utils";

/**
 * The pay-run step card in chat (07.19-19; D-05, D-39, PD-23, HRC-07). The server composes `card.hr` from the funding
 * and payout rows for every reader, and fills `canMark` for the viewer; the HR agent never edits it. The funding and
 * the payouts are always two lists (D-05). A row's Paid / Sent / Received posts the existing approval decision with
 * that row's request and hash, and "There is a problem" posts the HR problem route with a note; the server decides
 * both again (T-07.19-19-01, -02). The one card renderer (`AgentCardView`) keeps the shell (kind row, badge, pill,
 * title) and puts this body and footer in it. My payouts reuses the same rows and buttons (`HrRowList`).
 */

/** A row as both surfaces show it: the card's row, with an optional richer status ("Paid 27 Dec", a problem note). */
export type HrShownRow = AgentCardHrRow & { statusText?: string | undefined };

const MARK_LABEL: Record<AgentCardHrRow["kind"], string> = {
  funding_send: "Sent",
  funding_receive: "Received",
  payout: "Paid",
};

/** The row's status in words: "Paid ✓", "To pay", "Waiting for the payer to send it", "Withdrawn". */
export function hrRowStatusText(row: Pick<AgentCardHrRow, "kind" | "status">): string {
  switch (row.status) {
    case "done":
      return `${MARK_LABEL[row.kind]} ✓`;
    case "pending":
      return row.kind === "funding_send"
        ? "To send"
        : row.kind === "funding_receive"
          ? "To confirm"
          : "To pay";
    case "waiting":
      return row.kind === "funding_send"
        ? "Waiting for the exchange rate"
        : row.kind === "funding_receive"
          ? "Waiting for the payer to send it"
          : "Waiting for the funding";
    case "problem":
      return "Problem reported";
    case "void":
      return "Withdrawn";
  }
}

/** "Payouts — 1 of 2 paid" over the live (not withdrawn) payout rows. */
export function hrPayoutsHeading(rows: ReadonlyArray<Pick<AgentCardHrRow, "status">>): string {
  const live = rows.filter((r) => r.status !== "void");
  return `Payouts — ${live.filter((r) => r.status === "done").length} of ${live.length} paid`;
}

/** A row the viewer may mark now: `canMark` from the server, an open status and its own request. */
export const markable = (row: AgentCardHrRow, canMark: boolean): boolean =>
  canMark &&
  (row.status === "pending" || row.status === "problem") &&
  row.approvalId !== null &&
  row.actionHash !== null;

const STATUS_TONE: Record<AgentCardHrRow["status"], string> = {
  done: "text-emerald-800 dark:text-emerald-300",
  problem: "text-red-800 dark:text-red-300",
  pending: "text-foreground",
  waiting: "text-muted-foreground",
  void: "text-muted-foreground line-through decoration-1",
};

function RowStatus({ row }: { row: HrShownRow }) {
  const text = row.statusText ?? hrRowStatusText(row);
  return (
    <span
      data-testid="hr-row-status"
      className={cn("flex min-w-0 items-start gap-1 text-[13px] leading-5", STATUS_TONE[row.status])}
    >
      {row.status === "problem" ? <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" /> : null}
      <span className="min-w-0 break-words">{text}</span>
    </span>
  );
}

/** What a row's buttons call; `pendingId` is the row whose mark is in flight (every mark button waits for it). */
export interface HrRowActions {
  pendingId: string | null;
  onMark: (row: HrMarkTarget) => void;
  onProblem: (row: HrProblemRow) => void;
}

function HrRow({ row, canMark, actions }: { row: HrShownRow; canMark: boolean; actions: HrRowActions }) {
  const open = markable(row, canMark);
  const name = `${row.label}, ${row.amountText}`;
  const busy = actions.pendingId === row.id;
  return (
    <li
      data-testid="hr-row"
      data-row-id={row.id}
      data-row-kind={row.kind}
      data-row-status={row.status}
      className="grid min-w-0 gap-2 py-2.5 first:pt-0 last:pb-0"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="min-w-0 break-words font-medium text-[13.5px] text-foreground leading-5">
          {row.label}
        </span>
        <span className="shrink-0 text-[13.5px] text-foreground tabular-nums leading-5">
          {row.amountText}
        </span>
      </div>
      <RowStatus row={row} />
      {open ? (
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap">
          <Button
            type="button"
            size="sm"
            data-testid="hr-mark"
            aria-label={`${MARK_LABEL[row.kind]}: ${name}`}
            aria-busy={busy || undefined}
            disabled={actions.pendingId !== null}
            onClick={() => actions.onMark(row)}
            className="max-lg:h-11 max-sm:w-full"
          >
            {busy ? <Spinner className="size-3.5" /> : <CheckCircle2 aria-hidden className="size-3.5" />}
            {MARK_LABEL[row.kind]}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="hr-problem"
            aria-label={`There is a problem: ${name}`}
            disabled={busy}
            onClick={() => actions.onProblem(row)}
            className="max-lg:h-11 max-sm:w-full"
          >
            <CircleAlert aria-hidden className="size-3.5" />
            There is a problem
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * The funding rows, then the payout rows, as two headed lists (never one). Shared by the card and My payouts; the
 * heading level follows the surface (`h4` inside a card, `h3` inside a page section).
 */
export function HrRowList({
  rows,
  canMark,
  actions,
  headingLevel = "h4",
  idPrefix,
}: {
  rows: readonly HrShownRow[];
  canMark: boolean;
  actions: HrRowActions;
  headingLevel?: "h3" | "h4";
  idPrefix: string;
}) {
  const funding = rows.filter((r) => r.kind !== "payout");
  const payouts = rows.filter((r) => r.kind === "payout");
  const Heading = headingLevel;
  const heading = "font-semibold text-[11.5px] text-foreground uppercase tracking-wider";
  return (
    <>
      {funding.length > 0 ? (
        <section
          data-testid="hr-funding"
          aria-labelledby={`${idPrefix}-funding`}
          className="grid min-w-0 gap-2 rounded-lg border bg-muted/30 px-3 py-2.5 dark:bg-white/[0.02]"
        >
          <Heading id={`${idPrefix}-funding`} data-testid="hr-funding-heading" className={heading}>
            Funding
          </Heading>
          <ul className="grid min-w-0 divide-y">
            {funding.map((r) => (
              <HrRow key={`${r.kind}:${r.id}`} row={r} canMark={canMark} actions={actions} />
            ))}
          </ul>
        </section>
      ) : null}
      {payouts.length > 0 ? (
        <section
          data-testid="hr-payouts"
          aria-labelledby={`${idPrefix}-payouts`}
          className="grid min-w-0 gap-2"
        >
          <Heading id={`${idPrefix}-payouts`} data-testid="hr-payouts-heading" className={heading}>
            {hrPayoutsHeading(payouts)}
          </Heading>
          <ul className="grid min-w-0 divide-y">
            {payouts.map((r) => (
              <HrRow key={r.id} row={r} canMark={canMark} actions={actions} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** The marks of one surface: the in-flight row, the problem dialog's row, and the dialog itself. */
export function useHrRowActions(messageId?: string) {
  const mark = useMarkHrRow(messageId);
  const [problem, setProblem] = useState<HrProblemRow | null>(null);
  const actions: HrRowActions = {
    pendingId: mark.isPending ? (mark.variables?.id ?? null) : null,
    onMark: (row) => mark.mutate(row),
    onProblem: setProblem,
  };
  const dialog = (
    <HrProblemDialog row={problem} messageId={messageId} onOpenChange={(o) => !o && setProblem(null)} />
  );
  return { actions, dialog };
}

/** The step card's body and footer, under the shell's title. */
export function HrCard({
  messageId,
  card,
  hr,
  summary,
}: {
  messageId: string;
  card: AgentCard;
  hr: AgentCardHrLink;
  summary: string;
}) {
  const qc = useQueryClient();
  const { actions, dialog } = useHrRowActions(messageId);
  const openTarget = openTargetOf(card);
  const openAction = card.actions.find((a) => a.kind === "open");
  const followAction = card.actions.find((a) => a.kind === "follow");
  const following = card.following === true;
  const showFollow = !!followAction && (card.viewerCan ?? []).includes("follow");
  const toggleFollow = () =>
    void followCard(qc, messageId, !following, card).catch((err) => toast.error(errorMessage(err)));
  const sentence = summary.trim();

  return (
    <div data-testid="hr-card" data-month-id={hr.monthId} data-period={hr.period} className="min-w-0">
      <div className="grid min-w-0 gap-3 px-3.5 pb-3.5">
        {/* The server's instruction (amounts, rate, commission) stays readable above the rows; the shell already gives
            it to screen readers as the card's description, so this copy is hidden from them. */}
        {sentence && sentence !== card.title ? (
          <p
            data-testid="hr-card-summary"
            aria-hidden="true"
            className="whitespace-pre-wrap break-words text-[13.5px] text-foreground leading-5"
          >
            {sentence}
          </p>
        ) : null}
        <HrRowList rows={hr.rows} canMark={hr.canMark} actions={actions} idPrefix={`hr-${messageId}`} />
      </div>
      {openTarget || showFollow ? (
        <div
          data-testid="agent-card-actions"
          className="flex flex-wrap items-center gap-2 border-t bg-muted/35 px-3.5 py-2.5 dark:bg-white/[0.02]"
        >
          {openTarget ? (
            <Link
              href={openTarget}
              data-testid="agent-card-open"
              className={cn(buttonVariants({ size: "sm", variant: "outline" }), "max-lg:h-11 max-sm:w-full")}
            >
              {openAction?.label ?? "Open"}
              <ArrowRight />
            </Link>
          ) : null}
          {showFollow && followAction ? (
            <Button
              size="sm"
              variant={following ? "secondary" : "ghost"}
              aria-pressed={following}
              data-testid="agent-card-follow"
              onClick={toggleFollow}
              className="max-lg:h-11 max-sm:w-full"
            >
              {following ? <BellRing /> : <Bell />}
              {following ? "Following" : followAction.label}
            </Button>
          ) : null}
        </div>
      ) : null}
      {dialog}
    </div>
  );
}
