import { HR_CURRENCIES, type HrCurrency, HrEngineOutput, type HrLine, type Totals } from "@ocw/contracts";
import { hrMonths, hrPayouts, hrPayRoutes, hrPeople, type Tx } from "@ocw/db";
import { and, eq, inArray, ne } from "drizzle-orm";
import ExcelJS from "exceljs";
import { HttpError, notFound } from "../../lib/errors";
import type { MonthRow } from "./month-kind";

/**
 * Phase 07.21 (D-26, PD-13; ADR-0056): a month out to Excel, built in memory from STORED data only (the month's engine
 * output, its payouts), never recomputed and never re-added: the Summary's totals are the engine's per route. exceljs is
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

/** `GET /hr/months/:period/export.xlsx` (managers, under the HR lens): the month row, or 404 / 409. */
export async function exportableMonth(tx: Tx, period: string): Promise<MonthRow> {
  const [month] = await tx.select().from(hrMonths).where(eq(hrMonths.period, period)).limit(1);
  if (!month) throw notFound("No pay run for that month", "month_not_found");
  if (month.output === null) throw notBuilt();
  return month;
}

/** The workbook of one month (see the file comment): one query per table, nothing summed but by the engine. */
export async function buildMonthWorkbook(tx: Tx, month: MonthRow): Promise<Buffer> {
  if (month.output === null) throw notBuilt();
  const output = HrEngineOutput.parse(month.output);

  const payouts = await tx
    .select()
    .from(hrPayouts)
    .where(and(eq(hrPayouts.monthId, month.id), ne(hrPayouts.status, "void")));

  const routeIds = [...new Set([...output.routes.map((r) => r.routeId), ...payouts.map((p) => p.routeId)])];
  const routeRows = routeIds.length
    ? await tx
        .select({ id: hrPayRoutes.id, name: hrPayRoutes.name })
        .from(hrPayRoutes)
        .where(inArray(hrPayRoutes.id, routeIds))
    : [];
  const routeName = new Map(routeRows.map((r) => [key(r.id), r.name]));
  const nameOfRoute = (id: string) => routeName.get(key(id)) ?? "Route";

  const personIds = [
    ...new Set(output.lines.map((l) => l.personId).filter((id): id is string => id !== null)),
  ];
  const peopleRows = personIds.length
    ? await tx
        .select({ id: hrPeople.id, displayName: hrPeople.displayName })
        .from(hrPeople)
        .where(inArray(hrPeople.id, personIds))
    : [];
  const personName = new Map(peopleRows.map((p) => [key(p.id), p.displayName]));
  const nameOfPerson = (id: string | null) =>
    id === null ? "—" : (personName.get(key(id)) ?? "Unknown person");

  const wb = new ExcelJS.Workbook();
  wb.creator = "OCW HR";

  // Summary: what the month is, and the engine's own totals per route and currency.
  const summary = wb.addWorksheet("Summary");
  addRow(summary, ["Period", month.period]);
  addRow(summary, ["Status", MONTH_STATUS[month.status]]);
  addRow(summary, ["Source", "Built by HR"]);
  addRow(summary, []);
  addHeader(summary, ["Route", "Currency", "Total"]);
  for (const route of output.routes) {
    for (const [currency, minor] of Object.entries(route.pay as Totals)) {
      if (minor === undefined) continue;
      addRow(summary, [nameOfRoute(route.routeId), currency, money(minor, currency)]);
    }
  }
  summary.columns = [{ width: 24 }, { width: 10 }, { width: 16 }];

  // One sheet per route, in the engine's order, then the lines without a route.
  const groups: Array<{ name: string; lines: HrLine[] }> = output.routes.map((r) => ({
    name: nameOfRoute(r.routeId),
    lines: output.lines.filter((l) => l.routeId !== null && key(l.routeId) === key(r.routeId)),
  }));
  const unrouted = output.lines.filter((l) => l.routeId === null);
  if (unrouted.length) groups.push({ name: "Not on a route", lines: unrouted });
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
    ws.columns = [{ width: 24 }, { width: 14 }, { width: 60 }, { width: 16 }, { width: 10 }];
  });

  // Payouts: who is paid what, on which route, and how far it got.
  const sheet = wb.addWorksheet("Payouts");
  addHeader(sheet, ["Person", "Route", "Amount", "Currency", "Status", "Paid at (UTC)"]);
  const sorted = [...payouts].sort(
    (a, b) =>
      nameOfRoute(a.routeId).localeCompare(nameOfRoute(b.routeId)) ||
      a.payeeLabel.localeCompare(b.payeeLabel) ||
      a.id.localeCompare(b.id),
  );
  for (const p of sorted) {
    addRow(sheet, [
      p.payeeLabel,
      nameOfRoute(p.routeId),
      money(p.amountMinor, p.currency),
      p.currency,
      PAYOUT_STATUS[p.status] ?? p.status,
      p.paidAt === null ? null : { date: new Date(p.paidAt) },
    ]);
  }
  sheet.columns = [{ width: 24 }, { width: 24 }, { width: 16 }, { width: 10 }, { width: 12 }, { width: 18 }];

  return Buffer.from(await wb.xlsx.writeBuffer());
}
