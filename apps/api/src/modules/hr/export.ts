import {
  addToTotals,
  HR_CURRENCIES,
  type HrCurrency,
  HrEngineOutput,
  type HrLine,
  type Totals,
} from "@ocw/contracts";
import {
  hrFundings,
  hrFxRates,
  hrLedger,
  hrMonths,
  hrPayouts,
  hrPayRoutes,
  hrPeople,
  type Tx,
} from "@ocw/db";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import ExcelJS from "exceljs";
import { HttpError, notFound } from "../../lib/errors";
import type { MonthRow } from "./month-kind";

/**
 * Phase 07.21 (D-26, PD-13; ADR-0056): a month out to Excel, built in memory from STORED data only (the month's engine
 * output and its payouts and fundings, or an imported month's ledger lines), never recomputed: a built month's Summary
 * totals are the engine's per route, and only an imported month's lines are summed here (PD-12). exceljs is
 * used only as `new Workbook()` + `xlsx.writeBuffer()` (Semgrep `ocw.exceljs-confined`, `ocw.exceljs-in-memory`), so
 * the file never touches the disk.
 *
 * Formula injection (T-07.21-13-03): every text is written as a plain string value, never a formula object, so a label
 * such as `=HYPERLINK(...)` is a string cell (`t="s"`) that no spreadsheet evaluates. Amounts are numeric cells
 * (`minor / 10^digits`, exact for safe integers) with a number format by the currency's digits; the code sits in its
 * own column. Nothing in the file is a formula.
 */

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * `attachment; filename="hr-2032-03.xlsx"; filename*=UTF-8''hr-2032-03.xlsx`: what `artifact/disposition.ts`
 * `contentDisposition` gives for this name (that helper is not on the artifact module's public index). `period` is a
 * validated `YYYY-MM`, so the name is plain ASCII.
 */
export function exportDisposition(period: string): string {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new RangeError("invalid_period");
  const name = `hr-${period}.xlsx`;
  return `attachment; filename="${name}"; filename*=UTF-8''${name}`;
}

/** The month's status in the panel's words (`hr-format.ts` `monthStatusLabel`). */
const MONTH_STATUS: Record<MonthRow["status"], string> = {
  draft: "Draft",
  proposed: "In review",
  confirmed: "Confirmed",
  paying: "Confirmed",
  closed: "Paid",
};

const LINE_KIND: Record<HrLine["kind"], string> = {
  base: "Base pay",
  adjustment: "Adjustment",
  bonus: "Bonus",
  deduction: "Deduction",
  invoice: "Invoice",
  counter_value: "Counter-value",
  commission: "Commission",
};

/** A payout's status in the panel's words (`hr-format.ts` `payoutStatusLabel`). */
const PAYOUT_STATUS: Record<string, string> = {
  pending: "Pending",
  paid: "Paid",
  problem: "Problem",
  void: "Cancelled",
};

const RESERVED_SHEETS = ["summary", "payouts"];
const SHEET_MAX = 31;

/** Ids from the database are lowercase; anything compared to them is folded the same way. */
const key = (id: string) => id.toLowerCase();

const digitsOf = (currency: string): number => HR_CURRENCIES[currency as HrCurrency] ?? 2;

const numFmtOf = (currency: string): string => {
  const digits = digitsOf(currency);
  return digits === 0 ? "#,##0" : `#,##0.${"0".repeat(digits)}`;
};

/** Integer minor units → the amount as a number (exact for safe integers: one division by a power of ten). */
const amountOf = (minor: number, currency: string): number => minor / 10 ** digitsOf(currency);

// biome-ignore lint/suspicious/noControlCharactersInRegex: characters XML 1.0 cannot carry are the point
const XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;

/** A text as a plain string value: never a formula object, never a character the file format cannot carry. */
const text = (value: string): string => value.replace(XML_INVALID, "");

type CellIn = string | { amount: number; currency: string } | { date: Date } | null;

/** Appends one row; strings stay strings, amounts become formatted numbers, dates dates. */
function addRow(ws: ExcelJS.Worksheet, cells: readonly CellIn[]): void {
  const row = ws.addRow([]);
  cells.forEach((cell, i) => {
    if (cell === null) return;
    const target = row.getCell(i + 1);
    if (typeof cell === "string") {
      target.value = text(cell);
    } else if ("amount" in cell) {
      target.value = cell.amount;
      target.numFmt = numFmtOf(cell.currency);
    } else {
      target.value = cell.date;
      target.numFmt = "yyyy-mm-dd hh:mm";
    }
  });
}

function addHeader(ws: ExcelJS.Worksheet, labels: readonly string[]): void {
  addRow(ws, labels);
  ws.getRow(ws.rowCount).font = { bold: true };
}

const money = (minor: number, currency: string): CellIn => ({ amount: amountOf(minor, currency), currency });

/**
 * Excel's sheet-name rules: at most 31 characters, none of `[]:*?/\`, not starting or ending with an apostrophe, unique
 * regardless of case (and never "Summary" or "Payouts"); a clash gets a " (2)" suffix.
 */
export function sheetNames(names: readonly string[]): string[] {
  const taken = new Set(RESERVED_SHEETS);
  return names.map((raw) => {
    const clean =
      raw
        .replace(/[[\]:*?/\\]/g, "-")
        .replace(XML_INVALID, "")
        .replace(/^'+|'+$/g, "")
        .trim()
        .slice(0, SHEET_MAX)
        .trim() || "Route";
    let name = clean;
    for (let n = 2; taken.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name = `${clean.slice(0, SHEET_MAX - suffix.length).trimEnd()}${suffix}`;
    }
    taken.add(name.toLowerCase());
    return name;
  });
}

/** 409 `not_built` for a month with nothing to export (no build, not imported). */
export function notBuilt(): HttpError {
  return new HttpError(409, "not_built", "This month has not been built yet; build it first");
}

/** A funding's status in the panel's words. */
const FUNDING_STATUS: Record<FundingRow["status"], string> = {
  awaiting_rate: "Waiting for a rate",
  pending: "Pending",
  sent: "Sent",
  received: "Received",
  problem: "Problem",
  void: "Cancelled",
};

/** A paid payout's receipt in the panel's words (`hr-format.ts` `receiptLabel`); nothing before it is paid. */
function receivedWord(p: PayoutRow, hasAccount: boolean): string | null {
  if (p.status !== "paid") return null;
  if (p.receiptStatus === "received") return "Received";
  if (p.receiptStatus === "problem") return "Problem reported";
  return hasAccount ? "Waiting" : "No account";
}

type PayoutRow = typeof hrPayouts.$inferSelect;
type FundingRow = typeof hrFundings.$inferSelect;
type RateRow = Pick<typeof hrFxRates.$inferSelect, "id" | "base" | "quote" | "rate" | "rateAt">;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `2026-12-24T08:00:00.000Z` → `2026-12-24 08:00` (a text, as the rate's source gave its time). */
const utcMinute = (at: string) => new Date(at).toISOString().slice(0, 16).replace("T", " ");

/** A line as a sheet shows it: the engine's (a built month) or the ledger's (an imported month). */
type SheetLine = Pick<HrLine, "personId" | "routeId" | "kind" | "amountMinor" | "breakdown"> & {
  currency: string;
};

/** One route sheet: its lines and the totals the Summary shows (null: none to show). */
type Group = { name: string; routeId: string | null; lines: SheetLine[]; totals: Totals | null };

const NO_PAYOUTS_IMPORTED = "No payouts were recorded for an imported month.";

/** `GET /hr/months/:period/export.xlsx` (managers, under the HR lens): the month row, or 404 / 409. */
export async function exportableMonth(tx: Tx, period: string): Promise<MonthRow> {
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
  if (!month) throw notFound("No pay run for that month", "month_not_found");
  if (month.output === null && month.importedAt === null) throw notBuilt();
  return month;
}

/** An imported month's history (PD-12): its confirmed ledger lines of confirmation 1, in the order they were written. */
async function importedLines(tx: Tx, monthId: string): Promise<SheetLine[]> {
  return tx
    .select({
      personId: hrLedger.personId,
      routeId: hrLedger.routeId,
      kind: hrLedger.kind,
      amountMinor: hrLedger.amountMinor,
      currency: hrLedger.currency,
      breakdown: hrLedger.breakdown,
    })
    .from(hrLedger)
    .where(
      and(eq(hrLedger.monthId, monthId), eq(hrLedger.stage, "confirmed"), eq(hrLedger.confirmationSeq, 1)),
    )
    .orderBy(asc(hrLedger.createdAt), asc(hrLedger.id));
}

/**
 * The one place the export sums money (an imported month has no engine totals): integer minor units per currency with
 * the contracts' `addToTotals`, never across currencies.
 */
function totalsOfLines(lines: readonly SheetLine[]): Totals {
  let totals: Totals = {};
  for (const l of lines) totals = addToTotals(totals, l.currency as HrCurrency, l.amountMinor);
  return totals;
}

/** The funding at the foot of a via route's sheet: what was sent, at which rate, and how far it got. */
function addFundingFoot(ws: ExcelJS.Worksheet, f: FundingRow, rate: RateRow | undefined): void {
  const amount = (minor: number | null) => (minor === null ? null : money(minor, f.currency));
  addRow(ws, []);
  addHeader(ws, ["Funding"]);
  addRow(ws, ["Amount sent", amount(f.totalMinor), f.currency]);
  addRow(ws, ["Counter-value", amount(f.counterValueMinor), f.currency]);
  addRow(ws, ["Commission", amount(f.commissionMinor), f.currency]);
  addRow(ws, ["Rate", rate ? `1 ${rate.base} = ${rate.rate} ${rate.quote}` : "No rate yet"]);
  addRow(ws, ["Rate time (UTC)", rate ? utcMinute(rate.rateAt) : null]);
  addRow(ws, ["Status", FUNDING_STATUS[f.status]]);
}

/**
 * The workbook of one month (see the file comment). A built month shows its stored engine output (the Summary's
 * totals are the engine's, never re-added); an imported month (D-25, PD-12) shows its ledger lines, summed only here.
 * Bounded work: one query per table (payouts, fundings, rates, routes, people, or the ledger), whatever the headcount.
 */
export async function buildMonthWorkbook(tx: Tx, month: MonthRow): Promise<Buffer> {
  const imported = month.importedAt !== null;
  if (!imported && month.output === null) throw notBuilt();
  const output = imported ? null : HrEngineOutput.parse(month.output);
  const lines: SheetLine[] = output ? output.lines : await importedLines(tx, month.id);

  // An imported month never had payouts or fundings (PD-12): nothing to read.
  const payouts = imported
    ? []
    : await tx
        .select()
        .from(hrPayouts)
        .where(and(eq(hrPayouts.monthId, month.id), ne(hrPayouts.status, "void")));
  const fundings = imported
    ? []
    : await tx
        .select()
        .from(hrFundings)
        .where(and(eq(hrFundings.monthId, month.id), ne(hrFundings.status, "void")));
  const rateIds = [...new Set(fundings.map((f) => f.fxRateId).filter((id): id is string => id !== null))];
  const rates = rateIds.length
    ? await tx
        .select({
          id: hrFxRates.id,
          base: hrFxRates.base,
          quote: hrFxRates.quote,
          rate: hrFxRates.rate,
          rateAt: hrFxRates.rateAt,
        })
        .from(hrFxRates)
        .where(inArray(hrFxRates.id, rateIds))
    : [];
  const rateById = new Map(rates.map((r) => [key(r.id), r]));
  const fundingOf = new Map(fundings.map((f) => [key(f.routeId), f]));

  const lineRouteIds = lines.map((l) => l.routeId).filter((id): id is string => id !== null);
  const routeIds = [
    ...new Set(
      [
        ...(output?.routes.map((r) => r.routeId) ?? []),
        ...lineRouteIds,
        ...payouts.map((p) => p.routeId),
      ].map(key),
    ),
  ];
  const routeRows = routeIds.length
    ? await tx
        .select({ id: hrPayRoutes.id, name: hrPayRoutes.name })
        .from(hrPayRoutes)
        .where(inArray(hrPayRoutes.id, routeIds))
    : [];
  const routeName = new Map(routeRows.map((r) => [key(r.id), r.name]));
  const nameOfRoute = (id: string) => routeName.get(key(id)) ?? "Route";

  const personIds = [
    ...new Set(
      [
        ...lines.map((l) => l.personId).filter((id): id is string => id !== null),
        ...payouts.map((p) => p.personId),
      ].map(key),
    ),
  ];
  const peopleRows = personIds.length
    ? await tx
        .select({ id: hrPeople.id, displayName: hrPeople.displayName, userId: hrPeople.userId })
        .from(hrPeople)
        .where(inArray(hrPeople.id, personIds))
    : [];
  const people = new Map(peopleRows.map((p) => [key(p.id), p]));
  const nameOfPerson = (id: string | null) =>
    id === null ? "—" : (people.get(key(id))?.displayName ?? "Unknown person");
  const hasAccount = (id: string) => (people.get(key(id))?.userId ?? null) !== null;

  const onRoute = (routeId: string) =>
    lines.filter((l) => l.routeId !== null && key(l.routeId) === key(routeId));
  const unrouted = lines.filter((l) => l.routeId === null);
  let groups: Group[];
  if (output) {
    // The engine's routes in its order, with its own totals; lines without a route after them (no stored total).
    groups = output.routes.map((r) => ({
      name: nameOfRoute(r.routeId),
      routeId: r.routeId,
      lines: onRoute(r.routeId),
      totals: r.pay,
    }));
    if (unrouted.length)
      groups.push({ name: "Not on a route", routeId: null, lines: unrouted, totals: null });
  } else {
    // An imported month: its routes by name, then the lines without a route ("Lines").
    const ids = [...new Set(lineRouteIds.map(key))].sort(
      (a, b) => cmp(nameOfRoute(a), nameOfRoute(b)) || cmp(a, b),
    );
    groups = ids.map((id) => {
      const own = onRoute(id);
      return { name: nameOfRoute(id), routeId: id, lines: own, totals: totalsOfLines(own) };
    });
    if (unrouted.length || groups.length === 0) {
      groups.push({ name: "Lines", routeId: null, lines: unrouted, totals: totalsOfLines(unrouted) });
    }
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = "Tandem HR";

  // Summary: what the month is, and its totals per route and currency.
  const summary = wb.addWorksheet("Summary");
  addRow(summary, ["Period", month.period]);
  addRow(summary, ["Status", MONTH_STATUS[month.status]]);
  addRow(summary, ["Source", imported ? "Imported" : "Built by HR"]);
  addRow(summary, []);
  addHeader(summary, ["Route", "Currency", "Total"]);
  for (const group of groups) {
    for (const [currency, minor] of Object.entries(group.totals ?? {})) {
      if (minor === undefined) continue;
      addRow(summary, [group.name, currency, money(minor, currency)]);
    }
  }
  summary.columns = [{ width: 24 }, { width: 10 }, { width: 16 }];

  // One sheet per group, a via route's funding at its foot.
  const names = sheetNames(groups.map((g) => g.name));
  groups.forEach((group, i) => {
    const ws = wb.addWorksheet(names[i]);
    addHeader(ws, ["Person", "Kind", "Breakdown", "Amount", "Currency"]);
    for (const l of group.lines) {
      addRow(ws, [
        nameOfPerson(l.personId),
        LINE_KIND[l.kind],
        l.breakdown,
        money(l.amountMinor, l.currency),
        l.currency,
      ]);
    }
    const funding = group.routeId === null ? undefined : fundingOf.get(key(group.routeId));
    if (funding) {
      addFundingFoot(ws, funding, funding.fxRateId ? rateById.get(key(funding.fxRateId)) : undefined);
    }
    ws.columns = [{ width: 24 }, { width: 14 }, { width: 60 }, { width: 16 }, { width: 10 }];
  });

  // Payouts: who is paid what, on which route, how far it got and whether the person confirmed receipt.
  const sheet = wb.addWorksheet("Payouts");
  if (imported) {
    addRow(sheet, [NO_PAYOUTS_IMPORTED]);
    sheet.columns = [{ width: 50 }];
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
  addHeader(sheet, ["Person", "Route", "Amount", "Currency", "Status", "Paid at (UTC)", "Received"]);
  const sorted = [...payouts].sort(
    (a, b) =>
      cmp(nameOfRoute(a.routeId), nameOfRoute(b.routeId)) ||
      cmp(a.payeeLabel, b.payeeLabel) ||
      cmp(a.id, b.id),
  );
  for (const p of sorted) {
    addRow(sheet, [
      p.payeeLabel,
      nameOfRoute(p.routeId),
      money(p.amountMinor, p.currency),
      p.currency,
      PAYOUT_STATUS[p.status] ?? p.status,
      p.paidAt === null ? null : { date: new Date(p.paidAt) },
      receivedWord(p, hasAccount(p.personId)),
    ]);
  }
  sheet.columns = [
    { width: 24 },
    { width: 24 },
    { width: 16 },
    { width: 10 },
    { width: 12 },
    { width: 18 },
    { width: 18 },
  ];

  return Buffer.from(await wb.xlsx.writeBuffer());
}
