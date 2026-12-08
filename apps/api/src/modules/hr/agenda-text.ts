import { formatMinor, type HrCurrency } from "@ocw/contracts";
import { safeText } from "./inert";
import { periodLabel } from "./month-kind";

/**
 * Phase 07.21 (D-03, D-41, D-44, PD-11; ADR-0056): the fixed sentences of the month's agenda (`agenda.ts`,
 * `time-notify.ts`). Composed by the server only: route names, payee labels and directory names, amounts through
 * `formatMinor` of stored integers and months through `periodLabel`. Never a note, a problem text or anything a model
 * wrote. The chase goes to the responsible person's own 1:1 DM with the HR agent, never the team (D-03).
 */

/** Where every operator marks their rows (the panel's My payouts). */
export const MY_PAYOUTS_PATH = "/hr/payouts";

/** One unmarked row of the reader's (D-03): a funding to send or confirm, or a payout to mark paid. */
export type ChaseRow =
  | {
      kind: "funding_send" | "funding_receive";
      /** The intermediary (send) or the payer (receive), by directory name. */
      counterpart: string;
      /** Null while the funding waits for its rate. */
      amountMinor: number | null;
      currency: string;
      route: string;
      /** The row's pay run when it is not the chased month. */
      period?: string;
    }
  | {
      kind: "payout";
      payee: string;
      amountMinor: number;
      currency: string;
      route: string;
      period?: string;
    };

const money = (minor: number, currency: string) => formatMinor(minor, currency as HrCurrency);

/**
 * `Provider — pay Lina Sol 1,180.00 USD.` (the row's month in parentheses when it is not `chased`). Route names, payee
 * labels and member names are clipped and markdown-inert (`safeText`).
 */
export function chaseRowText(row: ChaseRow, chased?: string): string {
  const month = row.period && row.period !== chased ? ` (${periodLabel(row.period)})` : "";
  const route = safeText(row.route, 80);
  switch (row.kind) {
    case "funding_send": {
      const to = safeText(row.counterpart);
      return row.amountMinor === null
        ? `${route} — send the funding to ${to} (waiting for the rate)${month}.`
        : `${route} — send ${money(row.amountMinor, row.currency)} to ${to}${month}.`;
    }
    case "funding_receive": {
      const amount = row.amountMinor === null ? "" : ` (${money(row.amountMinor, row.currency)})`;
      return `${route} — confirm what arrived from ${safeText(row.counterpart)}${amount}${month}.`;
    }
    case "payout":
      return `${route} — pay ${safeText(row.payee)} ${money(row.amountMinor, row.currency)}${month}.`;
  }
}

/**
 * D-03, D-41: the ONE chase message of a person for one route's chase day, listing only their own unmarked rows. One row
 * reads as one sentence; several rows read one line each.
 */
export function chaseText(p: { name: string; period: string; rows: readonly ChaseRow[] }): string {
  const parts = [
    `${safeText(p.name)}, for ${periodLabel(p.period)} you still have to mark:`,
    ...p.rows.map((r) => chaseRowText(r, p.period)),
    `Open My payouts: ${MY_PAYOUTS_PATH}`,
  ];
  return parts.join(p.rows.length === 1 ? " " : "\n");
}

/**
 * HRO-05, PD-11 (T-07.21-10-03): what a managers' conversation someone else also reads gets instead of a raise card
 * (no person, no amount); the proposal waits in the panel.
 */
export const RAISE_WAITING_TEXT = "A raise step is waiting for a decision. Open HR › Month.";

/**
 * D-44: the chase-day reminder to a recipient who has not answered about a paid payout (their own DM; the receipt card
 * itself belongs to 07.21-09). Amount and month only.
 */
export function receiptReminderText(p: { amountMinor: number; currency: string; period: string }): string {
  return (
    `Did you receive ${money(p.amountMinor, p.currency)} for ${periodLabel(p.period)}? ` +
    "Answer on the card above or in My HR › Pay."
  );
}
